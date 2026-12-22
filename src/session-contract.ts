import {
  MAX_CWD_LENGTH,
  MAX_IDENTIFIER_LENGTH,
  MIB,
  SNAPSHOT,
} from "./constants.ts";

export type RecordValue = Record<string, unknown>;
export type Role = "user" | "assistant";
export type SessionMessage = {
  id: string;
  parentId: string | null;
  role: Role;
  at: string;
  text: string;
};
export type IndexSnapshot = {
  version: typeof SNAPSHOT.version;
  harness: string;
  sessionId: string;
  messages: SessionMessage[];
};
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

export function object(value: unknown): RecordValue {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("expected an object");
  return value as RecordValue;
}

export function identifier(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length > MAX_IDENTIFIER_LENGTH ||
    !/^[A-Za-z0-9_.:@-]+$/.test(value)
  )
    throw new Error("invalid identifier");
  return value;
}

export function timestamp(value: unknown): string {
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value)))
    throw new Error("invalid timestamp");
  return new Date(value).toISOString();
}

export function parseSnapshot(input: unknown): SessionSnapshot {
  const data = object(input);
  if (typeof data.cwd !== "string" || data.cwd.length > MAX_CWD_LENGTH)
    throw new Error("invalid v1 session envelope");
  return { ...parseIndexSnapshot(data), cwd: data.cwd };
}

export function parseIndexSnapshot(data: RecordValue): IndexSnapshot {
  if (data.version !== SNAPSHOT.version || !Array.isArray(data.messages))
    throw new Error("invalid v1 session envelope");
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
  return {
    version: SNAPSHOT.version,
    harness: identifier(data.harness),
    sessionId: identifier(data.sessionId),
    messages,
  };
}
