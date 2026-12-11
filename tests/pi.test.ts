import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import {
  createAgentSession,
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import {
  SCOPE_MARKER,
  listProjects,
  registerProject,
  resolveProject,
} from "../src/projects.ts";

const entry = fileURLToPath(new URL("../index.ts", import.meta.url));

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
  const oldState = process.env.SESSION_SEARCH_STATE_DIR;
  process.env.SESSION_SEARCH_STATE_DIR = state;
  t.after(() => {
    if (oldState === undefined) delete process.env.SESSION_SEARCH_STATE_DIR;
    else process.env.SESSION_SEARCH_STATE_DIR = oldState;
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
        async input() {
          return "새 프로젝트";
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
  await start(SessionManager.create(nested, logs), (choices) =>
    choices.find((c) => c.startsWith("건너뛰기")),
  );
  assert.deepEqual(listProjects(state), []);
  await assert.rejects(readFile(join(cwd, SCOPE_MARKER)), { code: "ENOENT" });
  await start(SessionManager.create(nested, logs), (choices) =>
    choices.find((c) => c.startsWith("새 프로젝트")),
  );
  const [project] = listProjects(state);
  assert.ok(project);
  assert.equal(project.name, "새 프로젝트");
  assert.equal(resolveProject(nested, state), project.id);
  const original = await readFile(join(cwd, SCOPE_MARKER), "utf8");
  await start(SessionManager.create(nested, logs), unexpected);
  assert.equal(prompts, 0);
  assert.equal(await readFile(join(cwd, SCOPE_MARKER), "utf8"), original);
  await start(SessionManager.create(worktree, logs), (choices) =>
    choices.find((c) => c.includes(project.id)),
  );
  const other = JSON.parse(
    await readFile(join(worktree, SCOPE_MARKER), "utf8"),
  );
  assert.equal(other.projectId, project.id);
  assert.notEqual(other.scopeId, JSON.parse(original).scopeId);
});

test("real Pi loader indexes persisted sessions and drops old Hindsight context without restoring it", async (t) => {
  const { cwd, logs, state, setup } = await fixture(t);
  registerProject(state, "foo", cwd, false);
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
  assert.equal((await query("세션")).hits.length, 1);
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
