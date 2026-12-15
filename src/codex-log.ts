import {
  MAX_SNAPSHOT_MESSAGES,
  MAX_SNAPSHOT_TEXT_BYTES,
  type RecordValue,
  type Role,
  type SessionMessage,
  identifier,
  object,
  parseSnapshot,
  timestamp,
} from "./session-contract.ts";

export function codexHeader(value: unknown) {
  const row = object(value);
  if (row.type !== "session_meta") return null;
  const meta = object(row.payload);
  const source = meta.source;
  if (
    source === "subagent" ||
    source === "internal" ||
    (source &&
      typeof source === "object" &&
      (Object.hasOwn(source, "subagent") ||
        Object.hasOwn(source, "internal"))) ||
    meta.parent_thread_id != null ||
    meta.subagent_history_start_ordinal != null ||
    // A copied fork can carry messages from a different checkout. A referenced
    // fork only stores local messages; we never follow its history_base.
    (meta.forked_from_id != null && meta.history_base == null)
  )
    return null;
  const mode = meta.history_mode ?? "legacy";
  if (mode !== "legacy" && mode !== "paginated")
    throw new Error("unsupported Codex history mode");
  if (typeof meta.cwd !== "string" || meta.cwd.length > 4096)
    throw new Error("invalid session cwd");
  return { sessionId: identifier(meta.id), cwd: meta.cwd, mode };
}

function itemText(content: unknown, kind: string) {
  if (!Array.isArray(content)) throw new Error("invalid Codex message content");
  return content
    .map(object)
    .filter((part) => part.type === kind)
    .map((part) => {
      if (typeof part.text !== "string") throw new Error("invalid Codex text");
      return part.text;
    })
    .join("\n");
}

type CodexHeader = NonNullable<ReturnType<typeof codexHeader>>;

// Raw response_item records can contain generated context in the user role
// and duplicate public messages. Only project the events Codex shows in its UI.
function publicMessage(
  head: CodexHeader,
  event: RecordValue,
): { role: Role; text: string } | null {
  if (head.mode === "paginated") {
    if (event.type !== "item_completed" || event.thread_id !== head.sessionId)
      return null;
    const item = object(event.item);
    if (item.type === "UserMessage")
      return { role: "user", text: itemText(item.content, "text") };
    if (item.type === "AgentMessage")
      return { role: "assistant", text: itemText(item.content, "Text") };
    return null;
  }
  if (event.type !== "user_message" && event.type !== "agent_message")
    return null;
  if (typeof event.message !== "string") throw new Error("invalid Codex text");
  return {
    role: event.type === "user_message" ? "user" : "assistant",
    text: event.message,
  };
}

export function codexProjection(head: CodexHeader) {
  const messages: SessionMessage[] = [];
  const turnStarts: number[] = [];
  let userInTurn = false;
  let trackedTurn = false;
  let bytes = 0;
  return {
    add(value: unknown, record: number) {
      const row = object(value);
      if (row.type === "turn_context") {
        const context = object(row.payload);
        if (context.cwd !== undefined && context.cwd !== head.cwd)
          throw new Error(
            "Codex session contains a different working directory",
          );
      }
      if (row.type !== "event_msg") return;
      const event = object(row.payload);
      if (event.type === "task_started" || event.type === "turn_started") {
        trackedTurn = true;
        userInTurn = false;
      }
      if (event.type === "thread_rolled_back") {
        const count = event.num_turns;
        if (
          typeof count !== "number" ||
          !Number.isSafeInteger(count) ||
          count < 1
        )
          throw new Error("invalid Codex rollback count");
        if (turnStarts.length) {
          const keep = Math.max(0, turnStarts.length - count);
          const end = turnStarts[keep] ?? 0;
          while (messages.length > end) {
            const message = messages.pop();
            if (message) bytes -= Buffer.byteLength(message.text);
          }
          turnStarts.length = keep;
        }
        userInTurn = false;
        return;
      }
      const message = publicMessage(head, event);
      if (!message) return;
      const { role, text } = message;
      if (role === "user" && (!trackedTurn || !userInTurn)) {
        turnStarts.push(messages.length);
        userInTurn = true;
      }
      if (!text.trim()) return;
      bytes += Buffer.byteLength(text);
      if (bytes > MAX_SNAPSHOT_TEXT_BYTES)
        throw new Error("searchable session text exceeds 32 MiB");
      if (messages.length >= MAX_SNAPSHOT_MESSAGES)
        throw new Error("too many searchable session messages (limit: 50000)");
      const ordinal = row.ordinal;
      const id =
        typeof ordinal === "number" &&
        Number.isSafeInteger(ordinal) &&
        ordinal > 0
          ? `ordinal-${ordinal}`
          : `record-${record}`;
      messages.push({
        id,
        parentId: messages.at(-1)?.id ?? null,
        role,
        at: timestamp(row.timestamp),
        text,
      });
    },
    finish() {
      return parseSnapshot({
        version: 1,
        harness: "codex",
        sessionId: head.sessionId,
        cwd: head.cwd,
        messages,
      });
    },
  };
}
