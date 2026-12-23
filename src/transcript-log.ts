import { constants } from "node:fs";
import { type FileHandle, open } from "node:fs/promises";
import { KIB, MAX_CWD_LENGTH, MIB, SNAPSHOT, TOOL_TIMELINE, TRANSCRIPT } from "./constants.ts";
import {
  checkSnapshotMessageCount,
  checkSnapshotTextSize,
  type SessionSnapshot,
  identifier,
  object,
  parseSnapshot,
  timestamp,
} from "./session-contract.ts";
import { fitPayload, payloadBytes, type TimelineEntry, type ToolCall, type ToolEvent, visitToolResults } from "./timeline-contract.ts";
import { privateToolCall, readArchiveText, toolCallBlock, toolResultMessage } from "./transcript-tools.ts";

const flags = constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW;

export type TranscriptHeader = { sessionId: string; cwd: string };

type RecordLocation = { offset: number; bytes: number };
type TranscriptRow = RecordLocation & { text: string };
export type TranscriptBodies = {
  hasText(entryId: string): boolean;
  readText(entryId: string): Promise<string | undefined>;
};
export type TranscriptTimeline = Extract<SessionSnapshot, { version: 3 }>;
type TranscriptOptions = {
  includeTools?: boolean;
  archive?: (snapshot: TranscriptTimeline, bodies: TranscriptBodies) => Promise<void>;
};

function sessionHeader(value: unknown): TranscriptHeader | null {
  const h = object(value);
  if (h.type !== "session") return null;
  if (h.version !== 2 && h.version !== 3)
    throw new Error("unsupported session version");
  if (typeof h.cwd !== "string" || h.cwd.length > MAX_CWD_LENGTH)
    throw new Error("invalid session cwd");
  return { sessionId: identifier(h.id), cwd: h.cwd };
}

function visibleText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter(
      (block) =>
        block &&
        typeof block === "object" &&
        block.type === "text" &&
        typeof block.text === "string",
    )
    .map((block) => block.text)
    .join("\n");
}

function sessionProjection(head: TranscriptHeader, withTools: boolean, positions?: Map<string, RecordLocation>) {
  const visible = new Map<string, string | null>();
  const messages: unknown[] = [];
  const timelineParents = new Map<string, string | null>();
  const entries: TimelineEntry[] = [];
  const sensitive = new Set<ToolCall>();
  let entryCount = 0;
  let bytes = 0;
  let eventCount = 0;
  let budget: number = TOOL_TIMELINE.sessionBytes;
  const takeEvent = () => {
    if (++eventCount > TOOL_TIMELINE.maxEvents) throw new Error("too many tool timeline events");
  };
  return {
    add(value: unknown, location: RecordLocation) {
      if (++entryCount > TRANSCRIPT.maxEntries)
        throw new Error("too many session entries");
      const e = object(value);
      if (!Object.hasOwn(e, "id")) return;
      const id = identifier(e.id);
      const parent = e.parentId === null ? null : identifier(e.parentId);
      if (visible.has(id) || (parent !== null && !visible.has(parent)))
        throw new Error("invalid session entry order");
      const parentId = parent === null ? null : (visible.get(parent) ?? null);
      let retained = false;
      const events: ToolEvent[] = [];
      if (e.type === "message") {
        const m = object(e.message);
        if (m.role === "user" || m.role === "assistant") {
          const text = visibleText(m.content);
          if (withTools && m.role === "assistant" && Array.isArray(m.content)) {
            let offset = 0;
            let textBlocks = 0;
            for (const [blockIndex, block] of m.content.entries()) {
              if (!block || typeof block !== "object") continue;
              if (block.type === "text" && typeof block.text === "string") {
                offset += block.text.length + (textBlocks++ ? 1 : 0);
              } else {
                const call = toolCallBlock(block, blockIndex, offset, head.cwd);
                if (!call) continue;
                takeEvent();
                if (privateToolCall(block)) sensitive.add(call);
                events.push(call);
              }
            }
          }
          if (text.trim()) {
            bytes += Buffer.byteLength(text);
            checkSnapshotTextSize(bytes);
            checkSnapshotMessageCount(messages.length + 1);
            messages.push({
              id,
              parentId,
              role: m.role,
              at: e.timestamp,
              text,
            });
            retained = true;
          } else {
            for (const event of events) if (event.kind === "call") event.textOffset = 0;
          }
        } else if (withTools && m.role === "toolResult") {
          const result = toolResultMessage(m, positions !== undefined);
          if (result) {
            takeEvent();
            if (result.readBody) positions?.set(id, { offset: location.offset, bytes: location.bytes });
            result.event.output = fitPayload(result.event.output, budget);
            budget -= payloadBytes(result.event.output);
            events.push(result.event);
          }
        }
      }
      visible.set(id, retained ? id : parentId);
      if (withTools) {
        const timelineParent = parent === null ? null : timelineParents.get(parent) ?? null;
        const include = retained || events.length > 0;
        if (include) entries.push({ entryId: id, parentId: timelineParent, at: timestamp(e.timestamp), events });
        timelineParents.set(id, include ? id : timelineParent);
      }
    },
    finish() {
      if (withTools) {
        visitToolResults(entries, (result, call) => {
          if (call && sensitive.has(call.event)) result.output = { storage: "omitted" };
        });
        return parseSnapshot({ version: SNAPSHOT.timelineVersion, ...head, messages, toolTimeline: { entries, truncated: false } });
      }
      return parseSnapshot({ version: SNAPSHOT.version, ...head, messages });
    },
  };
}

