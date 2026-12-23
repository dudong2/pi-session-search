import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { MIB } from "../src/constants.ts";
import {
  prepareToolOutput,
  readToolOutput,
  searchToolOutputs,
  writeToolOutput,
} from "../src/tool-outputs.ts";

const scope = { project: "sample", scope: "checkout" };
const input = { sessionId: "example-run", tool: "bash" };

test("old tool outputs remain readable and searchable after new writes", (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const text = "historical output";
  const ref = writeToolOutput(db, scope, prepareToolOutput({ ...input, text }));
  const old = "2000-01-01T00:00:00.000Z";
  db.prepare("UPDATE tool_outputs SET at=? WHERE id=?").run(old, ref.id);
  writeToolOutput(
    db,
    scope,
    prepareToolOutput({ ...input, text: "new output" }),
  );

  assert.equal(readToolOutput(db, ref, 0)?.text, text);
  assert.deepEqual(searchToolOutputs(db, scope, text, 8), [
    { outputRef: ref, ...input, isError: false, at: old, excerpt: text },
  ]);
});

test("writing over 32 MiB of tool outputs keeps the earliest result", (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const text = "first result";
  const ref = writeToolOutput(db, scope, prepareToolOutput({ ...input, text }));
  const large = prepareToolOutput({ ...input, text: "x".repeat(MIB) });
  for (let i = 0; i < 32; i++) writeToolOutput(db, scope, large);

  const total = db
    .prepare("SELECT sum(bytes) AS bytes FROM tool_outputs")
    .get();
  assert.equal(total?.bytes, 32 * MIB + Buffer.byteLength(text));
  assert.equal(readToolOutput(db, ref, 0)?.text, text);
});

test("a single tool output still cannot exceed 1 MiB", () => {
  assert.throws(
    () => prepareToolOutput({ ...input, text: "x".repeat(MIB + 1) }),
    /invalid tool output text/,
  );
});
