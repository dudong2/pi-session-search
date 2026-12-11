import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { projectPiSession, readPiSnapshot } from "../src/pi-log.ts";
import {
  SCOPE_MARKER,
  ensureRegisteredScope,
  importLegacy,
  listProjects,
  registerProject,
  resolveProject,
} from "../src/projects.ts";
import type { SessionSnapshot } from "../src/session-contract.ts";
import { ingestSession, querySessions } from "../src/sessions.ts";

const at = "2026-12-10T12:00:00.000Z";

function fixture(t: { after: (run: () => void) => void }) {
  const root = mkdtempSync(join(tmpdir(), "session-db-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const a = join(root, "a");
  const b = join(root, "b");
  mkdirSync(a);
  mkdirSync(b);
  return { root, a, b, state: join(root, "state") };
}

function snapshot(cwd: string, text: string, harness = "pi"): SessionSnapshot {
  return {
    version: 1,
    harness,
    sessionId: "example-run",
    cwd,
    messages: [{ id: "u1", parentId: null, role: "user", at, text }],
  };
}

function piLog(cwd: string) {
  const header = { type: "session", version: 3, cwd, id: "example-run" };
  const e = (
    id: string,
    parentId: string | null,
    type: string,
    value: object,
  ) => ({ id, parentId, type, timestamp: at, ...value });
  return [
    header,
    [
      e("sys", null, "message", {
        message: { role: "system", content: "HIDDEN_SYSTEM" },
      }),
      e("u1", "sys", "message", {
        message: { role: "user", content: "설치 버전을 고정하기로 했어?" },
      }),
      e("old", "u1", "custom_message", {
        customType: "pi-memory-reference",
        content: "OLD_HINDSIGHT",
      }),
      e("a1", "old", "message", {
        message: {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "HIDDEN_REASONING" },
            {
              type: "text",
              text: "npm으로 설치하고 rev.2에 고정하지 않습니다.",
            },
            { type: "toolCall", arguments: { secret: "HIDDEN_ARGUMENT" } },
          ],
        },
      }),
      e("res", "a1", "message", {
        message: {
          role: "toolResult",
          content: [{ type: "text", text: "HIDDEN_RESULT" }],
        },
      }),
      e("u2", "res", "message", {
        message: { role: "user", content: "좋아 그렇게 하자." },
      }),
      e("fork", "u1", "message", {
        message: { role: "assistant", content: "대안은 로컬 설치." },
      }),
    ],
  ] as const;
}

test("projects bind explicit roots, not nested repositories or matching origin paths", (t) => {
  const { a, b, state } = fixture(t);
  const p = registerProject(state, "one", a, false);
  assert.equal(resolveProject(a, state), p.id);
  assert.equal(resolveProject(b, state), null);
  const child = join(a, "repo");
  mkdirSync(child);
  assert.equal(resolveProject(child, state), p.id);
  writeFileSync(join(child, ".git"), "gitdir: arbitrary\n");
  assert.equal(resolveProject(child, state), null);
  registerProject(state, p.id, b, true);
  assert.equal(resolveProject(b, state), p.id);
  assert.throws(
    () => registerProject(state, "two", b, false),
    /different project/,
  );
  renameSync(b, `${b}-before-move`);
  mkdirSync(b);
  assert.equal(resolveProject(b, state), null);
  registerProject(state, p.id, b, true);
  assert.equal(resolveProject(b, state), p.id);
});

test("scope markers are not authorization and never overwrite a conflicting file", (t) => {
  const { a, b, state } = fixture(t);
  const project = registerProject(state, "trusted", a, false);
  const original = readFileSync(join(a, SCOPE_MARKER), "utf8");
  const copied = join(b, SCOPE_MARKER);
  writeFileSync(copied, original);
  assert.equal(resolveProject(b, state), null);
  assert.equal(ensureRegisteredScope(b, state), false);
  assert.throws(
    () => registerProject(state, "another", b, false),
    /does not match/,
  );
  assert.deepEqual(
    listProjects(state).map(({ id }) => id),
    [project.id],
  );
  assert.equal(readFileSync(copied, "utf8"), original);
  const oldRootMarker = join(a, SCOPE_MARKER);
  unlinkSync(oldRootMarker);
  assert.equal(resolveProject(a, state), project.id);
  assert.equal(ensureRegisteredScope(a, state), true);
  assert.equal(
    JSON.parse(readFileSync(oldRootMarker, "utf8")).projectId,
    project.id,
  );
  writeFileSync(
    oldRootMarker,
    JSON.stringify({ ...JSON.parse(original), projectId: "project_wrong" }),
  );
  assert.throws(() => resolveProject(a, state), /does not match/);
});

