import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { QUERY, TOOL_OUTPUT } from "./constants.ts";
import { type Scope, transaction } from "./projects.ts";
import { redact } from "./redaction.ts";
import { TOOL_OUTPUT_TABLE_SQL } from "./scope-schema.ts";
import { identifier } from "./session-contract.ts";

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
  return {
    sessionId: identifier(input.sessionId),
    tool: identifier(input.tool),
    text: redact(text),
    isError,
  };
}

function expirationCutoff() {
  return new Date(Date.now() - TOOL_OUTPUT.retentionMs).toISOString();
}

export function writeToolOutput(
  db: DatabaseSync,
  location: Scope,
  output: ReturnType<typeof prepareToolOutput>,
) {
  const bytes = Buffer.byteLength(output.text);
  if (bytes > TOOL_OUTPUT.maxBytes)
    throw new Error("tool output exceeds the storage limit");
  const id = randomUUID();
  transaction(db, () => {
    db.exec(TOOL_OUTPUT_TABLE_SQL);
    db.prepare("DELETE FROM tool_outputs WHERE at < ?").run(expirationCutoff());
    db.prepare(`
      INSERT INTO tool_outputs (id, session_id, tool, at, body, bytes, is_error)
      VALUES (?,?,?,?,?,?,?)
    `).run(
      id,
      output.sessionId,
      output.tool,
      new Date().toISOString(),
      output.text,
      bytes,
      Number(output.isError),
    );
    db.prepare(`
      DELETE FROM tool_outputs WHERE rowid IN (
        SELECT rowid FROM (
          SELECT rowid, SUM(bytes) OVER (ORDER BY rowid DESC) AS total
          FROM tool_outputs
        ) WHERE total > ?
      )
    `).run(TOOL_OUTPUT.maxScopeBytes);
  });
  return { ...location, id };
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
    FROM tool_outputs WHERE id=? AND at >= ?
  `)
    .get(offset + 1, QUERY.maxContextTextLength, ref.id, expirationCutoff());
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
    WHERE at >= ? AND (instr(lower(body), lower(?)) > 0 OR instr(lower(tool), lower(?)) > 0)
    ORDER BY at DESC, rowid DESC LIMIT ?
  `)
    .all(
      text,
      QUERY.excerptLead,
      QUERY.excerptLength,
      expirationCutoff(),
      text,
      text,
      limit,
    )
    .map((row) => ({
      outputRef: { ...location, id: String(row.id) },
      sessionId: row.session_id,
      tool: row.tool,
      isError: row.is_error === 1,
      at: String(row.at),
      excerpt: row.excerpt,
    }));
}
