import { MAX_CWD_LENGTH, MIB, SNAPSHOT } from "./constants.ts";
import { identifier, object, timestamp } from "./session-values.ts";
import { parseToolTimeline, type ToolTimeline } from "./timeline-contract.ts";

export { identifier, object, timestamp } from "./session-values.ts";

type RecordValue = Record<string, unknown>;
export type Role = "user" | "assistant";
export type SessionMessage = {
  id: string;
  parentId: string | null;
  role: Role;
  at: string;
  text: string;
};
export type IndexSnapshot = { sessionId: string; messages: SessionMessage[] } & (
  | { version: typeof SNAPSHOT.version; toolTimeline?: never }
  | { version: typeof SNAPSHOT.timelineVersion; toolTimeline: ToolTimeline }
);
export type SessionSnapshot = IndexSnapshot & { cwd: string };

export function checkSnapshotTextSize(bytes: number): void {
  if (bytes > SNAPSHOT.maxTextBytes)
    throw new Error(
      `searchable session text exceeds ${SNAPSHOT.maxTextBytes / MIB} MiB`,
    );
}

export function checkSnapshotMessageCount(count: number): void {
  if (count > SNAPSHOT.maxMessages)
    throw new Error(
      `too many searchable session messages (limit: ${SNAPSHOT.maxMessages})`,
    );
}

export function parseSnapshot(input: unknown): SessionSnapshot {
  const data = object(input);
  if (typeof data.cwd !== "string" || data.cwd.length > MAX_CWD_LENGTH)
    throw new Error("invalid session envelope cwd");
  return { ...parseIndexSnapshot(data), cwd: data.cwd };
}

export function parseIndexSnapshot(data: RecordValue): IndexSnapshot {
  if ((data.version !== SNAPSHOT.version && data.version !== SNAPSHOT.timelineVersion) || !Array.isArray(data.messages))
    throw new Error(`invalid v${SNAPSHOT.version}/v${SNAPSHOT.timelineVersion} session envelope`);
  checkSnapshotMessageCount(data.messages.length);
  const seen = new Set<string>();
  let size = 0;
  const messages = data.messages.map((value): SessionMessage => {
    const m = object(value);
    const id = identifier(m.id);
    const parentId = m.parentId === null ? null : identifier(m.parentId);
    if (typeof m.text !== "string") throw new Error("invalid session text");
    size += Buffer.byteLength(m.text);
    checkSnapshotTextSize(size);
    if (
      seen.has(id) ||
      (parentId !== null && !seen.has(parentId)) ||
      (m.role !== "user" && m.role !== "assistant")
    )
      throw new Error("invalid session message or parent order");
    seen.add(id);
    return { id, parentId, role: m.role, at: timestamp(m.at), text: m.text };
  });
  const base = { sessionId: identifier(data.sessionId), messages };
  return data.version === SNAPSHOT.timelineVersion
    ? { ...base, version: data.version, toolTimeline: parseToolTimeline(data.toolTimeline, messages) }
    : { ...base, version: data.version };
}
