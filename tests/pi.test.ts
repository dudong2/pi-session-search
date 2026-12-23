import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import {
  createAgentSession,
  createBashToolDefinition,
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { ToolResultEvent } from "@earendil-works/pi-coding-agent";
import { ingestSession } from "./session-fixtures.ts";
import {
  SCOPE_MARKER,
  listProjects,
  registerScope,
  resolveScope,
} from "../src/projects.ts";

const entry = fileURLToPath(
  new URL("../pi-session-search.ts", import.meta.url),
);

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "local-session-pi-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const [cwd, agentDir, logs, state] = [
    "project",
    "agent",
    "logs",
    "state",
  ].map((name) => join(dir, name)) as [string, string, string, string];
  await Promise.all([mkdir(cwd), mkdir(agentDir), mkdir(logs)]);
  const oldState = process.env.PI_SESSION_SEARCH_STATE_DIR;
  const oldUrl = process.env.PI_SESSION_SEARCH_MCP_URL;
  process.env.PI_SESSION_SEARCH_STATE_DIR = state;
  delete process.env.PI_SESSION_SEARCH_MCP_URL;
  t.after(() => {
    if (oldState === undefined) delete process.env.PI_SESSION_SEARCH_STATE_DIR;
    else process.env.PI_SESSION_SEARCH_STATE_DIR = oldState;
    if (oldUrl === undefined) delete process.env.PI_SESSION_SEARCH_MCP_URL;
    else process.env.PI_SESSION_SEARCH_MCP_URL = oldUrl;
  });
  const setup = async (sessionManager: SessionManager) => {
    const cwd = sessionManager.getCwd();
    const settingsManager = SettingsManager.inMemory();
    const resourceLoader = new DefaultResourceLoader({
      cwd,
      agentDir,
      settingsManager,
      noExtensions: true,
      noSkills: true,
      noContextFiles: true,
      additionalExtensionPaths: [entry],
    });
    await resourceLoader.reload();
    const { session, extensionsResult } = await createAgentSession({
      cwd,
      agentDir,
      settingsManager,
      resourceLoader,
      sessionManager,
    });
    t.after(() => session.dispose());
    assert.deepEqual(extensionsResult.errors, []);
    const runner = session.extensionRunner;
    const tool = runner.getToolDefinition("session_query");
    assert.ok(tool);
    assert.ok(
      tool.promptGuidelines?.some((rule) =>
        rule.includes("Proactively use session_query"),
      ),
    );
    assert.ok(
      tool.promptGuidelines?.some((rule) =>
        rule.includes("start with output and text"),
      ),
    );
    assert.equal(runner.getToolDefinition("hindsight_memory"), undefined);
    return { runner, tool };
  };
  return { dir, cwd, logs, state, setup };
}