test("Pi projection stores public text only and preserves correct ancestry", async (t) => {
  const { root, a, state } = fixture(t);
  const [header, entries] = piLog(a);
  const file = join(root, "session.jsonl");
  writeFileSync(
    file,
    `${[header, ...entries].map((v) => JSON.stringify(v)).join("\n")}\n`,
  );
  const projected = await readPiSnapshot(file);
  assert.deepEqual(projected, projectPiSession(header, entries));
  assert.deepEqual(
    projected.messages.map(({ id, parentId }) => [id, parentId]),
    [
      ["u1", null],
      ["a1", "u1"],
      ["u2", "a1"],
      ["fork", "u1"],
    ],
  );
  assert.doesNotMatch(JSON.stringify(projected), /HIDDEN_|OLD_HINDSIGHT/);
  const p = registerProject(state, "one", a, false);
  assert.equal(ingestSession(state, projected).status, "indexed");
  assert.equal(ingestSession(state, projected).status, "unchanged");
  const around = (messageId: string) =>
    querySessions(state, a, {
      mode: "around",
      ref: {
        projectId: p.id,
        harness: "pi",
        sessionId: "example-run",
        messageId,
      },
    });
  const anchor = around("u2");
  assert.ok("messages" in anchor);
  assert.deepEqual(
    anchor.messages.map((x) => x.ref.messageId),
    ["u1", "a1", "u2"],
  );
  const fork = around("u1");
  assert.ok("messages" in fork);
  assert.ok(fork.hasFork);
  assert.equal(fork.messages.length, 1);
  const db = new DatabaseSync(
    join(state, "projects", p.id, "sessions.sqlite"),
    { readOnly: true },
  );
  try {
    assert.doesNotMatch(
      JSON.stringify(db.prepare("SELECT body FROM messages").all()),
      /HIDDEN_|OLD_HINDSIGHT/,
    );
  } finally {
    db.close();
  }
});

test("Hangul BM25, exact identifier priority, redaction, snapshot refresh and cross-project ID collision", (t) => {
  const { a, b, state } = fixture(t);
  const one = registerProject(state, "one", a, false);
  registerProject(state, "two", b, false);
  const first = snapshot(
    a,
    '세션을 검색합니다. 맥락 rev.2 npm으로 password="synthetic_secret_for_test"',
  );
  ingestSession(state, first);
  ingestSession(
    state,
    snapshot(a, "구버전 rev.1의 세션은 데이터베이스에 있습니다.", "omp"),
  );
  ingestSession(state, snapshot(b, "세션을 별도 프로젝트에 저장했습니다."));
  const find = (text: string) => {
    const r = querySessions(state, a, { mode: "search", text });
    assert.ok(r.hits);
    return r.hits;
  };
  assert.equal(find("세션").length, 2);
  assert.equal(find("검색").length, 1);
  assert.equal(find("npm").length, 1);
  const match = find("rev.2").at(0);
  assert.ok(match);
  assert.equal(match.ref.harness, "pi");
  assert.match(match.excerpt, /REDACTED/);
  assert.doesNotMatch(match.excerpt, /synthetic_secret_for_test/);
  assert.equal(
    querySessions(state, b, { mode: "around", ref: match.ref }).status,
    "not-found",
  );
  assert.equal(find("별도 프로젝트").length, 0);
  assert.throws(
    () =>
      querySessions(state, a, {
        mode: "search",
        text: "세션",
        projectId: one.id,
      }),
    /project override/,
  );
  ingestSession(state, snapshot(a, "수정된 발언"));
  assert.equal(find("검색").length, 0);
  assert.equal(find("수정").length, 1);
  ingestSession(state, { ...first, messages: [] });
  assert.equal(find("수정").length, 0);
});

