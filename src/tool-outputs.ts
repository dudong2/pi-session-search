import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { QUERY, TOOL_OUTPUT } from "./constants.ts";
import { type Scope, transaction } from "./projects.ts";
import { redact } from "./redaction.ts";
import { TOOL_OUTPUT_CALL_TABLE_SQL, TOOL_OUTPUT_TABLE_SQL } from "./scope-schema.ts";
import { identifier, object, toolCallIdentifier } from "./session-values.ts";

export type OutputRef = Scope & { id: string };

export function isLargeToolOutput(
  text: string,
  bytes = Buffer.byteLength(text),
) {
  return (
    bytes > TOOL_OUTPUT.captureBytes ||
    text.split("\n", TOOL_OUTPUT.captureLines + 1).length >
      TOOL_OUTPUT.captureLines
  );
}

export function prepareToolOutput(input: {
  sessionId: unknown;
  tool: unknown;
  text: unknown;
  isError?: unknown;
  call?: unknown;
}) {
  const { text, isError = false } = input;
  if (
    typeof text !== "string" ||
    !text ||
    text.includes("\0") ||
    Buffer.byteLength(text) > TOOL_OUTPUT.maxBytes
  )
    throw new Error("invalid tool output text");
  if (typeof isError !== "boolean")
    throw new Error("invalid tool output error flag");
  const call = input.call === undefined ? undefined : object(input.call);
  return {
    sessionId: identifier(input.sessionId),
    tool: identifier(input.tool),
    text: redact(text),
    isError,
    ...(call ? { call: { entryId: identifier(call.entryId), toolCallId: toolCallIdentifier(call.toolCallId) } } : {}),
  };
}

export function writeToolOutput(
  db: DatabaseSync,
  location: Scope,
  output: ReturnType<typeof prepareToolOutput>,
) {
  const id = transaction(db, () => {
    db.exec(TOOL_OUTPUT_TABLE_SQL);
    if (output.call) db.exec(TOOL_OUTPUT_CALL_TABLE_SQL);
    return insertToolOutput(db, output);
  });
  return { ...location, id };
}

// The caller owns the transaction and provisioned tables.
export function insertToolOutput(
  db: DatabaseSync,
  output: ReturnType<typeof prepareToolOutput>,
  at = new Date().toISOString(),
) {
  const bytes = Buffer.byteLength(output.text);
  if (bytes > TOOL_OUTPUT.maxBytes)
    throw new Error("tool output exceeds the storage limit");
  const id = randomUUID();
  db.prepare(`
    INSERT INTO tool_outputs (id, session_id, tool, at, body, bytes, is_error)
    VALUES (?,?,?,?,?,?,?)
  `).run(id, output.sessionId, output.tool, at, output.text, bytes, Number(output.isError));
  if (output.call) {
    db.prepare("INSERT INTO tool_output_calls (output_id, call_entry_id, tool_call_id) VALUES (?,?,?)")
      .run(id, output.call.entryId, output.call.toolCallId);
  }
  return id;
}

function hasOutputTable(db: DatabaseSync) {
  return (
    db
      .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='tool_outputs'")
      .get() !== undefined
  );
}

export function readToolOutput(
  db: DatabaseSync,
  ref: OutputRef,
  offset: number,
) {
  if (!hasOutputTable(db)) return;
  const row = db
    .prepare(`
    SELECT session_id, tool, is_error, at, length(body) AS total, substr(body, ?, ?) AS text
    FROM tool_outputs WHERE id=?
  `)
    .get(offset + 1, QUERY.maxContextTextLength, ref.id);
  if (!row) return;
  const next = offset + QUERY.maxContextTextLength;
  return {
    outputRef: ref,
    sessionId: row.session_id,
    tool: row.tool,
    isError: row.is_error === 1,
    at: row.at,
    text: row.text,
    offset,
    nextOffset: next < Number(row.total) ? next : null,
  };
}

export function searchToolOutputs(
  db: DatabaseSync,
  location: Scope,
  text: string,
  limit: number,
) {
  if (!hasOutputTable(db)) return [];
  return db
    .prepare(`
    SELECT id, session_id, tool, is_error, at,
      substr(body, max(1, instr(lower(body), lower(?)) - ?), ?) AS excerpt
    FROM tool_outputs
    WHERE instr(lower(body), lower(?)) > 0 OR instr(lower(tool), lower(?)) > 0
    ORDER BY at DESC, rowid DESC LIMIT ?
  `)
    .all(text, QUERY.excerptLead, QUERY.excerptLength, text, text, limit)
    .map((row) => ({
      outputRef: { ...location, id: String(row.id) },
      sessionId: row.session_id,
      tool: row.tool,
      isError: row.is_error === 1,
      at: String(row.at),
      excerpt: row.excerpt,
    }));
}
