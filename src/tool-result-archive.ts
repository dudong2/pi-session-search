import type { DatabaseSync } from "node:sqlite";
import { MCP, TOOL_OUTPUT } from "./constants.ts";
import { parseScope, type Scope, transaction } from "./projects.ts";
import {
  TOOL_OUTPUT_CALL_TABLE_SQL,
  TOOL_OUTPUT_RESULTS_SQL,
  TOOL_OUTPUT_TABLE_SQL,
} from "./scope-schema.ts";
import {
  identifier,
  object,
  timestamp,
  toolCallIdentifier,
} from "./session-values.ts";
import {
  insertToolOutput,
  type OutputRef,
  prepareToolOutput,
} from "./tool-outputs.ts";

export type ArchiveResult = {
  entryId: string;
  callEntryId: string;
  toolCallId: string;
  tool: string;
  isError: boolean;
  at: string;
  outputRef?: OutputRef;
  text?: string;
};
export type ArchivedResult = { entryId: string; outputRef: OutputRef };

export function prepareArchiveBatch(sessionId: unknown, input: unknown) {
  const id = identifier(sessionId);
  if (!Array.isArray(input) || input.length > TOOL_OUTPUT.archiveBatchEntries)
    throw new Error("invalid tool result archive batch size");
  const seen = new Set<string>();
  let bytes = 0;
  const results = input.map((value): ArchiveResult => {
    const r = object(value);
    const entryId = identifier(r.entryId);
    const tool = identifier(r.tool);
    if (
      seen.has(entryId) ||
      tool === MCP.tools.query ||
      typeof r.isError !== "boolean"
    )
      throw new Error("invalid tool result archive entry");
    seen.add(entryId);
    let text: string | undefined;
    if (r.text !== undefined) {
      if (typeof r.text !== "string")
        throw new Error("invalid tool result archive text");
      bytes += Buffer.byteLength(r.text);
      if (bytes > TOOL_OUTPUT.archiveBatchBytes)
        throw new Error("tool result archive batch exceeds byte limit");
      text = prepareToolOutput({ sessionId: id, tool, text: r.text }).text;
    }
    const ref = r.outputRef === undefined ? undefined : object(r.outputRef);
    return {
      entryId,
      callEntryId: identifier(r.callEntryId),
      toolCallId: toolCallIdentifier(r.toolCallId),
      tool,
      isError: r.isError,
      at: timestamp(r.at),
      ...(ref
        ? { outputRef: { ...parseScope(ref), id: identifier(ref.id) } }
        : {}),
      ...(text === undefined ? {} : { text }),
    };
  });
  return {
    sessionId: id,
    results,
    write: results.some(
      (r) => r.outputRef !== undefined || r.text !== undefined,
    ),
  };
}

export function archiveToolResults(
  db: DatabaseSync,
  scope: Scope,
  batch: ReturnType<typeof prepareArchiveBatch>,
): ArchivedResult[] {
  const { sessionId, results, write } = batch;
  const run = () => {
    if (write)
      db.exec(
        `${TOOL_OUTPUT_TABLE_SQL}${TOOL_OUTPUT_CALL_TABLE_SQL}${TOOL_OUTPUT_RESULTS_SQL}`,
      );
    else if (
      !db
        .prepare(
          "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='tool_output_results'",
        )
        .get()
    )
      return [];
    const existing = db.prepare(`
      SELECT o.id, o.tool, o.is_error, c.call_entry_id, c.tool_call_id
      FROM tool_output_results r JOIN tool_outputs o ON o.id=r.output_id
      JOIN tool_output_calls c ON c.output_id=o.id
      WHERE r.session_id=? AND r.result_entry_id=?
    `);
    const unused = `
      SELECT o.id FROM tool_output_calls c JOIN tool_outputs o ON o.id=c.output_id
      WHERE c.call_entry_id=? AND c.tool_call_id=? AND o.session_id=? AND o.tool=? AND o.is_error=?
      AND NOT EXISTS (SELECT 1 FROM tool_output_results r WHERE r.output_id=o.id)`;
    const byRef = write ? db.prepare(`${unused} AND o.id=?`) : undefined;
    const byBody = write
      ? db.prepare(`${unused} AND o.body=? ORDER BY o.rowid LIMIT 1`)
      : undefined;
    const bind = write
      ? db.prepare(
          "INSERT INTO tool_output_results(session_id,result_entry_id,output_id) VALUES (?,?,?)",
        )
      : undefined;
    const archived: ArchivedResult[] = [];
    for (const r of results) {
      const row = existing.get(sessionId, r.entryId);
      if (row) {
        if (
          row.tool !== r.tool ||
          row.is_error !== Number(r.isError) ||
          row.call_entry_id !== r.callEntryId ||
          row.tool_call_id !== r.toolCallId
        )
          throw new Error(
            "tool result archive entry no longer matches its call",
          );
        archived.push({
          entryId: r.entryId,
          outputRef: { ...scope, id: String(row.id) },
        });
        continue;
      }
      if (!bind) continue;
      const call = [
        r.callEntryId,
        r.toolCallId,
        sessionId,
        r.tool,
        Number(r.isError),
      ] as const;
      const ref = r.outputRef;
      const verified =
        ref?.project === scope.project && ref.scope === scope.scope
          ? byRef?.get(...call, ref.id)?.id
          : undefined;
      let id = typeof verified === "string" ? verified : undefined;
      if (!id && r.text !== undefined) {
        // When Pi kept the visible text, only reuse a capture with the same
        // bytes. A sibling can contain a different result for this call.
        const captured = byBody?.get(...call, r.text)?.id;
        id =
          typeof captured === "string"
            ? captured
            : insertToolOutput(
                db,
                {
                  sessionId,
                  tool: r.tool,
                  isError: r.isError,
                  text: r.text,
                  call: { entryId: r.callEntryId, toolCallId: r.toolCallId },
                },
                r.at,
              );
      }
      if (id) {
        bind.run(sessionId, r.entryId, id);
        archived.push({ entryId: r.entryId, outputRef: { ...scope, id } });
      }
    }
    return archived;
  };
  return write ? transaction(db, run) : run();
}
