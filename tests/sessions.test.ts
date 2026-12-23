import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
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
import {
  directoryIdentity,
  importLegacy,
  importRegistered,
} from "../src/migration.ts";
import { readTranscriptSnapshot } from "../src/transcript-log.ts";
import {
  SCOPE_MARKER,
  listProjects,
  openDatabase,
  registerProject,
  registerScope,
  rememberScopeSkip,
  resolveScope,
  scopeIndexDirectory,
  stateDirectory,
  suggestedProjectRoot,
} from "../src/projects.ts";
import type { SessionSnapshot } from "../src/session-contract.ts";
import { ingestSession, querySessions } from "./session-fixtures.ts";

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

function snapshot(
  cwd: string,
  text: string,
  sessionId = "example-run",
): SessionSnapshot {
  return {
    version: 2,
    sessionId,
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
        customType: "extension-context",
        content: "HIDDEN_EXTENSION",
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

test("project markers apply within their repository boundary", (t) => {
  const { a, b, state } = fixture(t);
  const p = registerScope(state, { project: "one", scope: "a" }, a);
  assert.deepEqual(resolveScope(a), p);
  assert.equal(resolveScope(b), null);
  const child = join(a, "repo");
  mkdirSync(child);
  assert.deepEqual(resolveScope(child), p);
  writeFileSync(join(child, ".git"), "gitdir: arbitrary\n");
  assert.equal(resolveScope(child), null);
  const other = registerScope(state, { project: "one", scope: "b" }, b);
  assert.deepEqual(resolveScope(b), other);
  assert.throws(
    () => registerScope(state, { project: "two", scope: "b" }, b),
    /does not match/,
  );
  const old = `${b}-before-move`;
  renameSync(b, old);
  mkdirSync(b);
  assert.equal(resolveScope(b), null);
  assert.equal(resolveScope(old)?.scope, other.scope);
  copyFileSync(join(old, SCOPE_MARKER), join(b, SCOPE_MARKER));
  assert.deepEqual(resolveScope(b), other);
});

test("a copied scope marker works directly and registration preserves conflicting markers", (t) => {
  const { a, b, state } = fixture(t);
  registerScope(state, { project: "trusted", scope: "a" }, a);
  const original = readFileSync(join(a, SCOPE_MARKER), "utf8");
  const copied = join(b, SCOPE_MARKER);
  writeFileSync(copied, original);
  assert.deepEqual(resolveScope(b), {
    project: "trusted",
    scope: "a",
    root: realpathSync(b),
  });
  assert.throws(
    () => registerScope(state, { project: "another", scope: "b" }, b),
    /does not match/,
  );
  assert.deepEqual(
    listProjects(state).map(({ project }) => project),
    ["trusted"],
  );
  assert.equal(readFileSync(copied, "utf8"), original);
  const oldRootMarker = join(a, SCOPE_MARKER);
  unlinkSync(oldRootMarker);
  assert.equal(resolveScope(a), null);
  assert.throws(() => readFileSync(oldRootMarker), { code: "ENOENT" });
  writeFileSync(
    oldRootMarker,
    JSON.stringify({ ...JSON.parse(original), project: "wrong" }),
  );
  assert.equal(resolveScope(a)?.project, "wrong");
});

test("previous markers preserve scope boundaries and the new name takes precedence", (t) => {
  const { a, state } = fixture(t);
  const nested = join(a, "nested");
  const child = join(nested, "child");
  mkdirSync(child, { recursive: true });
  registerScope(state, { project: "outer", scope: "outer" }, a);
  const previous = join(nested, ".session-search.json");
  writeFileSync(previous, JSON.stringify({ disabled: true }));
  assert.equal(suggestedProjectRoot(child), realpathSync(nested));
  assert.equal(resolveScope(child), null);

  const scope = { project: "existing", scope: "nested" };
  writeFileSync(previous, JSON.stringify(scope));
  assert.deepEqual(resolveScope(child), {
    ...scope,
    root: realpathSync(nested),
  });
  assert.throws(
    () => rememberScopeSkip(realpathSync(nested)),
    /already exists/,
  );
  registerScope(state, scope, nested);
  const marker = join(nested, ".pi-session-search.json");
  assert.throws(() => readFileSync(marker), { code: "ENOENT" });

  writeFileSync(marker, JSON.stringify({ disabled: true }));
  assert.equal(resolveScope(child), null);
});

test("state directory prefers the new name but does not orphan old data", (t) => {
  const { root, state } = fixture(t);
  const env = { XDG_STATE_HOME: root };
  const current = join(root, "pi-session-search");
  const previous = join(root, "session-search");
  assert.equal(stateDirectory(env), current);
  mkdirSync(previous);
  assert.equal(stateDirectory(env), previous);
  mkdirSync(current);
  assert.equal(stateDirectory(env), current);
  const legacyOverride = { ...env, SESSION_SEARCH_STATE_DIR: previous };
  assert.equal(stateDirectory(legacyOverride), previous);
  assert.equal(
    stateDirectory({ ...legacyOverride, PI_SESSION_SEARCH_STATE_DIR: state }),
    state,
  );
});

test("CLI searches an existing index from a copied marker without registering the new path", (t) => {
  const { a, b, state } = fixture(t);
  const selection = { project: "trusted", scope: "app" };
  const marker = JSON.stringify(selection);
  writeFileSync(join(a, SCOPE_MARKER), marker);
  const db = openDatabase(join(state, "scopes.sqlite"), true);
  assert.ok(db);
  try {
    db.exec(
      "CREATE TABLE roots(root TEXT PRIMARY KEY, project TEXT NOT NULL, scope TEXT NOT NULL, local_identity TEXT NOT NULL, UNIQUE(project, scope));",
    );
    db.prepare("INSERT INTO roots VALUES (?,?,?,?)").run(
      realpathSync(a),
      selection.project,
      selection.scope,
      "old-device-identity",
    );
  } finally {
    db.close();
  }
  assert.deepEqual(resolveScope(a), {
    ...selection,
    root: realpathSync(a),
  });
  ingestSession(state, snapshot(a, "이동해도 보이는 기록"));
  const query = { mode: "search", text: "이동해도" };
  const before = querySessions(state, a, query);
  assert.ok("hits" in before && before.hits?.length === 1);
  writeFileSync(join(b, SCOPE_MARKER), marker);
  const search = spawnSync(
    process.execPath,
    [new URL("../dist/cli.js", import.meta.url).pathname, "query"],
    {
      cwd: b,
      encoding: "utf8",
      env: { ...process.env, PI_SESSION_SEARCH_STATE_DIR: state },
      input: JSON.stringify(query),
    },
  );
  assert.equal(search.status, 0, search.stderr);
  assert.deepEqual(JSON.parse(search.stdout), before);
  assert.deepEqual(querySessions(state, b, query), before);
  assert.deepEqual(querySessions(state, a, query), before);
  const ref = before.hits[0]?.ref;
  assert.ok(ref);
  assert.equal(querySessions(state, b, { mode: "around", ref }).status, "ok");

  renameSync(a, `${a}-previous`);
  const imported = ingestSession(
    state,
    snapshot(a, "옛 경로의 기록"),
    selection,
  );
  assert.equal(imported.status, "indexed");
  const after = querySessions(state, b, { mode: "search", text: "옛 경로" });
  assert.ok("hits" in after && after.hits?.length === 1);
});

test("project-only registration allocates distinct scopes without reusing an offline index", (t) => {
  const { a, b, state } = fixture(t);
  const first = join(a, "checkout");
  const second = join(b, "checkout");
  mkdirSync(first);
  mkdirSync(second);
  assert.ok(
    scopeIndexDirectory(state, { project: "shared", scope: "checkout" }, true),
  );
  const binding = registerProject(state, "shared", first);
  assert.equal(binding.scope, "checkout-2");
  assert.deepEqual(registerProject(state, "shared", first), binding);
  assert.equal(registerProject(state, "shared", second).scope, "checkout-3");
});

test("disabled markers block inherited and existing scope bindings without overwriting a marker", (t) => {
  const { a, state } = fixture(t);
  const binding = registerScope(state, { project: "trusted", scope: "a" }, a);
  const original = readFileSync(join(a, SCOPE_MARKER), "utf8");
  assert.throws(() => rememberScopeSkip(binding.root), /not overwritten/);
  assert.equal(readFileSync(join(a, SCOPE_MARKER), "utf8"), original);

  const child = join(binding.root, "child");
  mkdirSync(child);
  assert.deepEqual(resolveScope(child), binding);
  rememberScopeSkip(child);
  rememberScopeSkip(child);
  assert.equal(resolveScope(child), null);
  assert.deepEqual(ingestSession(state, snapshot(child, "not indexed")), {
    status: "unregistered",
  });
  assert.throws(
    () => registerScope(state, { project: "trusted", scope: "child" }, child),
    /disabled here/,
  );
  assert.deepEqual(
    JSON.parse(readFileSync(join(child, SCOPE_MARKER), "utf8")),
    { disabled: true },
  );

  copyFileSync(join(child, SCOPE_MARKER), join(a, SCOPE_MARKER));
  assert.equal(resolveScope(a), null);
  assert.deepEqual(querySessions(state, a, { mode: "search", text: "test" }), {
    status: "unregistered",
  });
  assert.deepEqual(JSON.parse(readFileSync(join(a, SCOPE_MARKER), "utf8")), {
    disabled: true,
  });
});

test("indexes the end of a message longer than 512 KiB", (t) => {
  const { a, state } = fixture(t);
  registerScope(state, { project: "one", scope: "a" }, a);
  const tail = "text past the old limit";
  ingestSession(state, snapshot(a, `${".".repeat(512 * 1024)}\n${tail}`));
  const result = querySessions(state, a, { mode: "search", text: tail });
  assert.equal(result.status === "ok" && result.hits?.[0]?.ref.messageId, "u1");
});

test("Pi projection stores public text only and preserves correct ancestry", async (t) => {
  const { root, a, state } = fixture(t);
  const [header, entries] = piLog(a);
  const file = join(root, "session.jsonl");
  writeFileSync(
    file,
    `${[header, ...entries].map((v) => JSON.stringify(v)).join("\n")}\n`,
  );
  const projected = await readTranscriptSnapshot(file);
  assert.deepEqual(
    projected.messages.map(({ id, parentId }) => [id, parentId]),
    [
      ["u1", null],
      ["a1", "u1"],
      ["u2", "a1"],
      ["fork", "u1"],
    ],
  );
  assert.doesNotMatch(JSON.stringify(projected), /HIDDEN_/);
  const { project, scope } = registerScope(
    state,
    { project: "one", scope: "a" },
    a,
  );
  assert.equal(ingestSession(state, projected).status, "indexed");
  assert.equal(ingestSession(state, projected).status, "unchanged");
  const around = (messageId: string) =>
    querySessions(state, a, {
      mode: "around",
      ref: {
        project,
        scope,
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
    join(state, "projects", project, "scopes", scope, "sessions.sqlite"),
    { readOnly: true },
  );
  try {
    assert.doesNotMatch(
      JSON.stringify(db.prepare("SELECT body FROM messages").all()),
      /HIDDEN_/,
    );
  } finally {
    db.close();
  }
});

test("Hangul BM25, exact identifier priority, redaction, snapshot refresh and cross-project ID collision", (t) => {
  const { a, b, state } = fixture(t);
  registerScope(state, { project: "one", scope: "a" }, a);
  registerScope(state, { project: "two", scope: "b" }, b);
  const first = snapshot(
    a,
    '세션을 검색합니다. 맥락 rev.2 npm으로 password="synthetic_secret_for_test"',
  );
  ingestSession(state, first);
  ingestSession(
    state,
    snapshot(a, "구버전 rev.1의 세션은 데이터베이스에 있습니다.", "older-run"),
  );
  ingestSession(state, snapshot(b, "세션을 별도 프로젝트에 저장했습니다."));
  const find = (text: string) => {
    const r = querySessions(state, a, { mode: "search", text });
    assert.ok("hits" in r && r.hits);
    return r.hits;
  };
  assert.equal(find("세션").length, 2);
  assert.equal(find("검색").length, 1);
  assert.equal(find("npm").length, 1);
  const match = find("rev.2").at(0);
  assert.ok(match);
  assert.deepEqual(match.ref, {
    project: "one",
    scope: "a",
    sessionId: first.sessionId,
    messageId: "u1",
  });
  assert.throws(
    () =>
      querySessions(state, a, {
        mode: "around",
        ref: { ...match.ref, harness: "pi" },
      }),
    /invalid reference/,
  );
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
        project: "one",
      }),
    /project override/,
  );
  ingestSession(state, snapshot(a, "수정된 발언"));
  assert.equal(find("검색").length, 0);
  assert.equal(find("수정").length, 1);
  ingestSession(state, { ...first, messages: [] });
  assert.equal(find("수정").length, 0);
  const [legacy] = find("rev.1");
  assert.ok(legacy);
  assert.equal(legacy.ref.sessionId, "older-run");
  assert.equal(
    querySessions(state, a, { mode: "around", ref: legacy.ref }).status,
    "ok",
  );
});

test("identical session IDs are isolated per scope, with project-wide and explicit cross-project search", (t) => {
  const { a, b, root, state } = fixture(t);
  const c = join(root, "c");
  mkdirSync(c);
  registerScope(state, { project: "shared", scope: "a" }, a);
  registerScope(state, { project: "shared", scope: "b" }, b);
  registerScope(state, { project: "other", scope: "a" }, c);
  for (const [cwd, text] of [
    [a, "검색 첫 폴더"],
    [b, "검색 두 번째 폴더"],
    [c, "검색 외부 프로젝트"],
  ] as const)
    ingestSession(state, snapshot(cwd, text));
  const q = { mode: "search", text: "검색" };
  const result = querySessions(state, a, q);
  assert.ok("hits" in result && result.hits);
  assert.deepEqual(
    result.hits.map(({ ref }) => `${ref.project}/${ref.scope}`),
    ["shared/a", "shared/b"],
  );
  const expanded = querySessions(state, a, q, ["other"]);
  assert.ok("hits" in expanded && expanded.hits);
  const others = expanded.hits.filter(({ ref }) => ref.project === "other");
  assert.equal(others.length, 1);
  assert.ok(others[0]);
  const ref = { mode: "around", ref: others[0].ref };
  assert.equal(querySessions(state, a, ref).status, "not-found");
  assert.equal(querySessions(state, a, ref, ["other"]).status, "ok");
  ingestSession(state, { ...snapshot(b, ""), messages: [] });
  const after = querySessions(state, a, q);
  assert.ok("hits" in after && after.hits);
  assert.deepEqual(
    after.hits.map(({ ref }) => ref.scope),
    ["a"],
  );
});

test("a portable marker and scope DB work on a new checkout without a local catalog", (t) => {
  const { root, a, b, state } = fixture(t);
  const selection = { project: "portable", scope: "src" };
  registerScope(state, selection, a);
  ingestSession(state, snapshot(a, "이동한 데이터"));
  const target = join(root, "new-machine-state");
  const from = scopeIndexDirectory(state, selection, false);
  const to = scopeIndexDirectory(target, selection, true);
  assert.ok(from && to);
  copyFileSync(join(from, "sessions.sqlite"), join(to, "sessions.sqlite"));
  writeFileSync(
    join(b, SCOPE_MARKER),
    JSON.stringify({ ...selection, metadata: "allowed" }),
  );
  const q = { mode: "search", text: "데이터" };
  const result = querySessions(target, b, q);
  assert.ok("hits" in result && result.hits);
  assert.equal(result.hits[0]?.ref.scope, "src");
});

test("import-registered migrates verified roots but leaves the old index intact", (t) => {
  const { a, b, state } = fixture(t);
  const old = openDatabase(join(state, "projects.sqlite"), true);
  assert.ok(old);
  const id = "project_previous";
  try {
    old.exec(
      "CREATE TABLE projects(project_id TEXT, name TEXT); CREATE TABLE roots(root TEXT, project_id TEXT, local_identity TEXT);",
    );
    old.prepare("INSERT INTO projects VALUES (?,?)").run(id, "Old Project");
    const row = old.prepare("INSERT INTO roots VALUES (?,?,?)");
    row.run(realpathSync(a), id, directoryIdentity(realpathSync(a)));
    row.run(realpathSync(b), id, "different-checkout");
  } finally {
    old.close();
  }
  const path = join(state, "projects", id, "sessions.sqlite");
  openDatabase(path, true)?.close();
  const preview = importRegistered(state, false);
  assert.deepEqual(preview.bindings, [
    { project: "old-project", scope: "a", root: realpathSync(a) },
  ]);
  assert.deepEqual(preview.legacyIndexes, [path]);
  assert.equal(preview.skipped.length, 1);
  assert.equal(resolveScope(a), null);
  importRegistered(state, true);
  assert.equal(resolveScope(a)?.project, "old-project");
  assert.equal(resolveScope(b), null);
  assert.ok(readFileSync(path));
});

test("legacy apply removes only verified markers after writing readable keys", (t) => {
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
  assert.deepEqual(result.bindings, [
    { project: "keep", scope: "a", root: realpathSync(a) },
  ]);
  assert.equal(result.skipped.length, 2);
  assert.deepEqual(result.removed, []);
  assert.equal(readFileSync(good, "utf8"), marker);
  assert.equal(resolveScope(a), null);
  const migrated = join(a, ".pi-session-search.json");
  assert.throws(() => readFileSync(migrated), { code: "ENOENT" });
  const canonicalSource = realpathSync(good);
  assert.deepEqual(importLegacy(state, path, true).removed, [canonicalSource]);
  assert.deepEqual(JSON.parse(readFileSync(migrated, "utf8")), {
    project: "keep",
    scope: "a",
  });
  assert.throws(() => readFileSync(join(b, SCOPE_MARKER)), { code: "ENOENT" });
  assert.deepEqual(resolveScope(a), {
    project: "keep",
    scope: "a",
    root: realpathSync(a),
  });
  assert.equal(resolveScope(b), null);
  assert.equal(readFileSync(path, "utf8"), original);
  assert.throws(() => readFileSync(good), { code: "ENOENT" });
  assert.equal(readFileSync(stale, "utf8"), marker);
  assert.equal(readFileSync(unrelated, "utf8"), unrelatedData);
  assert.deepEqual(importLegacy(state, path, true).removed, []);
  assert.equal(resolveScope(a)?.project, "keep");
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
  const conflict = JSON.stringify({ project: "legacy", scope: "other" });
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

test("CLI searches Pi logs and generic snapshots across roots of one project", (t) => {
  const { root, a, b, state } = fixture(t);
  const run = (args: string[], input?: unknown) => {
    const result = spawnSync(
      process.execPath,
      [new URL("../dist/cli.js", import.meta.url).pathname, ...args],
      {
        cwd: a,
        env: { ...process.env, PI_SESSION_SEARCH_STATE_DIR: state },
        input: input === undefined ? undefined : JSON.stringify(input),
        encoding: "utf8",
      },
    );
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  assert.equal(run(["project", "add", "test-project"]).scope, "a");
  assert.equal(run(["project", "add", "test-project", "--path", b]).scope, "b");
  const [header, entries] = piLog("/old-machine/deleted-checkout");
  const file = join(root, "history.jsonl");
  writeFileSync(
    file,
    [header, ...entries].map((e) => JSON.stringify(e)).join("\n"),
  );
  run(["ingest", "--pi", file, "--scope", "test-project/a"]);
  run(
    ["ingest"],
    snapshot(b, "설치 기록은 다른 폴더에도 있습니다.", "standalone"),
  );
  const other = join(root, "elsewhere");
  mkdirSync(other);
  run(["project", "add", "other-project", "src", other]);
  run(["ingest"], snapshot(other, "설치 다른 프로젝트", "external"));
  const q = { mode: "search", text: "설치" };
  const sessions = (result: { hits: { ref: { sessionId: string } }[] }) =>
    new Set(result.hits.map(({ ref }) => ref.sessionId));
  assert.deepEqual(
    sessions(run(["query"], q)),
    new Set(["example-run", "standalone"]),
  );
  assert.deepEqual(
    sessions(run(["query", "--project", "other-project"], q)),
    new Set(["example-run", "standalone", "external"]),
  );
});
