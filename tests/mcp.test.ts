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
import { MCP } from "../src/constants.ts";
import { SCOPE_MARKER, registerScope } from "../src/projects.ts";
import { saveSession, saveToolOutput, storedToolTimeline } from "../src/shared-index.ts";
import type { OutputRef } from "../src/tool-outputs.ts";
import { ingestSession } from "./session-fixtures.ts";

const at = "2026-12-15T12:00:00.000Z";
const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

test("stdio MCP searches indexed history in the launch project", {
  timeout: 5000,
}, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-session-search-stdio-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cwd = join(dir, "checkout");
  const other = join(dir, "other");
  const state = join(dir, "state");
  mkdirSync(cwd);
  mkdirSync(other);
  registerScope(state, { project: "shared", scope: "checkout" }, cwd);
  registerScope(state, { project: "other", scope: "checkout" }, other);
  for (const root of [cwd, other]) {
    ingestSession(state, {
      version: 2,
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
    PI_SESSION_SEARCH_STATE_DIR: state,
  };
  delete env.PI_SESSION_SEARCH_MCP_URL;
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
  assert.equal(init.serverInfo.name, "pi-session-search");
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
  assert.equal(properties.includeTools.type, "boolean");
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
    hits.map(({ ref }: { ref: unknown }) => ref),
    [
      {
        project: "shared",
        scope: "checkout",
        sessionId: "saved",
        messageId: "first",
      },
    ],
  );
  const { ref } = hits[0];
  assert.equal(
    (await call({ mode: "around", ref: { ...ref, project: "other" } })).status,
    "not-found",
  );
  assert.equal((await call({ mode: "around", ref })).status, "ok");
  const exited = once(server, "exit");
  server.stdin.end();
  assert.deepEqual(await exited, [0, null]);
});

