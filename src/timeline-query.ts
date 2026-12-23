import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import { TOOL_TIMELINE } from "./constants.ts";
import {
  fitPayload,
  payloadBytes,
  previewText,
  textFitsInline,
  type ToolEvent,
  type ToolResult,
} from "./timeline-contract.ts";
import { hasTable } from "./timeline-store.ts";
import type { OutputRef } from "./tool-outputs.ts";

type Row = Record<string, SQLOutputValue>;
type DisplayEvent =
  | ToolEvent
  | (Omit<ToolResult, "output"> & {
      output: { storage: "reference"; outputRef: OutputRef; text: string };
    });

export function aroundToolTimeline(
  db: DatabaseSync,
  sessionId: string,
  messageIds: string[],
) {
  if (!hasTable(db, "tool_timelines")) return null;
  const header = db
    .prepare(`
    SELECT t.truncated FROM tool_timelines t JOIN sessions s USING (session_id)
    WHERE t.session_id=? AND t.public_digest=s.digest
  `)
    .get(sessionId);
  if (!header) return null;

  const select = `
    SELECT t.entry_id,t.parent_id,t.at,t.events,m.message_id FROM tool_timeline_entries t
    LEFT JOIN messages m ON m.session_id=t.session_id AND m.message_id=t.entry_id
    WHERE t.session_id=?`;
  const get = db.prepare(`${select} AND t.entry_id=?`);
  const children = db.prepare(`${select} AND t.parent_id=? LIMIT 2`);
  const lastId = messageIds.at(-1);
  if (!lastId) return null;
  const visible = new Set(messageIds);
  const path: Row[] = [];
  const last = get.get(sessionId, lastId);
  let current = last;
  let truncated = header.truncated === 1;
  let hasFork = false;
  // Anchor the backwards walk at a selected public message, never a sibling.
  // Include adjacent tool-only entries before the first public message as well.
  while (current) {
    if (
      typeof current.message_id === "string" &&
      !visible.has(current.message_id)
    )
      break;
    if (path.length >= TOOL_TIMELINE.queryEntries) {
      truncated = true;
      break;
    }
    path.push(current);
    current =
      typeof current.parent_id === "string"
        ? get.get(sessionId, current.parent_id)
        : undefined;
  }
  path.reverse();
  current = last;
  while (current && typeof current.entry_id === "string") {
    const next = children.all(sessionId, current.entry_id);
    if (next.length > 1) {
      hasFork = true;
      break;
    }
    const item = next[0];
    if (!item || item.message_id !== null) break;
    if (path.length >= TOOL_TIMELINE.queryEntries) {
      truncated = true;
      break;
    }
    path.push(item);
    current = item;
  }

  let eventCount = 0;
  let budget: number = TOOL_TIMELINE.queryBytes;
  const outcomes = new Map<string, "success" | "error">();
  const find = hasTable(db, "tool_outputs")
    ? db.prepare(
        "SELECT bytes, substr(body, 1, CASE WHEN bytes<=? THEN ? ELSE ? END) AS prefix FROM tool_outputs WHERE id=?",
      )
    : undefined;
  const entries = path.map((row) => {
    const events: DisplayEvent[] = [];
    for (const event of JSON.parse(String(row.events)) as ToolEvent[]) {
      if (eventCount++ >= TOOL_TIMELINE.queryEvents) {
        truncated = true;
        break;
      }
      if (event.kind === "result") {
        if (event.callEntryId)
          outcomes.set(
            JSON.stringify([event.callEntryId, event.toolCallId, event.tool]),
            event.isError ? "error" : "success",
          );
        const value = event.output;
        if (value.storage === "reference") {
          const saved = find?.get(
            TOOL_TIMELINE.inlineBytes,
            TOOL_TIMELINE.inlineBytes,
            TOOL_TIMELINE.previewBytes,
            value.outputRef.id,
          );
          if (typeof saved?.prefix === "string") {
            const small =
              Number(saved.bytes) <= TOOL_TIMELINE.inlineBytes &&
              textFitsInline(saved.prefix);
            const size = Buffer.byteLength(saved.prefix);
            if (small && size <= budget) {
              events.push({
                ...event,
                output: {
                  storage: "reference",
                  outputRef: value.outputRef,
                  text: saved.prefix,
                },
              });
              budget -= size;
            } else {
              const unbounded = previewText(saved.prefix);
              const preview = previewText(unbounded, budget);
              events.push({
                ...event,
                output: {
                  storage: "reference",
                  outputRef: value.outputRef,
                  ...(preview ? { preview } : {}),
                },
              });
              budget -= Buffer.byteLength(preview);
              if (small || preview !== unbounded) truncated = true;
            }
            continue;
          }
          event.output = {
            storage: "unavailable",
            ...(value.preview ? { preview: value.preview } : {}),
          };
        }
        const sized = fitPayload(event.output, budget);
        if (sized !== event.output) truncated = true;
        event.output = sized;
        budget -= payloadBytes(sized);
      }
      events.push(event);
    }
    return {
      entryId: String(row.entry_id),
      messageId: typeof row.message_id === "string" ? row.message_id : null,
      at: String(row.at),
      events,
    };
  });
  return {
    entries: entries.map((entry) => ({
      ...entry,
      events: entry.events.map((event) =>
        event.kind === "result"
          ? event
          : {
              ...event,
              outcome:
                outcomes.get(
                  JSON.stringify([entry.entryId, event.toolCallId, event.tool]),
                ) ?? "not-shown",
            },
      ),
    })),
    hasFork,
    truncated,
  };
}
