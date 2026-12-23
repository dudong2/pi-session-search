import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { MIB } from "../src/constants.ts";
import { scopeIndexDirectory } from "../src/projects.ts";
import { payloadBytes } from "../src/timeline-contract.ts";
import {
  hasSessionToolTimeline,
  indexScopeSnapshot,
  indexToolOutput,
  queryProject,
} from "../src/sessions.ts";
import { readTranscriptSnapshot } from "../src/transcript-log.ts";

const scope = { project: "sample", scope: "checkout" };

const at = "2026-12-10T12:00:00.000Z";
const txt = (text: string) => ({ type: "text", text });
const call = (id: string, name: string, args = {}) => ({
  type: "toolCall",
  id,
  name,
  arguments: args,
});
const message = (
  id: string,
  parentId: string | null,
  data: Record<string, unknown>,
) => ({ type: "message", id, parentId, timestamp: at, message: data });
const assistant = (id: string, parentId: string, content: unknown[]) =>
  message(id, parentId, { role: "assistant", content });
const result = (
  id: string,
  parentId: string,
  toolCallId: string,
  toolName: string,
  text: string,
  isError = false,
) =>
  message(id, parentId, {
    role: "toolResult",
    toolCallId,
    toolName,
    content: [txt(text)],
    isError,
  });

