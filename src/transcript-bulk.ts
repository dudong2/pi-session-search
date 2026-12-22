import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, opendir } from "node:fs/promises";
import { isAbsolute, join, posix, win32 } from "node:path";
import { MAX_CWD_LENGTH, PROJECT } from "./constants.ts";
import { importRegistered } from "./migration.ts";
import {
  type Scope,
  directory,
  matchesScope,
  parseScope,
  resolveScope,
  scopeRoots,
} from "./projects.ts";
import { object, type SessionSnapshot } from "./session-contract.ts";
import { saveSession } from "./shared-index.ts";
import {
  type TranscriptHarness,
  type TranscriptHeader,
  readTranscriptHeader,
  readTranscriptSnapshot,
} from "./transcript-log.ts";

type Mapping = { cwd: string; target: Scope };
type Route = {
  target: Scope;
  source: "registered" | "mapping" | "pending-registration";
};
type Candidate = { path: string; header: TranscriptHeader; route: Route };
type Issue = { path: string; reason: string };
type BulkResult = {
  status: "preview" | "blocked" | "applied" | "incomplete";
  sessions: number;
  ignoredOtherJsonl: number;
  skippedSymlinks: number;
  ready: ({ count: number } & Scope)[];
  unmapped: { cwd: string; count: number }[];
  pendingRegistration: ({ cwd: string; count: number } & Scope)[];
  issues: Issue[];
  indexed: number;
  unchanged: number;
  empty: number;
};

function historicalPath(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length > MAX_CWD_LENGTH ||
    value.includes("\0")
  )
    throw new Error("invalid historical cwd");
  if (value.startsWith("/"))
    return posix.normalize(value).replace(/\/$/, "") || "/";
  if (/^(?:[A-Za-z]:[\\/]|\\\\)/.test(value) && win32.isAbsolute(value))
    return win32.normalize(value).replaceAll("\\", "/").replace(/\/$/, "");
  throw new Error("historical cwd must be absolute");
}

async function readMappings(path: string | undefined): Promise<Mapping[]> {
  if (path === undefined) return [];
  const limit = PROJECT.maxMappingBytes;
  const fd = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  let input: unknown;
  try {
    const stat = await fd.stat();
    if (!stat.isFile() || stat.size > limit)
      throw new Error("invalid or oversized mapping file");
    const bytes = Buffer.alloc(limit + 1);
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await fd.read(
        bytes,
        length,
        bytes.length - length,
        length,
      );
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length > limit) throw new Error("mapping file is too large");
    input = JSON.parse(bytes.toString("utf8", 0, length));
  } finally {
    await fd.close();
  }
  if (!Array.isArray(input) || input.length > PROJECT.maxMappings)
    throw new Error("expected an array of cwd/project/scope mappings");
  const mappings = new Map<string, Scope>();
  for (const value of input) {
    const row = object(value);
    const cwd = historicalPath(row.cwd);
    if (
      cwd === "/" ||
      /^[A-Za-z]:$/.test(cwd) ||
      /^\/\/[^/]+\/[^/]+$/.test(cwd)
    )
      throw new Error("cannot map an entire filesystem root");
    if (mappings.has(cwd)) throw new Error("duplicate mapping path");
    mappings.set(cwd, parseScope(row));
  }
  return [...mappings]
    .map(([cwd, target]) => ({ cwd, target }))
    .sort((a, b) => b.cwd.length - a.cwd.length);
}

async function* sessionFiles(
  root: string,
  report: BulkResult,
  depth: number,
): AsyncGenerator<string> {
  try {
    for await (const entry of await opendir(root)) {
      const path = join(root, entry.name);
      if (entry.isSymbolicLink()) report.skippedSymlinks++;
      else if (entry.isDirectory() && depth > 0)
        yield* sessionFiles(path, report, depth - 1);
      else if (entry.isFile() && entry.name.endsWith(".jsonl")) yield path;
      else if (entry.isFile() && entry.name.endsWith(".jsonl.gz"))
        report.issues.push({
          path,
          reason: "compressed-transcript-not-supported",
        });
    }
  } catch {
    report.issues.push({ path: root, reason: "unreadable-session-directory" });
  }
}

function routeFor(
  cwd: string,
  mappings: Mapping[],
  previous: Map<string, Scope>,
): Route | null {
  const path = historicalPath(cwd);
  if (isAbsolute(cwd)) {
    const registered = resolveScope(cwd);
    if (registered)
      return { target: parseScope(registered), source: "registered" };
  }
  if (isAbsolute(cwd) && previous.size) {
    for (const root of scopeRoots(cwd)) {
      const target = previous.get(root);
      if (target) return { target, source: "pending-registration" };
    }
  }
  const mapping = mappings.find(
    (m) => path === m.cwd || path.startsWith(`${m.cwd}/`),
  );
  return mapping ? { target: mapping.target, source: "mapping" } : null;
}

function increment<K>(map: Map<K, number>, key: K) {
  map.set(key, (map.get(key) ?? 0) + 1);
}

function snapshotDigest(snapshot: SessionSnapshot): string {
  return createHash("sha256").update(JSON.stringify(snapshot)).digest("hex");
}