test("Pi startup can skip, create or link, and only prompts for unregistered persistent TUI sessions", async (t) => {
  const { dir, cwd, logs, state, setup } = await fixture(t);
  const nested = join(cwd, "src");
  const worktree = join(dir, "worktree");
  await Promise.all([mkdir(nested), mkdir(worktree), mkdir(join(cwd, ".git"))]);
  const start = async (
    sessionManager: SessionManager,
    choose: (options: string[]) => string | undefined,
    mode: "tui" | "rpc" = "tui",
  ) => {
    const { runner } = await setup(sessionManager);
    runner.setUIContext(
      {
        ...runner.getUIContext(),
        async select(_title, options) {
          return choose(options);
        },
        async input(title) {
          assert.equal(title, "새 프로젝트 키");
          return "my-project";
        },
        async confirm() {
          assert.fail("unexpected project confirmation");
        },
        notify(_message, severity) {
          assert.notEqual(severity, "warning");
        },
      },
      mode,
    );
    await runner.emit({ type: "session_start", reason: "startup" });
  };
  let prompts = 0;
  const unexpected = () => {
    prompts++;
    return undefined;
  };
  await start(SessionManager.inMemory(cwd), unexpected);
  await start(SessionManager.create(cwd, logs), unexpected, "rpc");
  assert.equal(prompts, 0);
  const marker = join(cwd, SCOPE_MARKER);
  await start(SessionManager.create(nested, logs), () => undefined);
  await assert.rejects(readFile(marker), { code: "ENOENT" });
  await start(SessionManager.create(nested, logs), (choices) =>
    choices.find((c) => c.startsWith("건너뛰기")),
  );
  assert.deepEqual(JSON.parse(await readFile(marker, "utf8")), {
    disabled: true,
  });
  assert.deepEqual(listProjects(state), []);
  assert.equal(resolveScope(nested), null);
  await start(SessionManager.create(cwd, logs), unexpected);
  await start(SessionManager.create(nested, logs), unexpected);
  assert.equal(prompts, 0);
  await rm(marker);
  await start(SessionManager.create(nested, logs), (choices) =>
    choices.find((c) => c.startsWith("새 프로젝트")),
  );
  const [project] = listProjects(state);
  assert.ok(project);
  assert.equal(project.project, "my-project");
  assert.equal(resolveScope(nested)?.project, project.project);
  const original = await readFile(join(cwd, SCOPE_MARKER), "utf8");
  await start(SessionManager.create(nested, logs), unexpected);
  assert.equal(prompts, 0);
  assert.equal(await readFile(join(cwd, SCOPE_MARKER), "utf8"), original);
  await start(SessionManager.create(worktree, logs), (choices) =>
    choices.find((c) => c === project.project),
  );
  const other = JSON.parse(
    await readFile(join(worktree, SCOPE_MARKER), "utf8"),
  );
  assert.deepEqual(other, { project: "my-project", scope: "worktree" });
  assert.deepEqual(JSON.parse(original), {
    project: "my-project",
    scope: "project",
  });
  const moved = join(dir, "moved-root");
  await mkdir(moved);
  await writeFile(join(moved, SCOPE_MARKER), original);
  await start(SessionManager.create(moved, logs), unexpected);
  assert.equal(resolveScope(moved)?.project, "my-project");
  assert.equal(resolveScope(moved)?.scope, "project");
  assert.equal(resolveScope(cwd)?.scope, "project");
  assert.equal(prompts, 0);
});

test("real Pi loader indexes persisted sessions and drops old Hindsight context without restoring it", async (t) => {
  const { cwd, logs, state, setup } = await fixture(t);
  registerScope(state, { project: "foo", scope: "src" }, cwd);
  const persisted = SessionManager.create(cwd, logs);
  const { runner, tool } = await setup(persisted);
  persisted.appendMessage({
    role: "user",
    content: "세션을 로컬로 저장합니다.",
    timestamp: Date.now(),
  });
  persisted.appendCustomMessageEntry(
    "pi-memory-reference",
    "OLD_REMOTE_SNAPSHOT",
    false,
  );
  persisted.appendCustomMessageEntry(
    "another-extension",
    "KEEP_OTHER_EXTENSION",
    false,
  );
  await runner.emit({ type: "session_start", reason: "resume" });
  const context = persisted.buildSessionContext().messages;
  assert.match(JSON.stringify(context), /OLD_REMOTE_SNAPSHOT/);
  const filtered = await runner.emitContext(context);
  assert.doesNotMatch(JSON.stringify(filtered), /OLD_REMOTE_SNAPSHOT/);
  assert.match(JSON.stringify(filtered), /KEEP_OTHER_EXTENSION/);
  assert.match(
    JSON.stringify(persisted.buildSessionContext().messages),
    /OLD_REMOTE_SNAPSHOT/,
  );
  await runner.emit({ type: "agent_settled", aborted: false });
  const query = async (text: string) => {
    const result = await tool.execute(
      "query",
      { mode: "search", text },
      undefined,
      undefined,
      runner.createToolContext("query", undefined),
    );
    const first = result.content[0];
    assert.ok(first?.type === "text");
    return JSON.parse(first.text);
  };
  const hits = (await query("세션")).hits;
  assert.equal(hits.length, 1);
  const around = await tool.execute(
    "query",
    { mode: "around", ref: hits[0].ref, includeTools: true },
    undefined,
    undefined,
    runner.createToolContext("query", undefined),
  );
  const first = around.content[0];
  assert.ok(first?.type === "text");
  assert.equal(JSON.parse(first.text).timeline, null);
  const ephemeral = SessionManager.inMemory(cwd);
  const { runner: transient } = await setup(ephemeral);
  ephemeral.appendMessage({
    role: "user",
    content: "일회용문장",
    timestamp: Date.now(),
  });
  await transient.emit({ type: "agent_settled", aborted: false });
  assert.equal((await query("일회용문장")).hits.length, 0);
});