function fileFor(t: TestContext, rows: unknown[]) {
  const cwd = mkdtempSync(join(tmpdir(), "pi-timeline-test-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const file = join(cwd, "session.jsonl");
  const write = (rows: unknown[]) =>
    writeFileSync(
      file,
      [{ type: "session", id: "run", cwd, version: 3 }, ...rows]
        .map((r) => JSON.stringify(r))
        .join("\n"),
    );
  write(rows);
  return { file, cwd, write };
}

test("Pi timeline keeps mixed text placement, parallel calls, and result ancestry", async (t) => {
  const { file } = fileFor(t, [
    message("user", null, { role: "user", content: "Start" }),
    assistant("mixed", "user", [
      txt("Before"),
      call("a", "read", { path: "src/config.ts", ignored: "RAW_ARGUMENT" }),
      { type: "thinking", thinking: "PRIVATE_THINKING" },
      call("b", "todo"),
      txt("After"),
    ]),
    result("a-out", "mixed", "a", "read", "one password=secret-value"),
    result("b-out", "a-out", "b", "todo", "short failure", true),
    assistant("answer", "b-out", [txt("Done")]),
    assistant("alternate", "user", [call("a", "read", { path: ".env" })]),
    result("private", "alternate", "a", "read", "UNKNOWN_CREDENTIAL"),
    result("orphan", "user", "a", "read", "WRONG_BRANCH"),
  ]);
  const plain = await readTranscriptSnapshot(file);
  const projected = await readTranscriptSnapshot(file, { includeTools: true });
  assert.equal(plain.version, 2);
  assert.equal(projected.version, 3);
  assert.deepEqual(projected.messages, plain.messages);
  const { entries } = projected.toolTimeline;
  assert.deepEqual(entries.find((e) => e.entryId === "mixed")?.events, [
    {
      kind: "call",
      toolCallId: "a",
      tool: "read",
      blockIndex: 1,
      textOffset: 6,
      path: "src/config.ts",
    },
    {
      kind: "call",
      toolCallId: "b",
      tool: "todo",
      blockIndex: 3,
      textOffset: 6,
    },
  ]);
  const a = entries.find((e) => e.entryId === "a-out")?.events[0];
  const b = entries.find((e) => e.entryId === "b-out")?.events[0];
  const privateResult = entries.find((e) => e.entryId === "private")?.events[0];
  const orphan = entries.find((e) => e.entryId === "orphan")?.events[0];
  assert.deepEqual(a, {
    kind: "result",
    toolCallId: "a",
    tool: "read",
    isError: false,
    callEntryId: "mixed",
    output: { storage: "inline", text: "one password=[REDACTED]" },
  });
  assert.equal(b?.kind === "result" && b.isError, true);
  assert.equal(
    privateResult?.kind === "result" && privateResult.callEntryId,
    "alternate",
  );
  assert.equal(orphan?.kind === "result" && orphan.callEntryId, undefined);
  assert.doesNotMatch(
    JSON.stringify(projected),
    /RAW_ARGUMENT|PRIVATE_THINKING|UNKNOWN_CREDENTIAL|WRONG_BRANCH|secret-value|\.env/,
  );
});

test("stored timeline validates receipts against the captured branch and keeps v2 data intact", async (t) => {
  const { file, cwd, write } = fileFor(t, []);
  const state = join(cwd, "state");
  const full = "single saved body\n".repeat(1800);
  const outputRef = indexToolOutput(state, scope, {
    sessionId: "run",
    tool: "bash",
    text: full,
    call: { entryId: "good", toolCallId: "call-a" },
  });
  const receipt = `[pi-session-search output] bash (${Buffer.byteLength(full)} bytes). Read more with session_query ${JSON.stringify({ mode: "output", outputRef })}.\n\nsingle saved body`;
  const manyLines = "\n".repeat(310);
  const noReceiptRef = indexToolOutput(state, scope, {
    sessionId: "run",
    tool: "bash",
    text: manyLines,
    call: { entryId: "no-receipt", toolCallId: "call-b" },
  });
  write([
    message("user", null, { role: "user", content: "Start" }),
    assistant("good", "user", [
      txt("password=long-value-before-call"),
      call("call-a", "bash"),
      txt("After"),
    ]),
    result("good-out", "good", "call-a", "bash", receipt),
    assistant("bad", "user", [call("call-a", "bash")]),
    result("bad-out", "bad", "call-a", "bash", receipt),
    assistant("no-receipt", "user", [call("call-b", "bash")]),
    result("no-receipt-out", "no-receipt", "call-b", "bash", manyLines),
  ]);
  const plain = await readTranscriptSnapshot(file);
  const projected = await readTranscriptSnapshot(file, { includeTools: true });
  assert.equal(indexScopeSnapshot(state, plain, scope).status, "indexed");
  assert.equal(hasSessionToolTimeline(state, scope, "run"), false);
  assert.equal(indexScopeSnapshot(state, projected, scope).status, "indexed");
  assert.equal(hasSessionToolTimeline(state, scope, "run"), true);
  assert.equal(indexScopeSnapshot(state, plain, scope).status, "unchanged");
  assert.equal(indexScopeSnapshot(state, projected, scope).status, "unchanged");
  const dir = scopeIndexDirectory(state, scope, false);
  assert.ok(dir);
  const db = new DatabaseSync(join(dir, "sessions.sqlite"), { readOnly: true });
  t.after(() => db.close());
  const stored = (id: string) =>
    JSON.parse(
      String(
        db
          .prepare("SELECT events FROM tool_timeline_entries WHERE entry_id=?")
          .get(id)?.events,
      ),
    )[0];
  assert.deepEqual(stored("good-out").output, {
    storage: "reference",
    outputRef,
    preview: "single saved body",
  });
  assert.deepEqual(stored("bad-out").output, {
    storage: "unavailable",
    preview: "single saved body",
  });
  assert.equal(stored("good").textOffset, "password=[REDACTED]".length);
  assert.deepEqual(stored("no-receipt-out").output.outputRef, noReceiptRef);
  assert.equal(
    db.prepare("SELECT count(*) AS count FROM tool_outputs").get()?.count,
    2,
  );
  const writer = new DatabaseSync(join(dir, "sessions.sqlite"));
  try {
    writer.prepare("DELETE FROM tool_outputs WHERE id=?").run(outputRef.id);
  } finally {
    writer.close();
  }
  const query = queryProject(state, scope.project, {
    mode: "around",
    ref: { ...scope, sessionId: "run", messageId: "good" },
    before: 0,
    after: 0,
    includeTools: true,
  });
  assert.ok("timeline" in query && query.timeline);
  const last = query.timeline.entries.at(-1)?.events[0];
  assert.deepEqual(last?.kind === "result" && last.output, {
    storage: "unavailable",
    preview: "single saved body",
  });
});

test("around stops at tool-only forks and short results do not enter text search", async (t) => {
  const { file, cwd } = fileFor(t, [
    message("user", null, { role: "user", content: "Find this branch" }),
    assistant("exec", "user", [call("call_shared|fc_shared", "bash")]),
    result(
      "left-out",
      "exec",
      "call_shared|fc_shared",
      "bash",
      "leftexclusiveinventory123",
    ),
    assistant("left", "left-out", [txt("Left response")]),
    result(
      "right-out",
      "exec",
      "call_shared|fc_shared",
      "bash",
      "right_only_result",
    ),
    assistant("right", "right-out", [txt("Right response")]),
  ]);
  const state = join(cwd, "state");
  indexScopeSnapshot(
    state,
    await readTranscriptSnapshot(file, { includeTools: true }),
    scope,
  );
  function around(messageId: string) {
    const data = queryProject(state, scope.project, {
      mode: "around",
      ref: { ...scope, sessionId: "run", messageId },
      before: 0,
      after: 1,
      includeTools: true,
    });
    assert.ok("timeline" in data && data.timeline);
    return data;
  }
  const fork = around("user");
  assert.equal(fork.messages.length, 1);
  assert.equal(fork.hasFork, true);
  assert.equal(fork.timeline?.hasFork, true);
  assert.deepEqual(
    fork.timeline?.entries.map((e) => e.entryId),
    ["user", "exec"],
  );
  const left = around("left");
  assert.deepEqual(
    left.timeline?.entries.map((e) => e.entryId),
    ["exec", "left-out", "left"],
  );
  assert.match(JSON.stringify(left), /leftexclusiveinventory123/);
  assert.doesNotMatch(JSON.stringify(left), /right_only_result/);
  for (const mode of ["search", "output"]) {
    const found = queryProject(state, scope.project, {
      mode,
      text: "leftexclusiveinventory123",
    });
    assert.deepEqual(
      "hits" in found ? found.hits : "outputs" in found && found.outputs,
      [],
    );
  }
});

test("inline tool results respect size, line, session and query budgets", async (t) => {
  const rows: unknown[] = [
    message("start", null, { role: "user", content: "Start" }),
  ];
  const specs = [
    "z".repeat(4096),
    "가".repeat(1366),
    "x\n".repeat(60),
    ...Array<string>(75).fill("z".repeat(4096)),
  ];
  let parent = "start";
  for (const [i, text] of specs.entries()) {
    rows.push(assistant(`call-${i}`, parent, [call(`tool-${i}`, "bash")]));
    parent = `out-${i}`;
    rows.push(result(parent, `call-${i}`, `tool-${i}`, "bash", text));
  }
  rows.push(assistant("answer", parent, [txt("Done")]));
  const { file, cwd } = fileFor(t, rows);
  const state = join(cwd, "state");
  const projected = await readTranscriptSnapshot(file, { includeTools: true });
  assert.equal(projected.version, 3);
  const results = projected.toolTimeline.entries
    .flatMap((e) => e.events)
    .filter((e) => e.kind === "result");
  assert.equal(results[0]?.output.storage, "inline");
  assert.equal(results[1]?.output.storage, "truncated");
  assert.equal(results[2]?.output.storage, "truncated");
  assert.deepEqual(results.at(-1)?.output, { storage: "truncated" });
  assert.ok(
    results.reduce((sum, r) => sum + payloadBytes(r.output), 0) <= 256 * 1024,
  );
  indexScopeSnapshot(state, projected, scope);
  const data = queryProject(state, scope.project, {
    mode: "around",
    ref: { ...scope, sessionId: "run", messageId: "answer" },
    before: 1,
    after: 0,
    includeTools: true,
  });
  assert.ok("timeline" in data && data.timeline);
  assert.equal(data.timeline.truncated, true);
  assert.ok(data.timeline.entries.flatMap((e) => e.events).length <= 40);
  const bytes = data.timeline.entries
    .flatMap((e) => e.events)
    .reduce((sum, e) => {
      if (e.kind === "call") return sum;
      return (
        sum +
        Buffer.byteLength(
          e.output.storage === "inline"
            ? e.output.text
            : "preview" in e.output
              ? (e.output.preview ?? "")
              : "",
        )
      );
    }, 0);
  assert.ok(bytes <= 12 * 1024);
});

test("CLI backfills a single Pi timeline only when requested", async (t) => {
  const { file, cwd } = fileFor(t, [
    message("user", null, { role: "user", content: "Historical" }),
    assistant("exec", "user", [call("call_old|fc_old", "bash")]),
    result("out", "exec", "call_old|fc_old", "bash", "old tool result"),
  ]);
  const state = join(cwd, "state");
  const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
  const run = (...flags: string[]) =>
    spawnSync(
      process.execPath,
      [cli, "ingest", "--scope", "sample/checkout", "--pi", file, ...flags],
      {
        cwd,
        encoding: "utf8",
        env: {
          ...process.env,
          PI_SESSION_SEARCH_STATE_DIR: state,
          PI_SESSION_SEARCH_MCP_URL: "",
        },
      },
    );
  const plain = run();
  assert.equal(plain.status, 0, plain.stderr);
  assert.equal(hasSessionToolTimeline(state, scope, "run"), false);
  const backfill = run("--include-tools");
  assert.equal(backfill.status, 0, backfill.stderr);
  assert.equal(hasSessionToolTimeline(state, scope, "run"), true);
});

test("CLI archives every eligible body across batches and retains metadata for excluded results", (t) => {
  const rows: unknown[] = [
    message("user", null, { role: "user", content: "Archive all results" }),
  ];
  let parent = "user";
  for (let i = 0; i < 5; i++) {
    const id = `tool-${i}`;
    const marker = `ARCHIVE_LIMIT_TAIL_${i}`;
    rows.push(assistant(`call-${i}`, parent, [call(id, "bash")]));
    parent = `result-${i}`;
    rows.push(
      result(
        parent,
        `call-${i}`,
        id,
        "bash",
        "a".repeat(MIB - marker.length) + marker,
      ),
    );
  }
  rows.push(assistant("large-call", parent, [call("large", "bash")]));
  rows.push(
    result("too-large", "large-call", "large", "bash", "z".repeat(MIB + 1)),
  );
  rows.push(
    assistant("private-call", "too-large", [
      call("private", "read", { path: ".env" }),
    ]),
  );
  rows.push(
    result(
      "private-result",
      "private-call",
      "private",
      "read",
      "PRIVATE_RESULT_BODY",
    ),
  );
  rows.push(assistant("answer", "private-result", [txt("Done")]));
  const { file, cwd } = fileFor(t, rows);
  const state = join(cwd, "state");
  const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
  const run = spawnSync(
    process.execPath,
    [
      cli,
      "ingest",
      "--scope",
      "sample/checkout",
      "--pi",
      file,
      "--include-tools",
    ],
    {
      cwd,
      encoding: "utf8",
      env: {
        ...process.env,
        PI_SESSION_SEARCH_STATE_DIR: state,
        PI_SESSION_SEARCH_MCP_URL: "",
      },
    },
  );
  assert.equal(run.status, 0, run.stderr);
  const dir = scopeIndexDirectory(state, scope, false);
  assert.ok(dir);
  const db = new DatabaseSync(join(dir, "sessions.sqlite"), { readOnly: true });
  t.after(() => db.close());
  assert.equal(
    db.prepare("SELECT count(*) AS n FROM tool_output_results").get()?.n,
    5,
  );
  assert.equal(
    db.prepare("SELECT sum(bytes) AS bytes FROM tool_outputs").get()?.bytes,
    5 * MIB,
  );
  const data = queryProject(state, scope.project, {
    mode: "around",
    ref: { ...scope, sessionId: "run", messageId: "answer" },
    before: 0,
    after: 0,
    includeTools: true,
  });
  assert.ok("timeline" in data && data.timeline);
  const getResult = (id: string) => {
    const e = data.timeline?.entries.find((row) => row.entryId === id)
      ?.events[0];
    assert.ok(e?.kind === "result");
    return e.output;
  };
  assert.equal(getResult("too-large").storage, "unavailable");
  assert.equal(getResult("private-result").storage, "omitted");
  const last = getResult("result-4");
  assert.equal(last.storage, "reference");
  const tail = queryProject(state, scope.project, {
    mode: "output",
    outputRef: last.outputRef,
    offset: MIB - 25,
  });
  assert.ok("output" in tail && tail.output);
  assert.match(String(tail.output.text), /ARCHIVE_LIMIT_TAIL_4$/);
  assert.equal(tail.output.nextOffset, null);
  assert.doesNotMatch(JSON.stringify(data), /PRIVATE_RESULT_BODY/);
});

test("projection no longer silently drops tool events at the old per-session threshold", async (t) => {
  const calls = Array.from({ length: 10_001 }, (_, i) =>
    call(`tool-${i}`, "bash"),
  );
  const { file } = fileFor(t, [
    message("user", null, { role: "user", content: "Long tool history" }),
    assistant("calls", "user", calls),
    result("last", "calls", "tool-10000", "bash", "last recorded result"),
  ]);
  const projected = await readTranscriptSnapshot(file, { includeTools: true });
  assert.equal(projected.version, 3);
  assert.equal(projected.toolTimeline.truncated, false);
  assert.equal(projected.toolTimeline.entries[1]?.events.length, calls.length);
  const last = projected.toolTimeline.entries.at(-1)?.events[0];
  assert.equal(last?.kind === "result" && last.callEntryId, "calls");
});
