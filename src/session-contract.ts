export type RecordValue = Record<string, unknown>;
export type Role = "user" | "assistant";
export type SessionMessage = {
  id: string;
  parentId: string | null;
  role: Role;
  at: string;
  text: string;
};
export type SessionSnapshot = {
  version: 1;
  harness: string;
  sessionId: string;
  cwd: string;
  messages: SessionMessage[];
};

// Indexing materializes the searchable snapshot in memory, independently of raw log size.
export const MAX_SNAPSHOT_TEXT_BYTES = 32 * 1024 * 1024;
export const MAX_SNAPSHOT_MESSAGES = 50_000;
const MAX_MESSAGE_TEXT = 512 * 1024;

export function object(value: unknown): RecordValue {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("expected an object");
  return value as RecordValue;
}

export function identifier(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9_.:@-]{1,160}$/.test(value))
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
  if (
    data.version !== 1 ||
    !Array.isArray(data.messages) ||
    typeof data.cwd !== "string" ||
    data.cwd.length > 4096
  )
    throw new Error("invalid v1 session envelope");
  if (data.messages.length > MAX_SNAPSHOT_MESSAGES)
    throw new Error("too many searchable session messages (limit: 50000)");
  const seen = new Set<string>();
  let size = 0;
  const messages = data.messages.map((value): SessionMessage => {
    const m = object(value);
    const id = identifier(m.id);
    const parentId = m.parentId === null ? null : identifier(m.parentId);
    if (typeof m.text !== "string") throw new Error("invalid session text");
    if (m.text.length > MAX_MESSAGE_TEXT)
      throw new Error("searchable message exceeds 524288 UTF-16 code units");
    size += Buffer.byteLength(m.text);
    if (size > MAX_SNAPSHOT_TEXT_BYTES)
      throw new Error("searchable session text exceeds 32 MiB");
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
    version: 1,
    harness: identifier(data.harness),
    sessionId: identifier(data.sessionId),
    cwd: data.cwd,
    messages,
  };
}