async function readCandidate(harness: TranscriptHarness, candidate: Candidate) {
  const snapshot = await readTranscriptSnapshot(harness, candidate.path);
  if (
    candidate.header.sessionId !== snapshot.sessionId ||
    candidate.header.cwd !== snapshot.cwd
  )
    throw new Error("session header changed; retry the preview");
  return snapshot;
}

async function applyCandidates(
  state: string,
  harness: TranscriptHarness,
  candidates: Candidate[],
  report: BulkResult,
) {
  const digests = new Map<string, string>();
  for (const candidate of candidates) {
    try {
      digests.set(
        candidate.path,
        snapshotDigest(await readCandidate(harness, candidate)),
      );
    } catch {
      report.issues.push({
        path: candidate.path,
        reason: "invalid-or-changed-session",
      });
    }
  }
  if (report.issues.length) return "blocked";
  for (const candidate of candidates) {
    let reason = "session-changed-after-validation";
    try {
      const snapshot = await readCandidate(harness, candidate);
      if (snapshotDigest(snapshot) !== digests.get(candidate.path))
        throw new Error("session changed");
      if (
        candidate.route.source === "registered" &&
        !matchesScope(snapshot.cwd, candidate.route.target)
      )
        throw new Error("scope changed");
      reason = "scope-index-write-failed";
      const result = await saveSession(
        state,
        candidate.route.target,
        snapshot,
        { preserveExisting: true },
      );
      if (result.status === "existing-conflict") {
        report.issues.push({
          path: candidate.path,
          reason: "would-replace-existing-messages",
        });
      } else report[result.status]++;
    } catch {
      report.issues.push({ path: candidate.path, reason });
    }
  }
  return report.issues.length ? "incomplete" : "applied";
}

export async function bulkIngestTranscripts(
  harness: TranscriptHarness,
  state: string,
  root: string,
  mapFile: string | undefined,
  apply: boolean,
): Promise<BulkResult> {
  const mappings = await readMappings(mapFile);
  const previous = new Map(
    importRegistered(state, false).bindings.map(({ root, ...scope }) => [
      root,
      scope,
    ]),
  );
  const report: BulkResult = {
    status: "preview",
    sessions: 0,
    ignoredOtherJsonl: 0,
    skippedSymlinks: 0,
    ready: [],
    unmapped: [],
    pendingRegistration: [],
    issues: [],
    indexed: 0,
    unchanged: 0,
    empty: 0,
  };
  const ready = new Map<string, { count: number } & Scope>();
  const unmapped = new Map<string, number>();
  const pending = new Map<string, { cwd: string; count: number } & Scope>();
  const routes = new Map<string, Route | null>();
  const candidates = new Map<string, Candidate>();
  // OMP keeps subagent transcripts and tool journals below each primary file's artifact tree.
  for await (const path of sessionFiles(
    directory(root),
    report,
    harness === "omp" ? 1 : Number.POSITIVE_INFINITY,
  )) {
    let head: TranscriptHeader | null;
    try {
      head = await readTranscriptHeader(harness, path);
    } catch {
      report.issues.push({ path, reason: "unreadable-or-unsupported-header" });
      continue;
    }
    if (!head) {
      report.ignoredOtherJsonl++;
      continue;
    }
    report.sessions++;
    let route = routes.get(head.cwd);
    if (route === undefined) {
      try {
        route = routeFor(head.cwd, mappings, previous);
        routes.set(head.cwd, route);
      } catch {
        report.issues.push({
          path,
          reason: "invalid-cwd-or-conflicting-registration",
        });
        continue;
      }
    }
    if (!route) {
      increment(unmapped, head.cwd);
      continue;
    }
    const { target } = route;
    if (route.source === "pending-registration") {
      const entry = pending.get(head.cwd) ?? {
        cwd: head.cwd,
        ...target,
        count: 0,
      };
      entry.count++;
      pending.set(head.cwd, entry);
      continue;
    }
    const pair = `${target.project}/${target.scope}`;
    const entry = ready.get(pair) ?? { ...target, count: 0 };
    entry.count++;
    ready.set(pair, entry);
    const id = `${pair}/${head.sessionId}`;
    if (candidates.has(id))
      report.issues.push({ path, reason: "duplicate-session-id-in-scope" });
    else candidates.set(id, { path, header: head, route });
  }
  report.ready = [...ready.values()].sort(
    (a, b) =>
      a.project.localeCompare(b.project) || a.scope.localeCompare(b.scope),
  );
  report.unmapped = [...unmapped]
    .map(([cwd, count]) => ({ cwd, count }))
    .sort((a, b) => a.cwd.localeCompare(b.cwd));
  report.pendingRegistration = [...pending.values()].sort((a, b) =>
    a.cwd.localeCompare(b.cwd),
  );
  if (apply)
    report.status =
      report.unmapped.length ||
      report.pendingRegistration.length ||
      report.issues.length ||
      !report.sessions
        ? "blocked"
        : await applyCandidates(
            state,
            harness,
            [...candidates.values()],
            report,
          );
  return report;
}