async function* lines(fd: FileHandle, size: number): AsyncGenerator<TranscriptRow> {
  let offset = 0;
  let recordStart = 0;
  let parts: Buffer[] = [];
  let bytes = 0;
  let first = true;
  while (offset < size) {
    const chunk = Buffer.allocUnsafe(
      Math.min(TRANSCRIPT.readChunkBytes, size - offset),
    );
    const chunkStart = offset;
    const { bytesRead } = await fd.read(chunk, 0, chunk.length, offset);
    if (!bytesRead) throw new Error("session log changed while reading; retry");
    offset += bytesRead;
    let start = 0;
    while (start < bytesRead) {
      const newline = chunk.indexOf(10, start);
      const end = newline >= start && newline < bytesRead ? newline : bytesRead;
      bytes += end - start;
      if (
        bytes > (first ? TRANSCRIPT.maxHeaderBytes : TRANSCRIPT.maxRecordBytes)
      )
        throw new Error(
          first
            ? `session header exceeds ${TRANSCRIPT.maxHeaderBytes / KIB} KiB`
            : `session record exceeds ${TRANSCRIPT.maxRecordBytes / MIB} MiB`,
        );
      if (end > start) parts.push(chunk.subarray(start, end));
      if (end < bytesRead) {
        const text = Buffer.concat(parts, bytes).toString("utf8");
        if (text.trim()) {
          yield { text, offset: recordStart, bytes };
          first = false;
        }
        parts = [];
        bytes = 0;
        recordStart = chunkStart + end + 1;
      }
      start = end + 1;
    }
  }
  if (bytes) {
    const text = Buffer.concat(parts, bytes).toString("utf8");
    if (text.trim()) yield { text, offset: recordStart, bytes };
  }
}

async function readHeader(records: AsyncGenerator<TranscriptRow>) {
  const row = await records.next();
  if (row.done) throw new Error("missing session header");
  return sessionHeader(JSON.parse(row.value.text));
}

export async function readTranscriptHeader(
  file: string,
): Promise<TranscriptHeader | null> {
  const fd = await open(file, flags);
  try {
    const stat = await fd.stat();
    if (!stat.isFile()) throw new Error("invalid session log");
    const records = lines(fd, Math.min(stat.size, TRANSCRIPT.maxHeaderBytes + 1));
    try {
      return await readHeader(records);
    } finally {
      await records.return(undefined);
    }
  } finally {
    await fd.close();
  }
}

export async function readTranscriptSnapshot(
  file: string,
  options: TranscriptOptions = {},
): Promise<SessionSnapshot> {
  const fd = await open(file, flags);
  try {
    const input = await fd.stat({ bigint: true });
    if (!input.isFile()) throw new Error("session log is not a regular file");
    if (input.size > TRANSCRIPT.maxLogBytes)
      throw new Error(
        `raw session log exceeds ${TRANSCRIPT.maxLogBytes / MIB} MiB`,
      );
    // Raw tool results can make a log much larger than its searchable text.
    const records = lines(fd, Number(input.size));
    const head = await readHeader(records);
    if (!head) throw new Error("unsupported session format");
    const positions = options.archive && options.includeTools ? new Map<string, RecordLocation>() : undefined;
    const project = sessionProjection(head, options.includeTools === true, positions);
    for await (const row of records) project.add(JSON.parse(row.text), row);
    const checkUnchanged = async () => {
      const after = await fd.stat({ bigint: true });
      if (input.size !== after.size || input.mtimeNs !== after.mtimeNs || input.ctimeNs !== after.ctimeNs)
        throw new Error("session log changed while reading; retry");
    };
    await checkUnchanged();
    const snapshot = project.finish();
    if (positions && snapshot.version === SNAPSHOT.timelineVersion && options.archive) {
      for (const entry of snapshot.toolTimeline.entries) {
        if (entry.events.some((e) => e.kind === "result" && (!e.callEntryId || e.output.storage === "omitted")))
          positions.delete(entry.entryId);
      }
      // Positions are cheap to keep. Only seek back and redact bodies the
      // archive doesn't already have, rather than transporting every result
      // again on each completed turn.
      await options.archive(snapshot, {
        hasText: (id) => positions.has(id),
        async readText(id) {
          const position = positions.get(id);
          if (!position) return;
          const buffer = Buffer.allocUnsafe(position.bytes);
          let read = 0;
          while (read < buffer.length) {
            const { bytesRead } = await fd.read(buffer, read, buffer.length - read, position.offset + read);
            if (!bytesRead) throw new Error("session log changed while reading; retry");
            read += bytesRead;
          }
          await checkUnchanged();
          const entry = object(JSON.parse(buffer.toString("utf8")));
          if (entry.id !== id || entry.type !== "message") throw new Error("session log changed while reading; retry");
          return readArchiveText(object(entry.message));
        },
      });
      await checkUnchanged();
    }
    return snapshot;
  } finally {
    await fd.close();
  }
}
