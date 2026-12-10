import { createHash } from "node:crypto";
import { join } from "node:path";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { openDatabase, resolveProject, transaction } from "./projects.ts";
import { identifier, object, parseSnapshot } from "./session-contract.ts";
import type { Role, SessionMessage } from "./session-contract.ts";

const schema = `
  CREATE TABLE IF NOT EXISTS sessions (
    harness TEXT NOT NULL, session_id TEXT NOT NULL, digest TEXT NOT NULL,
    PRIMARY KEY (harness, session_id)
  );
  CREATE TABLE IF NOT EXISTS messages (
    rowid INTEGER PRIMARY KEY,
    harness TEXT NOT NULL, session_id TEXT NOT NULL, message_id TEXT NOT NULL,
    parent_id TEXT, role TEXT NOT NULL, at TEXT NOT NULL, body TEXT NOT NULL, normalized TEXT NOT NULL,
    UNIQUE (harness, session_id, message_id),
    FOREIGN KEY (harness, session_id) REFERENCES sessions(harness, session_id)
  );
  CREATE INDEX IF NOT EXISTS message_parent ON messages(harness, session_id, parent_id);
  CREATE VIRTUAL TABLE IF NOT EXISTS search_fts USING fts5(tokens, tokenize='unicode61');
`;

function forProject(state: string, project: string, write: boolean) {
  const db = openDatabase(
    join(state, "projects", project, "sessions.sqlite"),
    write,
  );
  if (db && write) {
    try {
      db.exec(schema);
    } catch (error) {
      db.close();
      throw error;
    }
  }
  return db;
}

function normalize(text: string): string {
  return text.normalize("NFKC").toLowerCase().trim().replace(/\s+/gu, " ");
}

export function searchTokens(value: string): string[] {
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

// An allowlist of message blocks is the primary privacy boundary; masking known
// credential shapes in those public messages is deliberately conservative.
function redact(value: string): string {
  return value
    .replace(
      /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY-----|$)/gi,
      "[REDACTED]",
    )
    .replace(/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, "[REDACTED]")
    .replace(
      /\b(?:sk-|gh[pousr]_|github_pat_|glpat-|npm_|xox[baprs]-)[A-Za-z0-9_-]{12,}/g,
      "[REDACTED]",
    )
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]{8,}/gi, "Bearer [REDACTED]")
    .replace(
      /(\b(?:api[_-]?key|access[_-]?token|password|secret)\s*["']?\s*[:=]\s*)(?:"[^"\n]*"|'[^'\n]*'|[^\s"',;]+)/gi,
      "$1[REDACTED]",
    );
}

