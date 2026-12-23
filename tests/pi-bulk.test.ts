import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { registerScope } from "../src/projects.ts";
import { bulkIngestTranscripts } from "../src/transcript-bulk.ts";
import { readTranscriptSnapshot } from "../src/transcript-log.ts";
import { querySessions } from "./session-fixtures.ts";

const at = "2026-12-10T12:00:00.000Z";

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "pi-session-search-bulk-"));
  const state = join(dir, "state");
  const sessions = join(dir, "logs");
  const current = join(dir, "checkout");
  mkdirSync(sessions);
  mkdirSync(current);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, state, sessions, current };
}

function log(path: string, cwd: string, id: string, text: string) {
  const header = { type: "session", version: 3, cwd, id };
  const turn = {
    type: "message",
    id: "user",
    parentId: null,
    timestamp: at,
    message: { role: "user", content: text },
  };
  const original = `${JSON.stringify(header)}\n${JSON.stringify(turn)}\n`;
  writeFileSync(path, original);
  return original;
}

function ingest(state: string, cwd: string, ...args: string[]) {
  return spawnSync(
    process.execPath,
    [new URL("../dist/cli.js", import.meta.url).pathname, "ingest", ...args],
    {
      cwd,
      encoding: "utf8",
      env: { ...process.env, PI_SESSION_SEARCH_STATE_DIR: state },
    },
  );
}

test("CLI rejects removed OMP ingest flags without writing an index", (t) => {
  const { state, sessions, current } = fixture(t);
  registerScope(state, { project: "product", scope: "app" }, current);
  const file = join(sessions, "valid.jsonl");
  log(file, current, "valid", "기록");
  for (const args of [["--omp", file], ["--omp-dir", sessions, "--apply"]]) {
    const run = ingest(state, current, ...args);
    assert.equal(run.status, 1, run.stderr);
    assert.match(run.stderr, /invalid usage/);
    assert.equal(run.stdout, "");
    assert.equal(existsSync(join(state, "projects")), false);
  }
});

test("CLI refuses a partial Pi import, then uses the folder map and supports reruns", (t) => {
  const { state, sessions, dir, current } = fixture(t);
  registerScope(state, { project: "product", scope: "app" }, current);
  const logs = join(sessions, "nested", "deeper");
  mkdirSync(logs, { recursive: true });
  const a = join(logs, "a.jsonl");
  const b = join(logs, "b.jsonl");
  const older = "/retired/path/worktree";
  const oldOther = "/retired/path-old";
  const original = log(b, older, "old", "기록 과거 대화");
  log(a, current, "new", "기록 새 대화");
  log(join(logs, "c.jsonl"), oldOther, "other", "기록 다른 프로젝트");
  writeFileSync(
    join(sessions, "trace.jsonl"),
    JSON.stringify({ recordType: "message", childIndex: 0, version: 1 }),
  );
  const cli = (...args: string[]) => {
    const run = ingest(state, current, "--pi-dir", sessions, ...args);
    assert.ok(run.stdout, run.stderr);
    return { exit: run.status, out: JSON.parse(run.stdout) };
  };
  const preview = cli();
  assert.equal(preview.exit, 0);
  assert.equal(preview.out.sessions, 3);
  assert.equal(preview.out.ignoredOtherJsonl, 1);
  assert.deepEqual(preview.out.unmapped, [
    { cwd: oldOther, count: 1 },
    { cwd: older, count: 1 },
  ]);
  assert.equal(existsSync(join(state, "projects")), false);
  const map = join(dir, "map.json");
  const oldMapping = {
    cwd: "/retired/path",
    project: "product",
    scope: "old-app",
  };
  writeFileSync(map, JSON.stringify([oldMapping]));
  const blocked = cli("--map", map, "--apply");
  assert.equal(blocked.exit, 1);
  assert.equal(blocked.out.status, "blocked");
  assert.deepEqual(blocked.out.unmapped, [{ cwd: oldOther, count: 1 }]);
  assert.equal(existsSync(join(state, "projects")), false);
  writeFileSync(
    map,
    JSON.stringify([
      oldMapping,
      { cwd: oldOther, project: "other", scope: "offline" },
    ]),
  );
  const applied = cli("--map", map, "--apply");
  assert.equal(applied.exit, 0);
  assert.equal(applied.out.indexed, 3);
  assert.equal(applied.out.status, "applied");
  assert.equal(readFileSync(b, "utf8"), original);
  const q = { mode: "search", text: "기록" };
  const hits = querySessions(state, current, q);
  assert.ok("hits" in hits && hits.hits);
  assert.deepEqual(
    hits.hits.map((hit) => hit.ref),
    [
      { project: "product", scope: "app", sessionId: "new", messageId: "user" },
      {
        project: "product",
        scope: "old-app",
        sessionId: "old",
        messageId: "user",
      },
    ],
  );
  const expanded = querySessions(state, current, q, ["other"]);
  assert.ok("hits" in expanded && expanded.hits);
  assert.equal(expanded.hits.length, 3);
  const again = cli("--apply", "--map", map);
  assert.equal(again.exit, 0);
  assert.equal(again.out.unchanged, 3);
});

