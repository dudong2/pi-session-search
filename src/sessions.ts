import { createHash } from "node:crypto";
import { join } from "node:path";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { QUERY, STORAGE, TOOL_OUTPUT } from "./constants.ts";
import {
  type Scope,
  indexedScopes,
  key,
  openDatabase,
  parseScope,
  scopeIndexDirectory,
  transaction,
} from "./projects.ts";
import { aroundToolTimeline } from "./timeline-query.ts";
import { hasStoredTimeline, redactSnapshotContent, writeTimeline } from "./timeline-store.ts";
import { ensureScopeSchema } from "./scope-schema.ts";
import { identifier, object } from "./session-contract.ts";
import type {
  Role,
  SessionMessage,
  IndexSnapshot,
} from "./session-contract.ts";
import { archiveToolResults, prepareArchiveBatch } from "./tool-result-archive.ts";
import {
  type OutputRef,
  prepareToolOutput,
  readToolOutput,
  searchToolOutputs,
  writeToolOutput,
} from "./tool-outputs.ts";

function forScope(state: string, scope: Scope, write: boolean) {
  const root = scopeIndexDirectory(state, scope, write);
  if (!root) return null;
  const db = openDatabase(join(root, STORAGE.sessionsDatabase), write);
  if (!db) return null;
  try {
    if (ensureScopeSchema(db, write)) return db;
  } catch (error) {
    db.close();
    throw error;
  }
  db.close();
  return null;
}

export function hasSessionToolTimeline(state: string, scope: Scope, sessionId: string) {
  const id = identifier(sessionId);
  const db = forScope(state, parseScope(scope), false);
  if (!db) return false;
  try {
    return hasStoredTimeline(db, id);
  } finally {
    db.close();
  }
}

export function indexToolOutput(
  state: string,
  scope: Scope,
  input: Parameters<typeof prepareToolOutput>[0],
) {
  const location = parseScope(scope);
  const output = prepareToolOutput(input);
  const db = forScope(state, location, true);
  if (!db) throw new Error("scope DB unavailable");
  try {
    return writeToolOutput(db, location, output);
  } finally {
    db.close();
  }
}

export function indexToolResults(state: string, scope: Scope, sessionId: unknown, results: unknown) {
  const location = parseScope(scope);
  const batch = prepareArchiveBatch(sessionId, results);
  if (!batch.results.length) return [];
  const db = forScope(state, location, batch.write);
  if (!db) {
    if (batch.write) throw new Error("scope DB unavailable");
    return [];
  }
  try {
    return archiveToolResults(db, location, batch);
  } finally {
    db.close();
  }
}

function normalize(text: string): string {
  return text.normalize("NFKC").toLowerCase().trim().replace(/\s+/gu, " ");
}

function searchTokens(value: string): string[] {
  const tokens: string[] = [];
  for (const word of normalize(value).match(
    /[가-힣]+|(?:(?![가-힣])[\p{L}\p{N}])+/gu,
  ) ?? []) {
    if (!/^[가-힣]+$/u.test(word) || word.length === 1) {
      tokens.push(word);
    } else {
      for (let i = 0; i + 1 < word.length; i++)
        tokens.push(word.slice(i, i + 2));
    }
  }
  return tokens;
}