export function ingestSession(state: string, input: unknown) {
  const snapshot = parseSnapshot(input);
  const projectId = resolveProject(snapshot.cwd, state);
  if (!projectId) return { status: "unregistered" as const };
  if (!snapshot.messages.length) {
    const existing = forProject(state, projectId, false);
    if (!existing) return { status: "empty" as const, projectId };
    existing.close();
  }
  const { harness, sessionId } = snapshot;
  const messages = snapshot.messages.map((m) => ({
    ...m,
    text: redact(m.text),
  }));
  const digest = createHash("sha256")
    .update(JSON.stringify(messages))
    .digest("hex");
  const db = forProject(state, projectId, true);
  if (!db) throw new Error("project DB unavailable");
  try {
    return transaction(db, () => {
      const previous = db
        .prepare("SELECT digest FROM sessions WHERE harness=? AND session_id=?")
        .get(harness, sessionId);
      if (previous?.digest === digest)
        return {
          status: "unchanged" as const,
          projectId,
          messages: messages.length,
        };
      db.prepare(
        "INSERT INTO sessions VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET digest=excluded.digest",
      ).run(harness, sessionId, digest);
      const existing = new Map(
        db
          .prepare(
            "SELECT rowid,* FROM messages WHERE harness=? AND session_id=?",
          )
          .all(harness, sessionId)
          .map((r) => [String(r.message_id), r]),
      );
      const removeIndex = db.prepare("DELETE FROM search_fts WHERE rowid=?");
      const removeMessage = db.prepare("DELETE FROM messages WHERE rowid=?");
      const insert = db.prepare(`
        INSERT INTO messages(harness,session_id,message_id,parent_id,role,at,body,normalized)
        VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(harness,session_id,message_id) DO UPDATE SET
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
        if (
          current?.parent_id === m.parentId &&
          current.role === m.role &&
          current.at === m.at &&
          current.body === m.text
        )
          continue;
        if (current) removeIndex.run(current.rowid ?? null);
        const row = insert.get(
          harness,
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
      return {
        status: "indexed" as const,
        projectId,
        messages: messages.length,
      };
    });
  } finally {
    db.close();
  }
}

type Ref = {
  projectId: string;
  harness: string;
  sessionId: string;
  messageId: string;
};
type Row = {
  harness: string;
  session_id: string;
  message_id: string;
  parent_id: string | null;
  role: Role;
  at: string;
  body: string;
};

function readRow(r: Record<string, SQLInputValue>): Row {
  const { harness, session_id, message_id, parent_id, role, at, body } = r;
  if (
    typeof harness !== "string" ||
    typeof session_id !== "string" ||
    typeof message_id !== "string" ||
    (parent_id !== null && typeof parent_id !== "string") ||
    (role !== "user" && role !== "assistant") ||
    typeof at !== "string" ||
    typeof body !== "string"
  )
    throw new Error("invalid session DB row");
  return { harness, session_id, message_id, parent_id, role, at, body };
}
type Search = { mode: "search"; text: string; limit: number };
type Around = { mode: "around"; ref: Ref; before: number; after: number };
type Query = Search | Around;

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

export function parseQuery(input: unknown): Query {
  const q = object(input);
  if (
    q.mode === "search" &&
    Object.keys(q).every((key) => ["mode", "text", "limit"].includes(key))
  ) {
    if (typeof q.text !== "string" || !q.text.trim() || q.text.length > 300)
      throw new Error("search text must have 1 to 300 characters");
    return { mode: "search", text: q.text, limit: bounded(q.limit, 8, 1, 20) };
  }
  if (
    q.mode === "around" &&
    Object.keys(q).every((key) =>
      ["mode", "ref", "before", "after"].includes(key),
    )
  ) {
    const ref = object(q.ref);
    if (
      !Object.keys(ref).every((key) =>
        ["projectId", "harness", "sessionId", "messageId"].includes(key),
      )
    )
      throw new Error("invalid reference");
    return {
      mode: "around",
      ref: {
        projectId: identifier(ref.projectId),
        harness: identifier(ref.harness),
        sessionId: identifier(ref.sessionId),
        messageId: identifier(ref.messageId),
      },
      before: bounded(q.before, 2, 0, 6),
      after: bounded(q.after, 2, 0, 6),
    };
  }
  throw new Error("expected search or around without a project override");
}

function reference(projectId: string, r: Row): Ref {
  return {
    projectId,
    harness: r.harness,
    sessionId: r.session_id,
    messageId: r.message_id,
  };
}

function search(db: DatabaseSync, projectId: string, q: Search) {
  const needle = normalize(q.text);
  const tokens = [...new Set(searchTokens(needle))].slice(0, 40);
  if (!tokens.length) return [];
  // Only generated letter/number tokens enter the FTS expression. SQL literals
  // and refinements are parameterized independently.
  const match = tokens.map((t) => `"${t}"`).join(" OR ");
  const sql = `SELECT m.* FROM search_fts JOIN messages m ON m.rowid=search_fts.rowid
    WHERE search_fts MATCH ?
    ORDER BY (instr(m.normalized, ?) > 0) DESC, bm25(search_fts), m.at DESC, m.rowid ASC LIMIT ?`;
  return db
    .prepare(sql)
    .all(match, needle, q.limit)
    .map((entry) => {
      const r = readRow(entry);
      const hit = r.body.toLowerCase().indexOf(needle);
      const start = Math.max(0, hit - 100);
      return {
        ref: reference(projectId, r),
        at: r.at,
        role: r.role,
        excerpt:
          (start ? "…" : "") +
          r.body.slice(start, start + 480) +
          (r.body.length > start + 480 ? "…" : ""),
      };
    });
}

function around(db: DatabaseSync, q: Around) {
  const { projectId, harness, sessionId, messageId } = q.ref;
  const get = db.prepare(
    "SELECT * FROM messages WHERE harness=? AND session_id=? AND message_id=?",
  );
  const children = db.prepare(
    "SELECT * FROM messages WHERE harness=? AND session_id=? AND parent_id=? ORDER BY at,message_id LIMIT 2",
  );
  const row = (id: string) => {
    const entry = get.get(harness, sessionId, id);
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
    const next = children
      .all(harness, sessionId, current.message_id)
      .map(readRow);
    if (next.length > 1) hasFork = true;
    if (next.length !== 1 || !next[0]) break;
    current = next[0];
    rows.push(current);
  }
  return {
    hasFork,
    messages: rows.map((r) => ({
      ref: reference(projectId, r),
      focus: r.message_id === focus.message_id,
      at: r.at,
      role: r.role satisfies SessionMessage["role"],
      text: r.body.slice(0, 3500),
      truncated: r.body.length > 3500,
    })),
  };
}

export function querySessions(state: string, cwd: string, query: unknown) {
  const q = parseQuery(query);
  const projectId = resolveProject(cwd, state);
  if (!projectId) return { status: "unregistered" as const };
  if (q.mode === "around" && q.ref.projectId !== projectId)
    return { status: "not-found" as const, projectId };
  const db = forProject(state, projectId, false);
  if (!db)
    return q.mode === "search"
      ? { status: "ok" as const, projectId, hits: [] }
      : { status: "not-found" as const, projectId };
  try {
    if (q.mode === "search")
      return {
        status: "ok" as const,
        projectId,
        hits: search(db, projectId, q),
      };
    // A neighboring-turn read must not mix two concurrently imported snapshots.
    db.exec("BEGIN");
    const result = around(db, q);
    return result
      ? { status: "ok" as const, projectId, ...result }
      : { status: "not-found" as const, projectId };
  } finally {
    db.close();
  }
}
