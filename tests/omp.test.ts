import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import omp from "../omp.ts";
import { SCOPE_MARKER, registerScope } from "../src/projects.ts";
import { ingestSession, querySessions } from "./session-fixtures.ts";
import {
  readTranscriptHeader,
  readTranscriptSnapshot,
} from "../src/transcript-log.ts";

const at = "2026-12-10T12:00:00.000Z";
const secret = "EXCLUDE_OMP_PRIVATE";

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "session-search-omp-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const [cwd, logs, state] = ["checkout", "sessions", "state"].map((p) =>
    join(dir, p),
  ) as [string, string, string];
  mkdirSync(cwd);
  mkdirSync(logs);
  return { cwd, logs, state, dir };
}

function journal(file: string, cwd: string, title = true) {
  const header = {
    type: "session",
    version: 3,
    id: "shared-id",
    cwd,
    timestamp: at,
    providerPromptCacheKey: secret,
  };
  const entry = (id: string, parentId: string | null, message: object) => ({
    type: "message",
    id,
    parentId,
    timestamp: at,
    message,
  });
  const records = [
    ...(title ? [{ type: "title", v: 1, title: secret, pad: "    " }] : []),
    header,
    entry("u", null, {
      role: "user",
      attribution: "user",
      content: [
        { type: "text", text: "이전 설계" },
        { type: "image", data: secret },
      ],
    }),
    entry("feedback", "u", {
      role: "user",
      attribution: "tool",
      content: secret,
    }),
    entry("private", "feedback", { role: "developer", content: secret }),
    entry("tool", "private", {
      role: "toolResult",
      content: [{ type: "text", text: secret }],
    }),
    entry("a", "tool", {
      role: "assistant",
      content: [
        { type: "thinking", thinking: secret },
        { type: "toolCall", arguments: { data: secret } },
        { type: "text", text: "이전 설계를 다시 사용합니다." },
      ],
    }),
  ];
  const text = `${records.map((row) => JSON.stringify(row)).join("\n")}\n`;
  writeFileSync(file, text);
  return text;
}

test("OMP title slot and hidden records do not enter the searchable projection", async (t) => {
  const { cwd, logs } = fixture(t);
  const normal = join(logs, "session.jsonl");
  const legacy = join(logs, "older.jsonl");
  journal(normal, cwd);
  journal(legacy, cwd, false);
  assert.deepEqual(await readTranscriptHeader("omp", normal), {
    sessionId: "shared-id",
    cwd,
  });
  assert.equal(await readTranscriptHeader("codex", normal), null);
  const result = await readTranscriptSnapshot("omp", normal);
  assert.deepEqual(result, await readTranscriptSnapshot("omp", legacy));
  assert.equal(result.harness, "omp");
  assert.deepEqual(
    result.messages.map(({ id, parentId }) => [id, parentId]),
    [
      ["u", null],
      ["a", "u"],
    ],
  );
  assert.doesNotMatch(JSON.stringify(result), new RegExp(secret));
});

test("OMP CLI indexes primary logs only and shares the scope index with Codex", (t) => {
  const { cwd, logs, state } = fixture(t);
  registerScope(state, { project: "shared", scope: "src" }, cwd);
  const scoped = join(logs, "encoded-workdir");
  const artifacts = join(scoped, "session");
  mkdirSync(artifacts, { recursive: true });
  const original = join(scoped, "primary.jsonl");
  const bytes = journal(original, cwd);
  journal(join(artifacts, "private-child.jsonl"), cwd);
  writeFileSync(
    join(artifacts, "tool-journal.jsonl"),
    `${JSON.stringify({ type: "change", path: secret })}\n`,
  );
  const cli = (...args: string[]) => {
    const out = spawnSync(
      process.execPath,
      [new URL("../dist/cli.js", import.meta.url).pathname, ...args],
      {
        cwd,
        encoding: "utf8",
        env: { ...process.env, SESSION_SEARCH_STATE_DIR: state },
      },
    );
    assert.equal(out.status, 0, out.stderr);
    return JSON.parse(out.stdout);
  };
  assert.equal(cli("ingest", "--omp-dir", logs).sessions, 1);
  assert.equal(cli("ingest", "--omp-dir", logs, "--apply").indexed, 1);
  assert.equal(cli("ingest", "--omp", original).status, "unchanged");
  assert.equal(readFileSync(original, "utf8"), bytes);
  ingestSession(state, {
    version: 1,
    harness: "codex",
    sessionId: "shared-id",
    cwd,
    messages: [
      {
        id: "u",
        parentId: null,
        role: "user",
        at,
        text: "이전 설계에 대한 Codex 대화",
      },
    ],
  });
  const q = querySessions(state, cwd, { mode: "search", text: "이전 설계" });
  assert.ok("hits" in q && q.hits);
  assert.deepEqual(
    new Set(q.hits.map(({ ref }) => ref.harness)),
    new Set(["codex", "omp"]),
  );
  const ompHit = q.hits.find(
    ({ ref }) => ref.harness === "omp" && ref.messageId === "a",
  );
  assert.ok(ompHit);
  const around = querySessions(state, cwd, { mode: "around", ref: ompHit.ref });
  assert.ok("messages" in around);
  assert.deepEqual(
    around.messages.map(({ ref }) => ref.harness),
    ["omp", "omp"],
  );
});

