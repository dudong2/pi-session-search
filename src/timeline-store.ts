import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { Scope } from "./projects.ts";
import { redact, redactWithOffsets } from "./redaction.ts";
import { TOOL_TIMELINE_TABLES_SQL } from "./scope-schema.ts";
import type { SessionMessage } from "./session-contract.ts";
import type { ToolCall, ToolTimeline } from "./timeline-contract.ts";

export function hasTable(db: DatabaseSync, table: string) {
  return (
    db
      .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?")
      .get(table) !== undefined
  );
}

export function hasStoredTimeline(db: DatabaseSync, sessionId: string) {
  return (
    hasTable(db, "tool_timelines") &&
    db
      .prepare("SELECT 1 FROM tool_timelines WHERE session_id=?")
      .get(sessionId) !== undefined
  );
}

export function redactSnapshotContent(
  messages: SessionMessage[],
  input?: ToolTimeline,
) {
  const byMessage = new Map<string, ToolCall[]>();
  const timeline = input && {
    truncated: input.truncated,
    entries: input.entries.map((entry) => {
      const events = entry.events.map((e) => ({ ...e }));
      const calls = events.filter((e): e is ToolCall => e.kind === "call");
      if (calls.length) byMessage.set(entry.entryId, calls);
      return { ...entry, events };
    }),
  };
  return {
    timeline,
    messages: messages.map((m) => {
      const calls = byMessage.get(m.id);
      if (!calls) return { ...m, text: redact(m.text) };
      const offsets = calls.map((c) => c.textOffset);
      const text = redactWithOffsets(m.text, offsets);
      calls.forEach((call, i) => {
        call.textOffset = offsets[i] ?? 0;
      });
      return { ...m, text };
    }),
  };
}

// A receipt alone is not proof of ownership. The capture must belong to this
// scope, session, tool, and exact Pi call entry on the result's ancestry.
function verifyReferences(
  db: DatabaseSync,
  scope: Scope,
  sessionId: string,
  timeline: ToolTimeline,
) {
  if (
    !timeline.entries.some((e) =>
      e.events.some(
        (v) =>
          v.kind === "result" &&
          (v.output.storage === "reference" ||
            (v.output.storage === "truncated" && v.callEntryId)),
      ),
    )
  )
    return;
  const assignment = hasTable(db, "tool_output_results")
    ? `AND NOT EXISTS (
        SELECT 1 FROM tool_output_results r WHERE r.output_id=o.id
        AND (r.session_id<>o.session_id OR r.result_entry_id<>?)
      )`
    : "AND ? IS NOT NULL";
  const captures = `
    SELECT o.id FROM tool_output_calls c JOIN tool_outputs o ON o.id=c.output_id
    WHERE c.call_entry_id=? AND c.tool_call_id=? AND o.session_id=? AND o.tool=? AND o.is_error=? ${assignment}`;
  const linked = hasTable(db, "tool_output_calls");
  const byRef = linked ? db.prepare(`${captures} AND o.id=?`) : undefined;
  const byBody = linked
    ? db.prepare(`${captures} AND o.body=? LIMIT 2`)
    : undefined;
  for (const entry of timeline.entries) {
    for (const event of entry.events) {
      if (event.kind !== "result") continue;
      const output = event.output;
      const call = event.callEntryId
        ? ([
            event.callEntryId,
            event.toolCallId,
            sessionId,
            event.tool,
            Number(event.isError),
          ] as const)
        : undefined;
      if (output.storage === "reference") {
        const { outputRef, preview } = output;
        if (
          outputRef.project !== scope.project ||
          outputRef.scope !== scope.scope ||
          !call ||
          !byRef?.get(...call, entry.entryId, outputRef.id)
        ) {
          event.output = {
            storage: "unavailable",
            ...(preview ? { preview } : {}),
          };
        }
      } else if (call && output.storage === "truncated" && output.preview) {
        // Legacy snapshots can omit the receipt. Don't attach a capture based
        // on the call alone: sibling result entries may have different text.
        const found = byBody?.all(...call, entry.entryId, output.preview);
        const id = found?.length === 1 && found[0]?.id;
        if (typeof id === "string") {
          event.output = {
            storage: "reference",
            outputRef: { ...scope, id },
            ...(output.preview ? { preview: output.preview } : {}),
          };
        }
      }
    }
  }
}

export function writeTimeline(
  db: DatabaseSync,
  scope: Scope,
  sessionId: string,
  publicDigest: string,
  timeline: ToolTimeline,
) {
  verifyReferences(db, scope, sessionId, timeline);
  const digest = createHash("sha256")
    .update(JSON.stringify(timeline))
    .digest("hex");
  db.exec(TOOL_TIMELINE_TABLES_SQL);
  const previous = db
    .prepare(
      "SELECT digest, public_digest FROM tool_timelines WHERE session_id=?",
    )
    .get(sessionId);
  if (previous?.digest === digest && previous.public_digest === publicDigest)
    return false;
  db.prepare(`
    INSERT INTO tool_timelines(session_id,digest,public_digest,truncated) VALUES (?,?,?,?)
    ON CONFLICT(session_id) DO UPDATE SET digest=excluded.digest,public_digest=excluded.public_digest,truncated=excluded.truncated
  `).run(sessionId, digest, publicDigest, Number(timeline.truncated));
  if (previous?.digest === digest) return true;
  const existing = new Map(
    db
      .prepare(
        "SELECT entry_id,parent_id,at,events FROM tool_timeline_entries WHERE session_id=?",
      )
      .all(sessionId)
      .map((row) => [String(row.entry_id), row]),
  );
  const upsert = db.prepare(`
    INSERT INTO tool_timeline_entries(session_id,entry_id,parent_id,at,events) VALUES (?,?,?,?,?)
    ON CONFLICT(session_id,entry_id) DO UPDATE SET parent_id=excluded.parent_id,at=excluded.at,events=excluded.events
  `);
  for (const e of timeline.entries) {
    const events = JSON.stringify(e.events);
    const current = existing.get(e.entryId);
    existing.delete(e.entryId);
    if (
      current?.parent_id === e.parentId &&
      current.at === e.at &&
      current.events === events
    )
      continue;
    upsert.run(sessionId, e.entryId, e.parentId, e.at, events);
  }
  if (existing.size) {
    const remove = db.prepare(
      "DELETE FROM tool_timeline_entries WHERE session_id=? AND entry_id=?",
    );
    for (const id of existing.keys()) remove.run(sessionId, id);
  }
  return true;
}
