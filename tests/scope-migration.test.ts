import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { openDatabase, registerScope, scopeIndexDirectory } from "../src/projects.ts";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const at = "2026-12-10T12:00:00.000Z";

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "pi-session-search-migrate-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const state = join(root, "state");
  const cwd = join(root, "checkout");
  mkdirSync(cwd);
  registerScope(state, { project: "sample", scope: "first" }, cwd);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PI_SESSION_SEARCH_STATE_DIR: state,
  };
  delete env.PI_SESSION_SEARCH_MCP_URL;
  const run = (args: string[], input?: object) => spawnSync(process.execPath, [cli, ...args], {
    cwd, env, encoding: "utf8", input: input && JSON.stringify(input),
  });
  function success(args: string[], input?: object) {
    const result = run(args, input);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  }
  return { state, cwd, run, success };
}

function legacyDb(state: string, scope: string, outputSchema: "old" | "recent") {
  const dir = scopeIndexDirectory(state, { project: "sample", scope }, true);
  assert.ok(dir);
  const path = join(dir, "sessions.sqlite");
  const db = openDatabase(path, true);
  assert.ok(db);
  try {
    db.exec(`
      CREATE TABLE sessions (
        harness TEXT NOT NULL, session_id TEXT NOT NULL, digest TEXT NOT NULL,
        PRIMARY KEY (harness, session_id)
      );
      CREATE TABLE messages (
        rowid INTEGER PRIMARY KEY,
        harness TEXT NOT NULL, session_id TEXT NOT NULL, message_id TEXT NOT NULL,
        parent_id TEXT, role TEXT NOT NULL, at TEXT NOT NULL, body TEXT NOT NULL, normalized TEXT NOT NULL,
        UNIQUE (harness, session_id, message_id),
        FOREIGN KEY (harness, session_id) REFERENCES sessions(harness, session_id)
      );
      CREATE INDEX message_parent ON messages(harness, session_id, parent_id);
      CREATE VIRTUAL TABLE search_fts USING fts5(tokens, tokenize = 'unicode61');
      INSERT INTO sessions VALUES ('omp', 'preserved', 'original-digest');
      INSERT INTO messages VALUES
        (42, 'omp', 'preserved', 'start', NULL, 'user', '${at}', 'migration beginning', 'migration beginning'),
        (85, 'omp', 'preserved', 'reply', 'start', 'assistant', '${at}', 'migration answer', 'migration answer'),
        (90, 'omp', 'preserved', 'fork', 'start', 'assistant', '${at}', 'migration alternate', 'migration alternate');
      INSERT INTO search_fts(rowid, tokens) VALUES (42, 'migration beginning'), (85, 'migration answer'), (90, 'migration alternate');
      CREATE TABLE tool_outputs (
        id TEXT NOT NULL UNIQUE, session_id TEXT NOT NULL, tool TEXT NOT NULL,
        at TEXT NOT NULL, body TEXT NOT NULL, bytes INTEGER NOT NULL
      );
    `);
    const body = "historical tool output";
    const outputAt = new Date().toISOString();
    db.prepare("INSERT INTO tool_outputs VALUES (?, ?, ?, ?, ?, ?)")
      .run("saved-output", "preserved", "bash", outputAt, body, Buffer.byteLength(body));
    if (outputSchema === "recent") db.exec(`
      ALTER TABLE tool_outputs ADD COLUMN harness TEXT NOT NULL DEFAULT 'pi';
      ALTER TABLE tool_outputs ADD COLUMN is_error INTEGER NOT NULL DEFAULT 0;
      UPDATE tool_outputs SET harness = 'omp', is_error = 1;
    `);
    return { path, outputAt, body };
  } finally {
    db.close();
  }
}

test("migration keeps searchable turns, their branches, and saved output references", (t) => {
  const { state, cwd, run, success } = fixture(t);
  const recent = legacyDb(state, "first", "recent");
  const older = legacyDb(state, "offline", "old");
  const preScope = join(state, "projects", "project_previous");
  mkdirSync(preScope, { mode: 0o700 });
  const preScopeDb = join(preScope, "sessions.sqlite");
  writeFileSync(preScopeDb, "older archive", { mode: 0o600 });
  const before = readFileSync(recent.path);
  const preview = success(["migrate"]);
  assert.deepEqual(preview.pending, ["first", "offline"].map(scope => ({ project: "sample", scope })));
  assert.deepEqual(readFileSync(recent.path), before);
  const oldQuery = run(["query"], { mode: "search", text: "beginning" });
  assert.equal(oldQuery.status, 1);
  assert.match(oldQuery.stderr, /requires migration/);
  assert.deepEqual(success(["migrate", "--apply"]).migrated, preview.pending);
  assert.equal(readFileSync(preScopeDb, "utf8"), "older archive");
  assert.deepEqual(success(["migrate", "--apply"]), { current: 2, pending: [], migrated: [] });

  const { hits } = success(["query"], { mode: "search", text: "beginning" });
  assert.deepEqual(hits.map((hit: { ref: unknown }) => hit.ref), preview.pending.map((scope: object) => ({
    ...scope, sessionId: "preserved", messageId: "start",
  })));
  const fork = success(["query"], { mode: "around", ref: hits[0].ref });
  assert.equal(fork.hasFork, true);
  assert.deepEqual(fork.messages.map((message: { text: string }) => message.text), ["migration beginning"]);
  const ancestry = success(["query"], { mode: "around", ref: { ...hits[0].ref, messageId: "reply" } });
  assert.deepEqual(ancestry.messages.map((message: { text: string }) => message.text), ["migration beginning", "migration answer"]);

  for (const [scope, legacy, isError] of [["first", recent, true], ["offline", older, false]] as const) {
    const ref = { project: "sample", scope, id: "saved-output" };
    assert.deepEqual(success(["query"], { mode: "output", outputRef: ref }).output, {
      outputRef: ref, sessionId: "preserved", tool: "bash", at: legacy.outputAt,
      text: legacy.body, offset: 0, nextOffset: null, isError,
    });
  }
  assert.equal(success(["ingest"], {
    version: 2, cwd, sessionId: "fresh", messages: [{ id: "turn", parentId: null, role: "user", at, text: "new after migration" }],
  }).status, "indexed");
  assert.equal(success(["query"], { mode: "search", text: "new after migration" }).hits[0].ref.sessionId, "fresh");
});

test("a duplicate session ID blocks migration before any scope is changed", (t) => {
  const { state, run } = fixture(t);
  const first = legacyDb(state, "first", "recent");
  const conflict = legacyDb(state, "second", "old");
  const db = openDatabase(conflict.path, true);
  assert.ok(db);
  try {
    db.exec("INSERT INTO sessions VALUES ('pi', 'preserved', 'other-digest');");
  } finally {
    db.close();
  }
  const firstBytes = readFileSync(first.path);
  const conflictBytes = readFileSync(conflict.path);
  const result = run(["migrate", "--apply"]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /sample\/second: duplicate session_id: preserved/);
  assert.deepEqual(readFileSync(first.path), firstBytes);
  assert.deepEqual(readFileSync(conflict.path), conflictBytes);
});
