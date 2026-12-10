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

export const MAX_INPUT = 32 * 1024 * 1024;
const MAX_TEXT = 512 * 1024;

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
    data.messages.length > 50_000 ||
    typeof data.cwd !== "string" ||
    data.cwd.length > 4096
  )
    throw new Error("invalid v1 session envelope");
  const seen = new Set<string>();
  let size = 0;
  const messages = data.messages.map((value): SessionMessage => {
    const m = object(value);
    const id = identifier(m.id);
    const parentId = m.parentId === null ? null : identifier(m.parentId);
    if (typeof m.text !== "string") throw new Error("invalid session text");
    size += Buffer.byteLength(m.text);
    if (
      seen.has(id) ||
      (parentId !== null && !seen.has(parentId)) ||
      (m.role !== "user" && m.role !== "assistant") ||
      m.text.length > MAX_TEXT ||
      size > MAX_INPUT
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
