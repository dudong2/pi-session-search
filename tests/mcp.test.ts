import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { SCOPE_MARKER, registerScope } from "../src/projects.ts";
import { ingestSession } from "./session-fixtures.ts";
import {
  saveSession,
  saveSessionSync,
  saveToolOutput,
} from "../src/shared-index.ts";

const at = "2026-12-15T12:00:00.000Z";
const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

test("stdio MCP searches Pi, OMP, and previously indexed sessions in the launch project", {
  timeout: 5000,
}, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "session-search-stdio-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cwd = join(dir, "checkout");
  const other = join(dir, "other");
  const state = join(dir, "state");
  mkdirSync(cwd);
  mkdirSync(other);
  registerScope(state, { project: "shared", scope: "checkout" }, cwd);
  registerScope(state, { project: "other", scope: "checkout" }, other);
  for (const [harness, root] of [
    ["omp", cwd],
    ["pi", cwd],
    ["codex", cwd],
    ["pi", other],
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
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    SESSION_SEARCH_STATE_DIR: state,
  };
  delete env.SESSION_SEARCH_MCP_URL;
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
  const { properties, required } = tools[0].inputSchema;
  assert.match(tools[0].description, /previous command result.*use output/);
  assert.deepEqual(required, ["mode"]);
  assert.deepEqual(properties.mode.enum, ["search", "around", "output"]);
  assert.equal(properties.text.maxLength, 300);
  assert.equal(properties.limit.maximum, 20);
  assert.equal(properties.before.maximum, 6);
  assert.equal(properties.ref.properties.messageId.maxLength, 160);
  assert.match(properties.outputRef.description, /Use with output/);
  assert.match(properties.offset.description, /nextOffset/);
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
    (await call({ mode: "output", text: "needle" })).outputs,
    [],
  );
  assert.deepEqual(
    hits.map((hit: { ref: { harness: string } }) => hit.ref.harness).sort(),
    ["codex", "omp", "pi"],
  );
  assert.equal(
    (await call({ mode: "around", ref: { ...hits[0].ref, project: "other" } }))
      .status,
    "not-found",
  );
  const legacy = hits.find(
    ({ ref }: { ref: { harness: string } }) => ref.harness === "codex",
  );
  assert.equal((await call({ mode: "around", ref: legacy.ref })).status, "ok");
  const exited = once(server, "exit");
  server.stdin.end();
  assert.deepEqual(await exited, [0, null]);
});

test("shared MCP accepts Pi and OMP and reuses a marker from another path", {
  timeout: 15000,
}, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "session-search-shared-"));
  const cwd = join(dir, "original");
  const moved = join(dir, "moved");
  const clientState = join(dir, "client-state");
  const serverState = join(dir, "server-state");
  mkdirSync(cwd);
  mkdirSync(moved);
  const server = spawn(process.execPath, [cli, "mcp", "--http", "0"], {
    cwd: dir,
    env: { ...process.env, SESSION_SEARCH_STATE_DIR: serverState },
  });
  t.after(async () => {
    if (server.exitCode === null && server.signalCode === null) {
      const exited = once(server, "exit");
      server.kill();
      await exited;
    }
    rmSync(dir, { recursive: true, force: true });
  });
  const ready = createInterface({ input: server.stderr })[
    Symbol.asyncIterator
  ]();
  let url: string | undefined;
  while (!url) {
    const line = await ready.next();
    assert.ok(!line.done, "shared MCP exited before listening");
    url = line.value.match(/http:\/\/127\.0\.0\.1:\d+\/mcp/)?.[0];
  }
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    SESSION_SEARCH_STATE_DIR: clientState,
  };
  delete env.SESSION_SEARCH_MCP_URL;
  mkdirSync(clientState, { mode: 0o700 });
  writeFileSync(join(clientState, "mcp.json"), JSON.stringify({ url }), {
    mode: 0o600,
  });
  const run = async (args: string[], input?: unknown, root = cwd) => {
    const child = spawn(process.execPath, [cli, ...args], { cwd: root, env });
    const exited = once(child, "close");
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk) => {
      stderr += chunk;
    });
    child.stdin.end(input === undefined ? "" : JSON.stringify(input));
    assert.deepEqual(await exited, [0, null], stderr);
    return stdout ? JSON.parse(stdout) : undefined;
  };
  assert.equal(
    (await run(["query"], { mode: "search", text: "needle" })).status,
    "unregistered",
  );
  const selection = await run(["project", "add", "shared"]);
  assert.deepEqual(JSON.parse(readFileSync(join(cwd, SCOPE_MARKER), "utf8")), {
    project: "shared",
    scope: "original",
  });
  copyFileSync(join(cwd, SCOPE_MARKER), join(moved, SCOPE_MARKER));

  const projected = {
    version: 1 as const,
    sessionId: "adapter-session",
    cwd,
    messages: [
      {
        id: "turn",
        parentId: null,
        role: "user" as const,
        at,
        text: "shared needle",
      },
    ],
  };
  const previousUrl = process.env.SESSION_SEARCH_MCP_URL;
  delete process.env.SESSION_SEARCH_MCP_URL;
  let outputRef: Awaited<ReturnType<typeof saveToolOutput>>;
  try {
    await saveSession(clientState, selection, { ...projected, harness: "pi" });
    saveSessionSync(clientState, selection, { ...projected, harness: "omp" });
    outputRef = await saveToolOutput(clientState, selection, {
      sessionId: "adapter-session",
      tool: "bash",
      text: "shared tool output\npassword=not-for-the-index",
      harness: "omp",
      isError: true,
    });
  } finally {
    if (previousUrl === undefined) delete process.env.SESSION_SEARCH_MCP_URL;
    else process.env.SESSION_SEARCH_MCP_URL = previousUrl;
  }
  const found = await run(["query"], { mode: "search", text: "needle" }, moved);
  const output = await run(["query"], { mode: "output", outputRef }, moved);
  assert.equal(output.output.text, "shared tool output\npassword=[REDACTED]");
  assert.equal(output.output.harness, "omp");
  assert.equal(output.output.isError, true);
  const searchOutput = await run(
    ["query"],
    { mode: "output", text: "tool output" },
    moved,
  );
  assert.deepEqual(
    searchOutput.outputs.map((hit: { outputRef: unknown }) => hit.outputRef),
    [outputRef],
  );
  const byTool = await run(["query"], { mode: "output", text: "bash" }, moved);
  assert.deepEqual(
    byTool.outputs.map((hit: { outputRef: unknown }) => hit.outputRef),
    [outputRef],
  );
  const conversation = await run(
    ["query"],
    { mode: "search", text: "bash" },
    moved,
  );
  assert.deepEqual(conversation.hits, []);
  const rejected = await run(
    ["query"],
    {
      mode: "output",
      outputRef: { ...outputRef, project: "other" },
    },
    moved,
  );
  assert.equal(rejected.status, "not-found");
  assert.deepEqual(
    found.hits
      .map(({ ref }: { ref: { harness: string } }) => ref.harness)
      .sort(),
    ["omp", "pi"],
  );
  assert.deepEqual(await run(["project", "list"]), [
    { project: "shared", scopes: [{ scope: "original" }] },
  ]);
  assert.equal(existsSync(join(clientState, "projects")), false);
  assert.equal(existsSync(join(clientState, "scopes.sqlite")), false);
  assert.equal(
    (await fetch(url, { headers: { origin: "https://example.test" } })).status,
    403,
  );
});