// The bulk operator can explicitly map historical folders to offline scopes.
export function indexScopeSnapshot(
  state: string,
  snapshot: IndexSnapshot,
  scope: Scope,
  options: { preserveExisting?: boolean } = {},
) {
  const location = parseScope(scope);
  if (!snapshot.messages.length && !snapshot.toolTimeline?.entries.length) {
    const existing = forScope(state, location, false);
    if (!existing) return { status: "empty" as const, ...location };
    existing.close();
  }
  const { sessionId } = snapshot;
  const { messages, timeline } = redactSnapshotContent(snapshot.messages, snapshot.toolTimeline);
  const digest = createHash("sha256")
    .update(JSON.stringify(messages))
    .digest("hex");
  const db = forScope(state, location, true);
  if (!db) throw new Error("scope DB unavailable");
  try {
    return transaction(db, () => {
      const previous = db
        .prepare("SELECT digest FROM sessions WHERE session_id=?")
        .get(sessionId);
      if (previous?.digest === digest) {
        const changed = timeline && writeTimeline(db, location, sessionId, digest, timeline);
        return {
          status: changed ? ("indexed" as const) : ("unchanged" as const),
          ...location,
          messages: messages.length,
        };
      }
      const existing = new Map(
        db
          .prepare("SELECT * FROM messages WHERE session_id=?")
          .all(sessionId)
          .map((r) => [String(r.message_id), r]),
      );
      if (options.preserveExisting && existing.size) {
        const incoming = new Map(messages.map((m) => [m.id, m]));
        for (const [id, current] of existing) {
          const next = incoming.get(id);
          if (!next || !matchesMessage(current, next))
            return { status: "existing-conflict" as const, ...location };
        }
      }
      db.prepare(
        "INSERT INTO sessions (session_id, digest) VALUES (?, ?) ON CONFLICT(session_id) DO UPDATE SET digest=excluded.digest",
      ).run(sessionId, digest);
      const removeIndex = db.prepare("DELETE FROM search_fts WHERE rowid=?");
      const removeMessage = db.prepare("DELETE FROM messages WHERE rowid=?");
      const insert = db.prepare(`
        INSERT INTO messages(session_id,message_id,parent_id,role,at,body,normalized)
        VALUES (?,?,?,?,?,?,?) ON CONFLICT(session_id,message_id) DO UPDATE SET
          parent_id=excluded.parent_id,role=excluded.role,at=excluded.at,
          body=excluded.body,normalized=excluded.normalized
        RETURNING rowid
      `);
      const index = db.prepare(
        "INSERT INTO search_fts(rowid,tokens) VALUES (?,?)",
      );
      for (const m of messages) {
        const current = existing.get(m.id);
        existing.delete(m.id);
        if (current && matchesMessage(current, m)) continue;
        if (current) removeIndex.run(current.rowid ?? null);
        const row = insert.get(
          sessionId,
          m.id,
          m.parentId,
          m.role,
          m.at,
          m.text,
          normalize(m.text),
        );
        if (!row?.rowid)
          throw new Error("session DB write did not return a row");
        index.run(row.rowid, searchTokens(m.text).join(" "));
      }
      for (const current of existing.values()) {
        removeIndex.run(current.rowid ?? null);
        removeMessage.run(current.rowid ?? null);
      }
      if (timeline) writeTimeline(db, location, sessionId, digest, timeline);
      return {
        status: "indexed" as const,
        ...location,
        messages: messages.length,
      };
    });
  } finally {
    db.close();
  }
}

function matchesMessage(
  current: Record<string, SQLInputValue>,
  next: SessionMessage,
): boolean {
  return (
    current.parent_id === next.parentId &&
    current.role === next.role &&
    current.at === next.at &&
    current.body === next.text
  );
}

type Ref = Scope & {
  sessionId: string;
  messageId: string;
};
type Row = {
  session_id: string;
  message_id: string;
  parent_id: string | null;
  role: Role;
  at: string;
  body: string;
};

function readRow(r: Record<string, SQLInputValue>): Row {
  const { session_id, message_id, parent_id, role, at, body } = r;
  if (
    typeof session_id !== "string" ||
    typeof message_id !== "string" ||
    (parent_id !== null && typeof parent_id !== "string") ||
    (role !== "user" && role !== "assistant") ||
    typeof at !== "string" ||
    typeof body !== "string"
  )
    throw new Error("invalid session DB row");
  return { session_id, message_id, parent_id, role, at, body };
}
type Search = { mode: "search"; text: string; limit: number };
type Around = { mode: "around"; ref: Ref; before: number; after: number; includeTools: boolean };
type OutputSearch = { mode: "output"; text: string; limit: number };
type OutputRead = { mode: "output"; outputRef: OutputRef; offset: number };
type Query = Search | Around | OutputSearch | OutputRead;

function bounded(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
): number {
  if (value === undefined) return fallback;
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < min ||
    value > max
  )
    throw new Error("query limit is out of range");
  return value;
}

