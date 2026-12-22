import { constants } from "node:fs";
import { type FileHandle, open } from "node:fs/promises";
import { codexHeader, codexProjection } from "./codex-log.ts";
import { KIB, MAX_CWD_LENGTH, MIB, SNAPSHOT, TRANSCRIPT } from "./constants.ts";
import {
  checkSnapshotMessageCount,
  checkSnapshotTextSize,
  type SessionSnapshot,
  identifier,
  object,
  parseSnapshot,
} from "./session-contract.ts";

const flags = constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW;

export type TranscriptHarness = (typeof TRANSCRIPT.harnesses)[number];
export type TranscriptHeader = { sessionId: string; cwd: string };
type PiStyleHarness = Exclude<TranscriptHarness, "codex">;

function piStyleHeader(value: unknown): TranscriptHeader | null {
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

function piStyleProjection(harness: PiStyleHarness, head: TranscriptHeader) {
  const visible = new Map<string, string | null>();
  const messages: unknown[] = [];
  let entryCount = 0;
  let bytes = 0;
  return {
    add(value: unknown) {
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
      if (e.type === "message") {
        const m = object(e.message);
        // OMP can use the user role for tool feedback or generated input as well.
        const visibleUser =
          m.role === "user" &&
          (harness === "pi" ||
            m.attribution === undefined ||
            m.attribution === "user");
        if (visibleUser || m.role === "assistant") {
          const text = visibleText(m.content);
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
          }
        }
      }
      visible.set(id, retained ? id : parentId);
    },
    finish() {
      return parseSnapshot({
        version: SNAPSHOT.version,
        harness,
        ...head,
        messages,
      });
    },
  };
}

export function projectOmpSession(
  value: unknown,
  entries: readonly unknown[],
): SessionSnapshot {
  const head = piStyleHeader(value);
  if (!head) throw new Error("unsupported session format");
  const project = piStyleProjection("omp", head);
  for (const entry of entries) project.add(entry);
  return project.finish();
}

async function* lines(fd: FileHandle, size: number) {
  let offset = 0;
  let parts: Buffer[] = [];
  let bytes = 0;
  let first = true;
  while (offset < size) {
    const chunk = Buffer.allocUnsafe(
      Math.min(TRANSCRIPT.readChunkBytes, size - offset),
    );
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
        const line = Buffer.concat(parts, bytes).toString("utf8");
        parts = [];
        bytes = 0;
        if (line.trim()) {
          yield line;
          first = false;
        }
      }
      start = end + 1;
    }
  }
  if (bytes) {
    const line = Buffer.concat(parts, bytes).toString("utf8");
    if (line.trim()) yield line;
  }
}

async function readHeader(
  records: AsyncGenerator<string>,
  harness: TranscriptHarness,
) {
  let row = await records.next();
  if (row.done) throw new Error("missing session header");
  let value = object(JSON.parse(row.value));
  // OMP stores the title in a mutable pre-header slot, not a conversation entry.
  if (harness === "omp" && value.type === "title") {
    if (value.v !== 1 || typeof value.pad !== "string")
      throw new Error("invalid OMP title slot");
    row = await records.next();
    if (row.done || Buffer.byteLength(row.value) > TRANSCRIPT.maxHeaderBytes)
      throw new Error("missing or oversized OMP session header");
    value = object(JSON.parse(row.value));
    if (value.type !== "session") throw new Error("invalid OMP session header");
  }
  if (harness === "codex") {
    const head = codexHeader(value);
    return head && { head, project: () => codexProjection(head) };
  }
  const head = piStyleHeader(value);
  return head && { head, project: () => piStyleProjection(harness, head) };
}

export async function readTranscriptHeader(
  harness: TranscriptHarness,
  file: string,
): Promise<TranscriptHeader | null> {
  const fd = await open(file, flags);
  try {
    const stat = await fd.stat();
    if (!stat.isFile()) throw new Error("invalid session log");
    const records = lines(
      fd,
      Math.min(
        stat.size,
        (harness === "omp" ? 2 : 1) * (TRANSCRIPT.maxHeaderBytes + 1),
      ),
    );
    try {
      const result = await readHeader(records, harness);
      if (!result) return null;
      const { sessionId, cwd } = result.head;
      return { sessionId, cwd };
    } finally {
      await records.return(undefined);
    }
  } finally {
    await fd.close();
  }
}

export async function readTranscriptSnapshot(
  harness: TranscriptHarness,
  file: string,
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
    const decoder = await readHeader(records, harness);
    if (!decoder) throw new Error("unsupported session format");
    const project = decoder.project();
    let record = 0;
    for await (const line of records) {
      if (++record > TRANSCRIPT.maxEntries)
        throw new Error("too many session entries");
      project.add(JSON.parse(line), record);
    }
    const after = await fd.stat({ bigint: true });
    if (
      input.size !== after.size ||
      input.mtimeNs !== after.mtimeNs ||
      input.ctimeNs !== after.ctimeNs
    )
      throw new Error("session log changed while reading; retry");
    return project.finish();
  } finally {
    await fd.close();
  }
}