test("shared MCP stores Pi sessions and tool output and reuses a marker from another path", {
  timeout: 15000,
}, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-session-search-shared-"));
  const cwd = join(dir, "original");
  const moved = join(dir, "moved");
  const clientState = join(dir, "client-state");
  const serverState = join(dir, "server-state");
  mkdirSync(cwd);
  mkdirSync(moved);
  const server = spawn(process.execPath, [cli, "mcp", "--http", "0"], {
    cwd: dir,
    env: { ...process.env, PI_SESSION_SEARCH_STATE_DIR: serverState },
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
    PI_SESSION_SEARCH_STATE_DIR: clientState,
  };
  delete env.PI_SESSION_SEARCH_MCP_URL;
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

  const snapshot = {
    version: 2 as const,
    sessionId: "adapter-session",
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
  const input = {
    sessionId: snapshot.sessionId,
    tool: "bash",
    text: "shared tool output\npassword=not-for-the-index",
    isError: true,
    call: { entryId: "exec", toolCallId: "call_example|fc_example" },
  };
  const assertRejected = async (name: string, args: object, error: RegExp) => {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": MCP.protocolVersion,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    });
    const reply = await response.json();
    const message =
      reply.error?.message ??
      (reply.result?.isError && reply.result.content[0]?.text);
    assert.match(message, error);
  };
  await assertRejected(
    MCP.tools.ingest,
    {
      selection,
      snapshot: {
        ...snapshot,
        version: 1,
        sessionId: "old-writer",
        harness: "pi",
      },
    },
    /version/,
  );
  await assertRejected(
    MCP.tools.ingest,
    { selection, snapshot: { ...snapshot, harness: "pi" } },
    /harness/,
  );
  await assertRejected(
    MCP.tools.saveOutput,
    { selection, output: { ...input, harness: "pi" } },
    /harness/,
  );

  const previousUrl = process.env.PI_SESSION_SEARCH_MCP_URL;
  delete process.env.PI_SESSION_SEARCH_MCP_URL;
  let outputRef: OutputRef;
  try {
    await saveSession(clientState, selection, { ...snapshot, cwd });
    assert.equal(await storedToolTimeline(clientState, selection, snapshot.sessionId), false);
    outputRef = await saveToolOutput(clientState, selection, input);
    await saveSession(clientState, selection, {
      ...snapshot,
      cwd,
      version: 3,
      toolTimeline: {
        truncated: false,
        entries: [
          { entryId: "turn", parentId: null, at, events: [] },
          { entryId: "exec", parentId: "turn", at, events: [{ kind: "call", tool: input.tool, toolCallId: input.call.toolCallId, blockIndex: 0, textOffset: 0 }] },
          { entryId: "out", parentId: "exec", at, events: [{ kind: "result", tool: input.tool, toolCallId: input.call.toolCallId, isError: true, output: { storage: "reference", outputRef } }] },
        ],
      },
    });
    assert.equal(await storedToolTimeline(clientState, selection, snapshot.sessionId), true);
    assert.equal((await saveSession(clientState, selection, { ...snapshot, cwd })).status, "unchanged");
  } finally {
    if (previousUrl === undefined) delete process.env.PI_SESSION_SEARCH_MCP_URL;
    else process.env.PI_SESSION_SEARCH_MCP_URL = previousUrl;
  }
  const found = await run(["query"], { mode: "search", text: "needle" }, moved);
  const ref = {
    project: "shared",
    scope: "original",
    sessionId: "adapter-session",
    messageId: "turn",
  };
  assert.deepEqual(found.hits.map((hit: { ref: unknown }) => hit.ref), [ref]);
  const plain = await run(["query"], { mode: "around", ref }, moved);
  assert.equal(plain.status, "ok");
  assert.equal(Object.hasOwn(plain, "timeline"), false);
  const enriched = await run(["query"], { mode: "around", ref, includeTools: true }, moved);
  assert.deepEqual(enriched.messages, plain.messages);
  const [call, toolResult] = enriched.timeline.entries.flatMap((e: { events: unknown[] }) => e.events);
  assert.equal(call.outcome, "error");
  assert.deepEqual(toolResult.output, { storage: "reference", outputRef, text: "shared tool output\npassword=[REDACTED]" });
  await assertRejected(
    MCP.tools.query,
    {
      project: selection.project,
      mode: "around",
      ref: { ...ref, harness: "pi" },
    },
    /harness/,
  );
  assert.deepEqual(outputRef, {
    project: "shared",
    scope: "original",
    id: outputRef.id,
  });
  const output = await run(["query"], { mode: "output", outputRef }, moved);
  assert.equal(output.output.text, "shared tool output\npassword=[REDACTED]");
  assert.ok(!Object.hasOwn(output.output, "harness"));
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
  assert.ok(!Object.hasOwn(searchOutput.outputs[0], "harness"));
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
  assert.deepEqual(await run(["project", "list"]), [
    { project: "shared", scopes: [{ scope: "original" }] },
  ]);

  const archivedLog = join(cwd, "archive-test.jsonl");
  const archivedText = `${"line from a recorded result\n".repeat(2800)}SHARED_ARCHIVE_TAIL`;
  assert.ok(Buffer.byteLength(archivedText) > 64 * 1024);
  const archivedCall = "call_shared_archive|fc_shared_archive";
  const row = (id: string, parentId: string | null, message: object) => ({ type: "message", id, parentId, timestamp: at, message });
  const archiveRaw = [
    { type: "session", version: 3, cwd, id: "archived-session" },
    row("user", null, { role: "user", content: "Imported conversation" }),
    row("call", "user", { role: "assistant", content: [{ type: "toolCall", name: "read", id: archivedCall, arguments: { path: "src/example.ts" } }] }),
    row("result", "call", { role: "toolResult", toolName: "read", toolCallId: archivedCall, isError: false, content: [{ type: "text", text: archivedText }] }),
    row("done", "result", { role: "assistant", content: [{ type: "text", text: "Imported result" }] }),
  ].map((r) => JSON.stringify(r)).join("\r\n\r\n");
  writeFileSync(archivedLog, archiveRaw);
  assert.equal((await run(["ingest", "--pi", archivedLog, "--include-tools"])).status, "indexed");
  assert.equal((await run(["ingest", "--pi", archivedLog, "--include-tools"])).status, "unchanged");
  assert.equal(readFileSync(archivedLog, "utf8"), archiveRaw);
  const archiveRef = { ...ref, sessionId: "archived-session", messageId: "done" };
  const archiveContext = await run(["query"], { mode: "around", ref: archiveRef, before: 0, after: 0, includeTools: true }, moved);
  const stored = archiveContext.timeline.entries.flatMap((e: { events: unknown[] }) => e.events).find((e: { kind: string }) => e.kind === "result").output;
  assert.equal(stored.storage, "reference");
  assert.ok(stored.preview.length < archivedText.length);
  const archivedHits = await run(["query"], { mode: "output", text: "SHARED_ARCHIVE_TAIL" }, moved);
  assert.deepEqual(archivedHits.outputs.map((hit: { outputRef: unknown }) => hit.outputRef), [stored.outputRef]);
  const archivedTail = await run(["query"], { mode: "output", outputRef: stored.outputRef, offset: archivedText.length - 60 }, moved);
  assert.equal(archivedTail.output.text, archivedText.slice(-60));
  assert.equal(existsSync(join(clientState, "projects")), false);
  assert.equal(existsSync(join(clientState, "scopes.sqlite")), false);
  assert.equal(
    (await fetch(url, { headers: { origin: "https://example.test" } })).status,
    403,
  );
});