test("Pi replaces large shell output after it can be searched and read in pages", async (t) => {
  const { cwd, logs, state, setup } = await fixture(t);
  registerScope(state, { project: "foo", scope: "src" }, cwd);
  const persisted = SessionManager.create(cwd, logs);
  const { runner, tool } = await setup(persisted);
  await runner.emit({ type: "session_start", reason: "startup" });
  persisted.appendMessage({ role: "user", content: "Run the tests", timestamp: Date.now() });
  const output = `password=test-secret\n${"log output\n".repeat(1500)}FIND_THE_MIDDLE\n${"log output\n".repeat(1500)}DONE`;
  const input = { command: "npm test" };
  const toolCallId = "call_large|fc_large";
  const assistant = {
    role: "assistant",
    api: "openai-responses",
    provider: "openai",
    model: "test-model",
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    timestamp: Date.now(),
  } as const;
  const callEntryId = persisted.appendMessage({
    ...assistant,
    stopReason: "toolUse",
    content: [{ type: "text", text: "Starting" }, { type: "toolCall", id: toolCallId, name: "bash", arguments: input }],
  });
  const bash = createBashToolDefinition(cwd, {
    operations: {
      async exec(_command, _cwd, { onData }) {
        onData(Buffer.from(output));
        return { exitCode: 0 };
      },
    },
  });
  const native = await bash.execute(
    "large-result",
    input,
    undefined,
    undefined,
    runner.createToolContext("large-result", undefined),
  );
  if (native.details?.fullOutputPath) {
    const spill = native.details.fullOutputPath;
    t.after(() => rm(spill, { force: true }));
  }
  const event = {
    type: "tool_result",
    toolName: "bash",
    toolCallId,
    input,
    content: native.content,
    structuredContent: native.structuredContent,
    isError: native.isError ?? false,
    details: native.details,
  } satisfies ToolResultEvent;
  const clipped = await runner.emitToolResult(event);
  const first = clipped?.content?.[0];
  assert.ok(first?.type === "text");
  assert.match(first.text, /\[pi-session-search output\]/);
  assert.match(first.text, /password=\[REDACTED\]/);
  assert.doesNotMatch(first.text, /test-secret|FIND_THE_MIDDLE/);
  assert.match(first.text, /DONE$/);
  assert.ok(first.text.length < 1200);
  assert.ok(
    clipped?.structuredContent && typeof clipped.structuredContent === "object",
  );
  assert.equal(Reflect.get(clipped.structuredContent, "output"), first.text);
  assert.equal(Reflect.get(clipped.structuredContent, "truncated"), true);
  assert.equal(Reflect.get(clipped.structuredContent, "exit_code"), 0);
  const query = async (args: Record<string, unknown>) => {
    const result = await tool.execute(
      "query",
      args,
      undefined,
      undefined,
      runner.createToolContext("query", undefined),
    );
    const content = result.content[0];
    assert.ok(content?.type === "text");
    return JSON.parse(content.text);
  };
  const found = await query({ mode: "output", text: "find_the_middle" });
  assert.equal(found.outputs.length, 1);
  assert.equal(found.outputs[0].sessionId, persisted.getSessionId());
  assert.match(found.outputs[0].excerpt, /FIND_THE_MIDDLE/);
  assert.deepEqual(
    (await query({ mode: "output", text: "test-secret" })).outputs,
    [],
  );
  const outputRef = found.outputs[0].outputRef;
  assert.match(first.text, new RegExp(outputRef.id));
  persisted.appendMessage({ role: "toolResult", toolName: "bash", toolCallId, content: [first], isError: false, timestamp: Date.now() });
  const messageId = persisted.appendMessage({ ...assistant, stopReason: "stop", content: [{ type: "text", text: "Finished" }] });
  await runner.emit({ type: "agent_settled", aborted: false });
  const ref = { project: "foo", scope: "src", sessionId: persisted.getSessionId(), messageId };
  const around = { mode: "around", ref, before: 1, after: 0 };
  const withoutTools = await query(around);
  assert.equal(Object.hasOwn(withoutTools, "timeline"), false);
  const enriched = await query({ ...around, includeTools: true });
  assert.deepEqual(enriched.messages, withoutTools.messages);
  const [timelineCall, timelineResult] = enriched.timeline.entries.flatMap((entry: { events: unknown[] }) => entry.events);
  assert.equal(timelineCall.outcome, "success");
  assert.equal(timelineCall.toolCallId, toolCallId);
  assert.equal(timelineResult.callEntryId, callEntryId);
  assert.equal(timelineResult.output.storage, "reference");
  assert.deepEqual(timelineResult.output.outputRef, outputRef);
  assert.doesNotMatch(JSON.stringify(enriched.timeline), /npm test|test-secret|FIND_THE_MIDDLE/);

  const file = persisted.getSessionFile();
  assert.ok(file);
  const mediumId = "call_medium|fc_medium";
  const mediumText = Array.from({ length: 100 }, (_, i) => `${i} ${"x".repeat(94)} ${i === 99 ? "MEDIUM_UNIQUE_TAIL" : "data"}`).join("\n");
  const mediumContent = [{ type: "text" as const, text: mediumText }];
  persisted.appendMessage({ ...assistant, stopReason: "toolUse", content: [{ type: "toolCall", id: mediumId, name: "bash", arguments: input }] });
  assert.equal(await runner.emitToolResult({ ...event, toolCallId: mediumId, structuredContent: undefined, content: mediumContent }), undefined);
  persisted.appendMessage({ role: "toolResult", toolName: "bash", toolCallId: mediumId, content: mediumContent, isError: false, timestamp: Date.now() });
  const mediumMessageId = persisted.appendMessage({ ...assistant, stopReason: "stop", content: [{ type: "text", text: "Medium result recorded" }] });
  const raw = await readFile(file, "utf8");
  await runner.emit({ type: "agent_settled", aborted: false });
  await runner.emit({ type: "agent_settled", aborted: false });
  assert.equal(await readFile(file, "utf8"), raw);
  assert.ok(raw.includes(JSON.stringify(mediumText)));

  const otherSession = SessionManager.create(cwd, logs);
  assert.notEqual(otherSession.getSessionId(), persisted.getSessionId());
  const other = await setup(otherSession);
  const fromOther = async (args: Record<string, unknown>) => {
    const result = await other.tool.execute("query", args, undefined, undefined, other.runner.createToolContext("query", undefined));
    const content = result.content[0];
    assert.ok(content?.type === "text");
    return JSON.parse(content.text);
  };
  const mediumTimeline = await fromOther({ mode: "around", ref: { ...ref, messageId: mediumMessageId }, before: 0, after: 0, includeTools: true });
  const mediumResult = mediumTimeline.timeline.entries.flatMap((e: { events: unknown[] }) => e.events).find((e: { kind: string }) => e.kind === "result");
  assert.equal(mediumResult.output.storage, "reference");
  assert.ok(mediumResult.output.preview.length < mediumText.length);
  const mediumRef = mediumResult.output.outputRef;
  const hits = await fromOther({ mode: "output", text: "MEDIUM_UNIQUE_TAIL" });
  assert.deepEqual(hits.outputs.map((hit: { outputRef: unknown }) => hit.outputRef), [mediumRef]);
  let restored = "";
  let offset: number | null = 0;
  while (offset !== null) {
    const page = await fromOther({ mode: "output", outputRef: mediumRef, offset });
    restored += page.output.text;
    offset = page.output.nextOffset;
  }
  assert.equal(restored, mediumText);

  const reopened = SessionManager.open(file, logs);
  const { runner: resumed } = await setup(reopened);
  await resumed.emit({ type: "session_start", reason: "resume" });
  reopened.appendMessage({ ...assistant, stopReason: "toolUse", content: [{ type: "toolCall", id: "short|fc_short", name: "read", arguments: { path: "src/config.ts" } }] });
  reopened.appendMessage({ role: "toolResult", toolName: "read", toolCallId: "short|fc_short", content: [{ type: "text", text: "read failed" }], isError: true, timestamp: Date.now() });
  const resumedId = reopened.appendMessage({ ...assistant, stopReason: "stop", content: [{ type: "text", text: "Continued after reopen" }] });
  await resumed.emit({ type: "agent_settled", aborted: false });
  const resumedAround = await query({ mode: "around", ref: { ...ref, messageId: resumedId }, before: 0, after: 0, includeTools: true });
  const [resumedCall, resumedResult] = resumedAround.timeline.entries.flatMap((entry: { events: unknown[] }) => entry.events);
  assert.equal(resumedCall.outcome, "error");
  assert.equal(resumedCall.path, "src/config.ts");
  assert.equal(resumedResult.output.storage, "reference");
  assert.equal(resumedResult.output.text, "read failed");
  const archivedError = await query({ mode: "output", outputRef: resumedResult.output.outputRef });
  assert.equal(archivedError.output.text, "read failed");
  assert.equal(archivedError.output.isError, true);
  const page = await query({ mode: "output", outputRef });
  assert.match(page.output.text, /^password=\[REDACTED\]/);
  assert.ok(page.output.nextOffset > 0);
  const next = await query({
    mode: "output",
    outputRef,
    offset: page.output.nextOffset,
  });
  assert.equal(next.output.offset, page.output.nextOffset);
  const last = await query({
    mode: "output",
    outputRef,
    offset: output.length - 100,
  });
  assert.match(last.output.text, /DONE$/);
  assert.equal(last.output.nextOffset, null);
  assert.equal(
    await runner.emitToolResult({ ...event, isError: true }),
    undefined,
  );
  assert.equal(
    await runner.emitToolResult({ ...event, parentToolCallId: "parent" }),
    undefined,
  );
  assert.equal(
    await runner.emitToolResult({
      ...event,
      content: [{ type: "text", text: "small" }],
    }),
    undefined,
  );
  const { runner: ephemeral } = await setup(SessionManager.inMemory(cwd));
  assert.equal(await ephemeral.emitToolResult(event), undefined);
  await writeFile(join(state, "mcp.json"), JSON.stringify({ url: "invalid" }), {
    mode: 0o600,
  });
  assert.equal(await runner.emitToolResult(event), undefined);
});