function parseQuery(input: unknown): Query {
  const q = object(input);
  if (
    (q.mode === "search" || q.mode === "output") &&
    Object.keys(q).every((key) => ["mode", "text", "limit"].includes(key))
  ) {
    if (
      typeof q.text !== "string" ||
      !q.text.trim() ||
      q.text.length > QUERY.maxTextLength
    )
      throw new Error(
        `search text must have 1 to ${QUERY.maxTextLength} characters`,
      );
    const limit = bounded(q.limit, QUERY.defaultHits, 1, QUERY.maxHits);
    return q.mode === "output"
      ? { mode: "output", text: q.text.trim(), limit }
      : { mode: "search", text: q.text, limit };
  }
  if (
    q.mode === "around" &&
    Object.keys(q).every((key) =>
      ["mode", "ref", "before", "after", "includeTools"].includes(key),
    )
  ) {
    const ref = object(q.ref);
    if (
      !Object.keys(ref).every((key) =>
        ["project", "scope", "sessionId", "messageId"].includes(key),
      )
    )
      throw new Error("invalid reference");
    if (q.includeTools !== undefined && typeof q.includeTools !== "boolean")
      throw new Error("includeTools must be a boolean");
    return {
      mode: "around",
      ref: {
        ...parseScope(ref),
        sessionId: identifier(ref.sessionId),
        messageId: identifier(ref.messageId),
      },
      before: bounded(q.before, QUERY.defaultContext, 0, QUERY.maxContext),
      after: bounded(q.after, QUERY.defaultContext, 0, QUERY.maxContext),
      includeTools: q.includeTools === true,
    };
  }
  if (
    q.mode === "output" &&
    Object.keys(q).every((key) => ["mode", "outputRef", "offset"].includes(key))
  ) {
    const ref = object(q.outputRef);
    if (
      !Object.keys(ref).every((key) => ["project", "scope", "id"].includes(key))
    )
      throw new Error("invalid output reference");
    return {
      mode: "output",
      outputRef: { ...parseScope(ref), id: identifier(ref.id) },
      offset: bounded(q.offset, 0, 0, TOOL_OUTPUT.maxBytes),
    };
  }
  throw new Error(
    "expected search, around, or output without a project override",
  );
}

function reference(location: Scope, r: Row): Ref {
  return {
    project: location.project,
    scope: location.scope,
    sessionId: r.session_id,
    messageId: r.message_id,
  };
}

function search(db: DatabaseSync, location: Scope, q: Search) {
  const needle = normalize(q.text);
  const tokens = [...new Set(searchTokens(needle))].slice(0, QUERY.maxTokens);
  if (!tokens.length) return [];
  // Only generated letter/number tokens enter the FTS expression. SQL literals
  // and refinements are parameterized independently.
  const match = tokens.map((t) => `"${t}"`).join(" OR ");
  const sql = `SELECT m.*, (instr(m.normalized, ?) > 0) AS exact
    FROM search_fts JOIN messages m ON m.rowid=search_fts.rowid
    WHERE search_fts MATCH ?
    ORDER BY exact DESC, bm25(search_fts), m.at DESC, m.rowid ASC LIMIT ?`;
  return db
    .prepare(sql)
    .all(needle, match, q.limit)
    .map((entry, rank) => {
      const r = readRow(entry);
      const hit = r.body.toLowerCase().indexOf(needle);
      const start = Math.max(0, hit - QUERY.excerptLead);
      return {
        exact: Number(entry.exact),
        rank,
        ref: reference(location, r),
        at: r.at,
        role: r.role,
        excerpt:
          (start ? "…" : "") +
          r.body.slice(start, start + QUERY.excerptLength) +
          (r.body.length > start + QUERY.excerptLength ? "…" : ""),
      };
    });
}

