import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { scopeIndexDirectory } from "../src/projects.ts";
import {
  indexToolOutput,
  indexToolResults,
  queryProject,
} from "../src/sessions.ts";

const scope = { project: "sample", scope: "checkout" };
const sessionId = "run";
const result = {
  entryId: "result-a",
  callEntryId: "call-entry",
  toolCallId: "call_a|fc_a",
  tool: "bash",
  isError: false,
  at: "2026-12-10T12:00:00.000Z",
};

test("tool result archive reuses the live capture and deduplicates by the result entry", (t) => {
  const state = mkdtempSync(join(tmpdir(), "session-result-archive-"));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  const full = `password=some-secret\n${"record\n".repeat(5000)}`;
  const outputRef = indexToolOutput(state, scope, {
    sessionId,
    tool: result.tool,
    text: full,
    call: { entryId: result.callEntryId, toolCallId: result.toolCallId },
  });
  assert.deepEqual(indexToolResults(state, scope, sessionId, [result]), []);
  assert.deepEqual(
    indexToolResults(state, scope, sessionId, [{ ...result, outputRef }]),
    [{ entryId: result.entryId, outputRef }],
  );
  assert.deepEqual(indexToolResults(state, scope, sessionId, [result]), [
    { entryId: result.entryId, outputRef },
  ]);
  assert.deepEqual(
    indexToolResults(state, scope, sessionId, [
      { ...result, entryId: "sibling", outputRef },
    ]),
    [],
  );
  const sibling = indexToolResults(state, scope, sessionId, [
    { ...result, entryId: "sibling", text: "a different result" },
  ])[0];
  assert.ok(sibling);
  assert.notEqual(sibling.outputRef.id, outputRef.id);
  const dir = scopeIndexDirectory(state, scope, false);
  assert.ok(dir);
  const db = new DatabaseSync(join(dir, "sessions.sqlite"), { readOnly: true });
  t.after(() => db.close());
  assert.equal(
    db.prepare("SELECT COUNT(*) AS n FROM tool_outputs").get()?.n,
    2,
  );
  const found = queryProject(state, scope.project, {
    mode: "output",
    outputRef,
  });
  assert.ok("output" in found && found.output);
  assert.match(String(found.output.text), /^password=\[REDACTED\]/);
});

test("tool result archive requires matching text when Pi kept the original result", (t) => {
  const state = mkdtempSync(join(tmpdir(), "session-result-archive-"));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  const text = "\n".repeat(350);
  const outputRef = indexToolOutput(state, scope, {
    sessionId,
    tool: result.tool,
    text,
    call: { entryId: result.callEntryId, toolCallId: result.toolCallId },
  });
  const other = indexToolResults(state, scope, sessionId, [
    { ...result, entryId: "other", text: "other branch" },
  ])[0];
  assert.ok(other);
  assert.notEqual(other.outputRef.id, outputRef.id);
  assert.deepEqual(
    indexToolResults(state, scope, sessionId, [{ ...result, text }]),
    [{ entryId: result.entryId, outputRef }],
  );
});