test("invalid entries block all writes and a repeated ID is reported rather than overwritten", async (t) => {
  const { state, sessions, current } = fixture(t);
  registerScope(state, { project: "product", scope: "app" }, current);
  const a = join(sessions, "a.jsonl");
  const b = join(sessions, "b.jsonl");
  log(a, current, "good", "기록 정상");
  log(b, current, "bad", "기록 전까지는 정상");
  appendFileSync(b, '{"type":"message"');
  const invalid = await bulkIngestTranscripts(state, sessions, undefined, true);
  assert.equal(invalid.status, "blocked");
  assert.deepEqual(
    invalid.issues.map(({ reason }) => reason),
    ["invalid-or-changed-session"],
  );
  assert.equal(existsSync(join(state, "projects")), false);
  log(b, current, "good", "기록 다른 원본");
  const duplicate = await bulkIngestTranscripts(state, sessions, undefined, true);
  assert.equal(duplicate.status, "blocked");
  assert.deepEqual(
    duplicate.issues.map(({ reason }) => reason),
    ["duplicate-session-id-in-scope"],
  );
  assert.equal(existsSync(join(state, "projects")), false);
});

test("bulk re-import does not replace or erase already indexed turns", async (t) => {
  const { state, sessions, current } = fixture(t);
  registerScope(state, { project: "product", scope: "app" }, current);
  const file = join(sessions, "old.jsonl");
  log(file, current, "existing", "기록 보존");
  assert.equal(
    (await bulkIngestTranscripts(state, sessions, undefined, true)).indexed,
    1,
  );
  log(file, current, "existing", "기록 덮어쓰기");
  const result = await bulkIngestTranscripts(state, sessions, undefined, true);
  assert.equal(result.status, "incomplete");
  assert.deepEqual(
    result.issues.map(({ reason }) => reason),
    ["would-replace-existing-messages"],
  );
  const search = querySessions(state, current, {
    mode: "search",
    text: "기록",
  });
  assert.ok("hits" in search && search.hits);
  assert.deepEqual(
    search.hits.map(({ excerpt }) => excerpt),
    ["기록 보존"],
  );
});

test("indexes both branches of a Pi log over 32 MiB without indexing tool output", async (t) => {
  const { sessions, current, state } = fixture(t);
  registerScope(state, { project: "product", scope: "app" }, current);
  const file = join(sessions, "large.jsonl");
  log(file, current, "large", "첫 공개 문장");
  const hidden = "x".repeat(1024 * 1024);
  let parentId = "user";
  for (let i = 0; i < 33; i++) {
    const id = `tool${i}`;
    appendFileSync(
      file,
      `${JSON.stringify({ type: "message", id, parentId, timestamp: at, message: { role: "toolResult", content: hidden } })}\n`,
    );
    parentId = id;
  }
  appendFileSync(
    file,
    [
      {
        type: "message",
        id: "reply",
        parentId,
        timestamp: at,
        message: { role: "assistant", content: "마지막 공개 답변" },
      },
      {
        type: "message",
        id: "alternate",
        parentId: "user",
        timestamp: at,
        message: { role: "assistant", content: "분기의 공개 답변" },
      },
    ]
      .map((entry) => JSON.stringify(entry))
      .join("\n"),
  );
  const snapshot = await readTranscriptSnapshot(file);
  assert.deepEqual(
    snapshot.messages.map(({ id, parentId, text }) => ({ id, parentId, text })),
    [
      { id: "user", parentId: null, text: "첫 공개 문장" },
      { id: "reply", parentId: "user", text: "마지막 공개 답변" },
      { id: "alternate", parentId: "user", text: "분기의 공개 답변" },
    ],
  );
  const run = ingest(state, current, "--pi", file);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(JSON.parse(run.stdout).messages, 3);
  const query = querySessions(state, current, { mode: "search", text: "공개" });
  assert.ok("hits" in query && query.hits);
  assert.equal(query.hits.length, 3);
});

test("applies the 32 MiB memory limit to searchable text, not raw session logs", async (t) => {
  const { sessions, current } = fixture(t);
  const file = join(sessions, "long.jsonl");
  const header = { type: "session", version: 3, cwd: current, id: "long" };
  writeFileSync(file, `${JSON.stringify(header)}\n`);
  const message = { role: "user", content: "한".repeat(500_000) };
  const appendTurn = (i: number) => {
    const entry = {
      id: `message${i}`,
      parentId: i === 0 ? null : `message${i - 1}`,
      type: "message",
      timestamp: at,
      message,
    };
    appendFileSync(file, `${JSON.stringify(entry)}\n`);
  };
  for (let i = 0; i < 22; i++) appendTurn(i);
  assert.equal((await readTranscriptSnapshot(file)).messages.length, 22);
  appendTurn(22);
  await assert.rejects(
    readTranscriptSnapshot(file),
    /searchable session text exceeds 32 MiB/,
  );
});
