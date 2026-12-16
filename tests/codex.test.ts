import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { registerScope } from "../src/projects.ts";
import { ingestSession, querySessions } from "../src/sessions.ts";
import { readTranscriptSnapshot } from "../src/transcript-log.ts";

const at = "2026-12-15T12:00:00.000Z";
const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const event = (type: string, data = {}) => ({
  timestamp: at,
  type: "event_msg",
  payload: { type, ...data },
});
function metadata(cwd: string, data = {}) {
  return {
    type: "session_meta",
    timestamp: at,
    payload: { id: "codex-1", cwd, source: "exec", ...data },
  };
}
function write(file: string, rows: unknown[]) {
  writeFileSync(file, `${rows.map((x) => JSON.stringify(x)).join("\n")}\n`);
}
function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "session-search-codex-"));
  const cwd = join(dir, "checkout");
  const logs = join(dir, "sessions");
  const state = join(dir, "state");
  mkdirSync(cwd);
  mkdirSync(logs);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { ...process.env, SESSION_SEARCH_STATE_DIR: state };
  const run = (args: string[], input?: unknown) =>
    spawnSync(process.execPath, [cli, ...args], {
      cwd,
      env,
      encoding: "utf8",
      input: input === undefined ? undefined : JSON.stringify(input),
    });
  registerScope(state, { project: "shared", scope: "checkout" }, cwd);
  return { cwd, dir, logs, state, env, run };
}

test("Codex paginated rollouts index public UI items, not model inputs or tools", async (t) => {
  const { cwd, logs } = fixture(t);
  const path = join(logs, "rollout.jsonl");
  function item(ordinal: number, type: string, content: unknown[]) {
    return {
      ...event("item_completed", {
        thread_id: "codex-1",
        item: { type, content },
      }),
      ordinal,
    };
  }
  write(path, [
    metadata(cwd, { history_mode: "paginated" }),
    { type: "turn_context", payload: { cwd } },
    {
      type: "response_item",
      payload: {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "exclude private environment" }],
      },
    },
    item(5, "UserMessage", [
      { type: "text", text: "question" },
      { type: "image", text: "exclude multimedia" },
    ]),
    item(6, "Reasoning", [{ type: "Text", text: "exclude reasoning" }]),
    item(7, "McpToolCall", [{ type: "Text", text: "exclude tool output" }]),
    item(8, "AgentMessage", [{ type: "Text", text: "answer" }]),
    event("agent_message", { message: "exclude legacy duplicate" }),
  ]);
  const snapshot = await readTranscriptSnapshot("codex", path);
  assert.equal(snapshot.harness, "codex");
  assert.deepEqual(snapshot.messages, [
    { id: "ordinal-5", parentId: null, role: "user", at, text: "question" },
    {
      id: "ordinal-8",
      parentId: "ordinal-5",
      role: "assistant",
      at,
      text: "answer",
    },
  ]);
});

test("Codex legacy rollbacks retain the surviving prefix and reject changed workspaces", async (t) => {
  const { cwd, dir, logs } = fixture(t);
  const path = join(logs, "rollout.jsonl");
  const rows = [
    metadata(cwd),
    event("task_started"),
    event("user_message", { message: "first" }),
    event("agent_message", { message: "first answer" }),
    event("task_started"),
    event("user_message", { message: "reverted" }),
    event("user_message", { message: "steer within the reverted turn" }),
    event("agent_message", { message: "reverted answer" }),
    event("thread_rolled_back", { num_turns: 1 }),
    event("task_started"),
    event("user_message", { message: "replacement" }),
  ];
  write(path, rows);
  const { messages } = await readTranscriptSnapshot("codex", path);
  assert.deepEqual(
    messages.map((m) => m.text),
    ["first", "first answer", "replacement"],
  );
  assert.equal(messages.at(-1)?.parentId, messages.at(-2)?.id);
  write(path, [...rows, { type: "turn_context", payload: { cwd: dir } }]);
  await assert.rejects(
    readTranscriptSnapshot("codex", path),
    /different working directory/,
  );
});