test("Pi reports an indexing failure once without leaking raw text and reports it again after recovery", async (t) => {
  const { cwd, logs, state, setup } = await fixture(t);
  registerScope(state, { project: "foo", scope: "src" }, cwd);
  const persisted = SessionManager.create(cwd, logs);
  const { runner } = await setup(persisted);
  persisted.appendMessage({
    role: "user",
    content: "복구할 세션",
    timestamp: Date.now(),
  });
  const file = persisted.getSessionFile();
  assert.ok(file);
  const original = await readFile(file, "utf8");
  const warnings: string[] = [];
  runner.setUIContext(
    {
      ...runner.getUIContext(),
      notify(message, severity) {
        assert.equal(severity, "warning");
        warnings.push(message);
      },
    },
    "tui",
  );

  const settle = () => runner.emit({ type: "agent_settled", aborted: false });
  const malformed = `${original}\nPRIVATE_MALFORMED_RECORD\n`;
  await writeFile(file, malformed);
  await settle();
  await settle();
  assert.equal(warnings.length, 1);
  assert.match(warnings[0] ?? "", /잘못된 JSON/);
  assert.doesNotMatch(warnings[0] ?? "", /PRIVATE_MALFORMED_RECORD/);

  await writeFile(file, original);
  await settle();
  assert.equal(warnings.length, 1);
  await writeFile(file, malformed);
  await settle();
  assert.equal(warnings.length, 2);
});