test("OMP hook remembers startup skips and only indexes settled persistent main turns", async (t) => {
  const { cwd, logs, state, dir } = fixture(t);
  const originalState = process.env.SESSION_SEARCH_STATE_DIR;
  process.env.SESSION_SEARCH_STATE_DIR = state;
  t.after(() => {
    if (originalState === undefined)
      delete process.env.SESSION_SEARCH_STATE_DIR;
    else process.env.SESSION_SEARCH_STATE_DIR = originalState;
  });
  registerScope(state, { project: "shared", scope: "src" }, cwd);
  const file = join(logs, "main.jsonl");
  const [, header, ...entries] = journal(file, cwd)
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line));
  const handlers = new Map<string, (...args: never[]) => unknown>();
  type OmpApi = Parameters<typeof omp>[0];
  const definitions = new Map<string, Parameters<OmpApi["registerTool"]>[0]>();
  const schema = () => ({});
  const api: OmpApi = {
    typebox: {
      Type: {
        String: schema,
        Integer: schema,
        Object: schema,
        Union: schema,
        Literal: schema,
        Optional: schema,
      },
    },
    on: (name: string, handler: (...args: never[]) => unknown) =>
      handlers.set(name, handler),
    registerCommand() {},
    registerTool(tool) {
      definitions.set(tool.name, tool);
    },
  };
  omp(api);
  const end = handlers.get("agent_end") as
    | ((event: unknown, ctx: unknown) => void)
    | undefined;
  assert.ok(end);
  const ctx = (kind: "main" | "sub", session?: string) => ({
    mode: "rpc",
    hasUI: false,
    agent: { kind },
    ui: {
      confirm: () => assert.fail("unexpected confirmation"),
      input: () => assert.fail("unexpected input"),
      select: () => assert.fail("unexpected selection"),
      notify: assert.fail,
    },
    sessionManager: {
      getCwd: () => cwd,
      getSessionFile: () => session,
      getHeader: () => header,
      getEntries: () => entries,
    },
  });
  const start = handlers.get("session_start") as
    | ((event: unknown, ctx: unknown) => Promise<void>)
    | undefined;
  assert.ok(start);
  const detached = join(dir, "detached");
  mkdirSync(detached);
  let prompts = 0;
  const detachedContext = {
    ...ctx("main", file),
    mode: "tui",
    hasUI: true,
    ui: {
      async select(_title: string, options: string[]) {
        prompts++;
        return options.find((option) => option.startsWith("건너뛰기"));
      },
      notify: assert.fail,
    },
    sessionManager: {
      ...ctx("main", file).sessionManager,
      getCwd: () => detached,
    },
  };
  await start({}, detachedContext);
  await start({}, detachedContext);
  assert.equal(prompts, 1);
  assert.deepEqual(
    JSON.parse(readFileSync(join(detached, SCOPE_MARKER), "utf8")),
    { disabled: true },
  );
  end({}, detachedContext);
  assert.deepEqual(
    querySessions(state, detached, { mode: "search", text: "설계" }),
    { status: "unregistered" },
  );

  end({}, ctx("sub", file));
  end({ willContinue: true }, ctx("main", file));
  end({}, ctx("main"));
  const q = { mode: "search", text: "설계" };
  assert.deepEqual(querySessions(state, cwd, q), {
    status: "ok",
    project: "shared",
    hits: [],
  });
  end({}, ctx("main", file));
  const result = querySessions(state, cwd, q);
  assert.ok("hits" in result && result.hits);
  const [hit] = result.hits;
  assert.ok(hit);
  const { ref } = hit;
  assert.equal(ref.harness, "omp");
  const tool = definitions.get("session_query");
  assert.ok(tool);
  assert.equal(tool.approval, "read");
  assert.equal(tool.loadMode, "essential");
  assert.match(tool.description, /Proactively use session_query/);

  const args = { text: q.text, limit: 1, ref, before: 1, after: 1 };
  const execute = async (query: unknown) => {
    const {
      content: [message],
    } = await tool.execute("call", query, undefined, undefined, ctx("main"));
    assert.ok(message);
    return JSON.parse(message.text);
  };
  assert.deepEqual(
    await execute({ ...args, mode: "search" }),
    querySessions(state, cwd, { ...q, limit: 1 }),
  );
  assert.deepEqual(
    await execute({ ...args, mode: "around" }),
    querySessions(state, cwd, { mode: "around", ref, before: 1, after: 1 }),
  );
  await assert.rejects(
    execute({ ...args, mode: "search", project: "other" }),
    /without a project override/,
  );
});