test("legacy apply removes only verified markers after preserving IDs and aliases", (t) => {
  const { a, b, root, state } = fixture(t);
  const path = join(root, "legacy.json");
  const good = join(a, ".pi-memory-scope.json");
  const stale = join(b, ".pi-memory-scope.json");
  const unrelated = join(b, "unrelated.json");
  const marker = JSON.stringify({
    version: 2,
    projectId: "project_keep",
    scopeId: "scope_a",
  });
  writeFileSync(good, marker);
  writeFileSync(stale, marker);
  const unrelatedData = JSON.stringify({
    ...JSON.parse(marker),
    scopeId: "scope_c",
  });
  writeFileSync(unrelated, unrelatedData);
  const original = JSON.stringify({
    projects: {
      project_keep: {
        projectId: "project_keep",
        name: "Keep",
        aliases: ["previous"],
      },
    },
    scopes: {
      scope_a: {
        scopeId: "scope_a",
        projectId: "project_keep",
        markerPath: good,
      },
      scope_b: {
        scopeId: "scope_b",
        projectId: "project_keep",
        markerPath: stale,
      },
      scope_c: {
        scopeId: "scope_c",
        projectId: "project_keep",
        markerPath: unrelated,
      },
    },
  });
  writeFileSync(path, original);
  const result = importLegacy(state, path, false);
  assert.deepEqual(result.projects, [
    { id: "project_keep", name: "Keep", aliases: ["previous"] },
  ]);
  assert.equal(result.skipped.length, 2);
  assert.deepEqual(result.removed, []);
  assert.equal(readFileSync(good, "utf8"), marker);
  assert.equal(resolveProject(a, state), null);
  const migrated = join(a, ".session-search.json");
  assert.throws(() => readFileSync(migrated), { code: "ENOENT" });
  const canonicalSource = realpathSync(good);
  assert.deepEqual(importLegacy(state, path, true).removed, [canonicalSource]);
  assert.deepEqual(JSON.parse(readFileSync(migrated, "utf8")), {
    version: 1,
    projectId: "project_keep",
    scopeId: "scope_a",
  });
  assert.throws(() => readFileSync(join(b, SCOPE_MARKER)), { code: "ENOENT" });
  assert.equal(resolveProject(a, state), "project_keep");
  assert.equal(resolveProject(b, state), null);
  assert.equal(readFileSync(path, "utf8"), original);
  assert.throws(() => readFileSync(good), { code: "ENOENT" });
  assert.equal(readFileSync(stale, "utf8"), marker);
  assert.equal(readFileSync(unrelated, "utf8"), unrelatedData);
  assert.deepEqual(importLegacy(state, path, true).removed, []);
  assert.equal(resolveProject(a, state), "project_keep");
});

test("a conflicting marker rolls back the whole legacy apply", (t) => {
  const { a, b, root, state } = fixture(t);
  const id = "project_legacy";
  const scopes = Object.fromEntries(
    [a, b].map((folder, i) => {
      const scopeId = `scope_${i}`;
      const markerPath = join(folder, ".pi-memory-scope.json");
      const scope = { projectId: id, scopeId };
      writeFileSync(markerPath, JSON.stringify({ version: 2, ...scope }));
      return [scopeId, { ...scope, markerPath }];
    }),
  );
  const catalog = join(root, "legacy.json");
  writeFileSync(
    catalog,
    JSON.stringify({
      projects: { [id]: { projectId: id, name: "legacy", aliases: [] } },
      scopes,
    }),
  );
  const conflict = JSON.stringify({
    version: 1,
    projectId: id,
    scopeId: "scope_other",
  });
  writeFileSync(join(b, SCOPE_MARKER), conflict);
  assert.throws(() => importLegacy(state, catalog, true), /does not match/);
  assert.deepEqual(listProjects(state), []);
  assert.throws(() => readFileSync(join(a, SCOPE_MARKER)), { code: "ENOENT" });
  assert.equal(readFileSync(join(b, SCOPE_MARKER), "utf8"), conflict);
  for (const [scopeId, { markerPath }] of Object.entries(scopes)) {
    assert.deepEqual(JSON.parse(readFileSync(markerPath, "utf8")), {
      version: 2,
      projectId: id,
      scopeId,
    });
  }
});

test("CLI imports Pi and a non-Pi envelope from different roots of one project", (t) => {
  const { root, a, b, state } = fixture(t);
  const run = (args: string[], input?: unknown) => {
    const result = spawnSync(
      process.execPath,
      [new URL("../dist/cli.js", import.meta.url).pathname, ...args],
      {
        cwd: a,
        env: { ...process.env, SESSION_SEARCH_STATE_DIR: state },
        input: input === undefined ? undefined : JSON.stringify(input),
        encoding: "utf8",
      },
    );
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const project = run(["project", "add", "test-project"]);
  run(["project", "link", project.id, b]);
  const [header, entries] = piLog(a);
  const file = join(root, "history.jsonl");
  writeFileSync(
    file,
    [header, ...entries].map((e) => JSON.stringify(e)).join("\n"),
  );
  run(["ingest", "--pi", file]);
  run(
    ["ingest"],
    snapshot(b, "설치 기록은 다른 하네스에도 있습니다.", "non-pi-test"),
  );
  const result = run(["query"], { mode: "search", text: "설치" });
  assert.deepEqual(
    new Set(
      result.hits.map((x: { ref: { harness: string } }) => x.ref.harness),
    ),
    new Set(["pi", "non-pi-test"]),
  );
});
