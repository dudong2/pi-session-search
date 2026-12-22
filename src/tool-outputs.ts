import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { QUERY, TOOL_OUTPUT } from "./constants.ts";
import { type Scope, transaction } from "./projects.ts";
import { redact } from "./redaction.ts";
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
  harness?: unknown;
  isError?: unknown;
}) {
  const { text, harness = "pi", isError = false } = input;
  if (
    typeof text !== "string" ||
    !text ||
    text.includes("\0") ||
    Buffer.byteLength(text) > TOOL_OUTPUT.maxBytes
  )
    throw new Error("invalid tool output text");
  if ((harness !== "pi" && harness !== "omp") || typeof isError !== "boolean")
    throw new Error("invalid tool output source");
  return {
    sessionId: identifier(input.sessionId),
    tool: identifier(input.tool),
    text: redact(text),
    harness,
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
    db.exec(`
      CREATE TABLE IF NOT EXISTS tool_outputs (
        id TEXT NOT NULL UNIQUE, session_id TEXT NOT NULL, tool TEXT NOT NULL,
        at TEXT NOT NULL, body TEXT NOT NULL, bytes INTEGER NOT NULL,
        harness TEXT NOT NULL DEFAULT 'pi', is_error INTEGER NOT NULL DEFAULT 0
      );
    `);
    const columns = outputColumns(db);
    if (!columns.has("harness"))
      db.exec(
        "ALTER TABLE tool_outputs ADD COLUMN harness TEXT NOT NULL DEFAULT 'pi'",
      );
    if (!columns.has("is_error"))
      db.exec(
        "ALTER TABLE tool_outputs ADD COLUMN is_error INTEGER NOT NULL DEFAULT 0",
      );
    db.prepare("DELETE FROM tool_outputs WHERE at < ?").run(expirationCutoff());
    db.prepare(`
      INSERT INTO tool_outputs (id, session_id, tool, at, body, bytes, harness, is_error)
      VALUES (?,?,?,?,?,?,?,?)
    `).run(
      id,
      output.sessionId,
      output.tool,
      new Date().toISOString(),
      output.text,
      bytes,
      output.harness,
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

function outputColumns(db: DatabaseSync) {
  return new Set(
    db
      .prepare("PRAGMA table_info(tool_outputs)")
      .all()
      .map(({ name }) => name),
  );
}

function outputSource(db: DatabaseSync) {
  const columns = outputColumns(db);
  if (!columns.size) return;
  const harness = columns.has("harness") ? "harness" : "'pi' AS harness";
  const isError = columns.has("is_error") ? "is_error" : "0 AS is_error";
  return `${harness}, ${isError}`;
}

export function readToolOutput(
  db: DatabaseSync,
  ref: OutputRef,
  offset: number,
) {
  const source = outputSource(db);
  if (!source) return;
  const row = db
    .prepare(`
    SELECT session_id, tool, ${source}, at, length(body) AS total, substr(body, ?, ?) AS text
    FROM tool_outputs WHERE id=? AND at >= ?
  `)
    .get(offset + 1, QUERY.maxContextTextLength, ref.id, expirationCutoff());
  if (!row) return;
  const next = offset + QUERY.maxContextTextLength;
  return {
    outputRef: ref,
    sessionId: row.session_id,
    tool: row.tool,
    harness: row.harness,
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
  const source = outputSource(db);
  if (!source) return [];
  return db
    .prepare(`
    SELECT id, session_id, tool, ${source}, at,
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
      harness: row.harness,
      isError: row.is_error === 1,
      at: String(row.at),
      excerpt: row.excerpt,
    }));
}