function around(db: DatabaseSync, q: Around) {
  const { sessionId, messageId } = q.ref;
  const get = db.prepare(
    "SELECT * FROM messages WHERE session_id=? AND message_id=?",
  );
  const children = db.prepare(
    "SELECT * FROM messages WHERE session_id=? AND parent_id=? ORDER BY at,message_id LIMIT 2",
  );
  const row = (id: string) => {
    const entry = get.get(sessionId, id);
    return entry ? readRow(entry) : undefined;
  };
  const focus = row(messageId);
  if (!focus) return null;
  const rows = [focus];
  let parent = focus.parent_id;
  for (let i = 0; i < q.before && parent !== null; i++) {
    const previous = row(parent);
    if (!previous) break;
    rows.unshift(previous);
    parent = previous.parent_id;
  }
  let current = focus;
  let hasFork = false;
  for (let i = 0; i < q.after; i++) {
    const next = children.all(sessionId, current.message_id).map(readRow);
    if (next.length > 1) hasFork = true;
    if (next.length !== 1 || !next[0]) break;
    current = next[0];
    rows.push(current);
  }
  return {
    hasFork,
    messages: rows.map((r) => ({
      ref: reference(q.ref, r),
      focus: r.message_id === focus.message_id,
      at: r.at,
      role: r.role satisfies SessionMessage["role"],
      text: r.body.slice(0, QUERY.maxContextTextLength),
      truncated: r.body.length > QUERY.maxContextTextLength,
    })),
    ...(q.includeTools ? { timeline: aroundToolTimeline(db, sessionId, rows.map((row) => row.message_id)) } : {}),
  };
}

function collectScopeResults<T>(
  state: string,
  projects: Set<string>,
  read: (db: DatabaseSync, scope: Scope) => T[],
) {
  const results: T[] = [];
  for (const project of projects) {
    for (const scope of indexedScopes(state, project)) {
      const db = forScope(state, scope, false);
      if (!db) continue;
      try {
        results.push(...read(db, scope));
      } finally {
        db.close();
      }
    }
  }
  return results;
}

function searchProjects(state: string, projects: Set<string>, query: Search) {
  const hits = collectScopeResults(state, projects, (db, scope) =>
    search(db, scope, query),
  );
  // BM25 scores are local to each corpus. Merge by exactness and within-scope rank.
  hits.sort(
    (a, b) =>
      b.exact - a.exact ||
      a.rank - b.rank ||
      b.at.localeCompare(a.at) ||
      a.ref.project.localeCompare(b.ref.project) ||
      a.ref.scope.localeCompare(b.ref.scope),
  );
  return hits
    .slice(0, query.limit)
    .map(({ exact: _exact, rank: _rank, ...hit }) => hit);
}

export function queryProject(
  state: string,
  projectKey: string,
  query: unknown,
  additionalProjects: readonly string[] = [],
) {
  const q = parseQuery(query);
  if (additionalProjects.length > QUERY.maxAdditionalProjects)
    throw new Error(
      `at most ${QUERY.maxAdditionalProjects} additional projects`,
    );
  const project = key(projectKey);
  const allowed = new Set([project, ...additionalProjects.map(key)]);
  if (q.mode === "search")
    return {
      status: "ok" as const,
      project,
      hits: searchProjects(state, allowed, q),
    };
  const notFound = { status: "not-found" as const, project };
  if (q.mode === "output") {
    if ("text" in q) {
      const outputs = collectScopeResults(state, allowed, (db, scope) =>
        searchToolOutputs(db, scope, q.text, q.limit),
      );
      outputs.sort((a, b) => b.at.localeCompare(a.at));
      return {
        status: "ok" as const,
        project,
        outputs: outputs.slice(0, q.limit),
      };
    }
    if (!allowed.has(q.outputRef.project)) return notFound;
    const db = forScope(state, q.outputRef, false);
    if (!db) return notFound;
    try {
      const output = readToolOutput(db, q.outputRef, q.offset);
      return output ? { status: "ok" as const, project, output } : notFound;
    } finally {
      db.close();
    }
  }
  if (!allowed.has(q.ref.project)) return notFound;
  const db = forScope(state, q.ref, false);
  if (!db) return notFound;
  try {
    // A neighboring-turn read must not mix two concurrently imported snapshots.
    db.exec("BEGIN");
    const result = around(db, q);
    return result ? { status: "ok" as const, project, ...result } : notFound;
  } finally {
    db.close();
  }
}
