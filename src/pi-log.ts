import { constants } from "node:fs";
import { open } from "node:fs/promises";
import {
  MAX_INPUT,
  identifier,
  object,
  parseSnapshot,
} from "./session-contract.ts";
import type { SessionSnapshot } from "./session-contract.ts";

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

export function projectPiSession(
  header: unknown,
  entries: readonly unknown[],
): SessionSnapshot {
  const head = object(header);
  if (head.type !== "session" || (head.version !== 2 && head.version !== 3))
    throw new Error("unsupported Pi session format");
  const visible = new Map<string, string | null>();
  const messages: unknown[] = [];
  for (const value of entries) {
    const e = object(value);
    if (!Object.hasOwn(e, "id")) continue;
    const id = identifier(e.id);
    const parent = e.parentId === null ? null : identifier(e.parentId);
    if (visible.has(id) || (parent !== null && !visible.has(parent)))
      throw new Error("invalid Pi entry order");
    const parentId = parent === null ? null : (visible.get(parent) ?? null);
    let retained = false;
    if (e.type === "message") {
      const m = object(e.message);
      if (m.role === "user" || m.role === "assistant") {
        const text = visibleText(m.content);
        if (text.trim()) {
          messages.push({ id, parentId, role: m.role, at: e.timestamp, text });
          retained = true;
        }
      }
    }
    visible.set(id, retained ? id : parentId);
  }
  return parseSnapshot({
    version: 1,
    harness: "pi",
    sessionId: head.id,
    cwd: head.cwd,
    messages,
  });
}

export async function readPiSnapshot(file: string): Promise<SessionSnapshot> {
  const fd = await open(file, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const input = await fd.stat();
    if (!input.isFile() || input.size > MAX_INPUT)
      throw new Error("invalid or oversized session log");
    const buf = Buffer.alloc(input.size);
    let bytesRead = 0;
    while (bytesRead < buf.length) {
      const result = await fd.read(
        buf,
        bytesRead,
        buf.length - bytesRead,
        bytesRead,
      );
      if (!result.bytesRead) break;
      bytesRead += result.bytesRead;
    }
    const after = await fd.stat();
    if (
      bytesRead !== input.size ||
      input.size !== after.size ||
      input.mtimeMs !== after.mtimeMs
    )
      throw new Error("session log changed while reading; retry");
    const lines = buf
      .toString("utf8")
      .split("\n")
      .filter((line) => line.trim());
    const [header, ...entries] = lines;
    if (!header) throw new Error("empty session log");
    return projectPiSession(
      JSON.parse(header),
      entries.map((line) => JSON.parse(line)),
    );
  } finally {
    await fd.close();
  }
}