test("Codex Stop and directory imports share an index, excluding subagents and copied forks", (t) => {
  const { cwd, dir, logs, state, run } = fixture(t);
  const other = join(dir, "other");
  mkdirSync(other);
  registerScope(state, { project: "other", scope: "checkout" }, other);
  const nested = join(logs, "2026", "12", "15");
  mkdirSync(nested, { recursive: true });
  const path = join(nested, "rollout.jsonl");
  const message = event("user_message", { message: "checkout needle" });
  write(path, [metadata(cwd), message]);
  write(join(nested, "subagent.jsonl"), [
    metadata(dir, { source: { subagent: "review" } }),
    message,
  ]);
  write(join(nested, "fork.jsonl"), [
    metadata(dir, { forked_from_id: "other" }),
    message,
  ]);
  const payload = {
    hook_event_name: "Stop",
    session_id: "codex-1",
    transcript_path: path,
    cwd,
  };
  const search = () =>
    querySessions(state, cwd, { mode: "search", text: "needle" });
  for (const ignored of [
    { ...payload, cwd: dir },
    { ...payload, cwd: other },
    { ...payload, transcript_path: join(nested, "fork.jsonl") },
    { ...payload, transcript_path: null },
    { ...payload, hook_event_name: "SubagentStop" },
  ]) {
    const result = run(["codex-stop"], ignored);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "");
  }
  assert.equal(
    run(["codex-stop"], { ...payload, session_id: "unrelated" }).status,
    1,
  );
  const preview = run(["ingest", "--codex-dir", logs]);
  assert.equal(preview.status, 0, preview.stderr);
  assert.equal(JSON.parse(preview.stdout).sessions, 1);
  assert.equal(JSON.parse(preview.stdout).ignoredOtherJsonl, 2);
  const before = search();
  assert.ok("hits" in before);
  assert.deepEqual(before.hits, []);
  const stop = run(["codex-stop"], payload);
  assert.equal(stop.status, 0, stop.stderr);
  assert.equal(stop.stdout, "");
  const result = search();
  assert.ok("hits" in result);
  assert.equal(result.hits?.[0]?.ref.harness, "codex");
  assert.equal(
    JSON.parse(run(["ingest", "--codex", path]).stdout).status,
    "unchanged",
  );
  assert.equal(
    JSON.parse(run(["ingest", "--codex-dir", logs, "--apply"]).stdout)
      .unchanged,
    1,
  );
});

test("stdio session_query uses the launch project's OMP and Codex index", {
  timeout: 5000,
}, async (t) => {
  const { cwd, dir, state, env } = fixture(t);
  const other = join(dir, "other");
  mkdirSync(other);
  registerScope(state, { project: "other", scope: "checkout" }, other);
  for (const [harness, root] of [
    ["omp", cwd],
    ["codex", cwd],
    ["codex", other],
  ] as const) {
    ingestSession(state, {
      version: 1,
      harness,
      sessionId: "saved",
      cwd: root,
      messages: [
        {
          id: "first",
          parentId: null,
          role: "user",
          at,
          text: "searchable needle",
        },
      ],
    });
  }
  const server = spawn(process.execPath, [cli, "mcp"], { cwd, env });
  t.after(() => server.kill());
  const reader = createInterface({ input: server.stdout })[
    Symbol.asyncIterator
  ]();
  let id = 0;
  const send = (method: string, params?: object, id?: number) =>
    server.stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`,
    );
  const request = async (method: string, params?: object) => {
    const requestId = ++id;
    send(method, params, requestId);
    const row = await reader.next();
    assert.ok(!row.done);
    const reply = JSON.parse(row.value);
    assert.equal(reply.id, requestId);
    assert.equal(reply.error, undefined);
    return reply.result;
  };
  const init = await request("initialize", {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "test", version: "1" },
  });
  assert.equal(init.serverInfo.name, "session-search");
  send("notifications/initialized");
  const { tools } = await request("tools/list");
  assert.deepEqual(
    tools.map((tool: { name: string }) => tool.name),
    ["session_query"],
  );
  async function call(args: object) {
    const result = await request("tools/call", {
      name: "session_query",
      arguments: args,
    });
    assert.ok(!result.isError);
    return JSON.parse(result.content[0].text);
  }
  const { hits } = await call({ mode: "search", text: "needle" });
  assert.deepEqual(
    hits.map((hit: { ref: { harness: string } }) => hit.ref.harness).sort(),
    ["codex", "omp"],
  );
  assert.equal(
    (await call({ mode: "around", ref: { ...hits[0].ref, project: "other" } }))
      .status,
    "not-found",
  );
  assert.equal((await call({ mode: "around", ref: hits[0].ref })).status, "ok");
  const exited = once(server, "exit");
  server.stdin.end();
  assert.deepEqual(await exited, [0, null]);
});