test("Pi expands search only via the user command and clears the choice on session start", async (t) => {
  const { dir, cwd, logs, state, setup } = await fixture(t);
  const other = join(dir, "other-project");
  await mkdir(other);
  registerScope(state, { project: "foo", scope: "src" }, cwd);
  registerScope(state, { project: "bar", scope: "src" }, other);
  ingestSession(state, {
    version: 2,
    sessionId: "one",
    cwd: other,
    messages: [
      {
        id: "a1",
        parentId: null,
        role: "user",
        at: "2026-12-10T12:00:00Z",
        text: "허용해야 검색됩니다",
      },
    ],
  });
  const { runner, tool } = await setup(SessionManager.create(cwd, logs));
  const run = async () => {
    const response = await tool.execute(
      "probe",
      { mode: "search", text: "허용" },
      undefined,
      undefined,
      runner.createToolContext("probe", undefined),
    );
    const first = response.content[0];
    assert.ok(first?.type === "text");
    return JSON.parse(first.text).hits;
  };
  assert.deepEqual(await run(), []);
  const command = runner.getCommand("pi-session-search-projects");
  assert.ok(command);
  await command.handler("bar", runner.createCommandContext());
  assert.equal((await run())[0].ref.project, "bar");
  await runner.emit({ type: "session_start", reason: "reload" });
  assert.deepEqual(await run(), []);
});
