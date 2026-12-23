import { isAbsolute, relative } from "node:path";
import { MCP, SNAPSHOT, TOOL_TIMELINE } from "./constants.ts";
import { redact } from "./redaction.ts";
import type { SessionMessage } from "./session-contract.ts";
import {
  identifier,
  object,
  timestamp,
  toolCallIdentifier,
} from "./session-values.ts";
import type { OutputRef } from "./tool-outputs.ts";

export type ToolPayload =
  | { storage: "inline"; text: string }
  | { storage: "reference"; outputRef: OutputRef; preview?: string }
  | { storage: "truncated" | "unavailable"; preview?: string }
  | { storage: "omitted" };

export type ToolCall = {
  kind: "call";
  toolCallId: string;
  tool: string;
  blockIndex: number;
  textOffset: number;
  path?: string;
};
export type ToolResult = {
  kind: "result";
  toolCallId: string;
  tool: string;
  isError: boolean;
  output: ToolPayload;
  callEntryId?: string;
};
export type ToolEvent = ToolCall | ToolResult;
export type TimelineEntry = {
  entryId: string;
  parentId: string | null;
  at: string;
  events: ToolEvent[];
};
export type ToolTimeline = { entries: TimelineEntry[]; truncated: boolean };

function sensitivePath(value: string) {
  return value
    .split(/[\\/]/)
    .some(
      (part) =>
        /^(?:\.env(?:\..*)?|\.ssh|\.gnupg|\.aws|\.npmrc|\.netrc|\.git-credentials|id_(?:rsa|ecdsa|ed25519|dsa)(?:\..*)?|(?:auth|credentials|secrets?)(?:\..*)?)$/i.test(
          part,
        ) || /\.(?:key|pem|p12|pfx|kdbx)$/i.test(part),
    );
}

export function sensitiveToolInput(input: unknown): boolean {
  if (!input || typeof input !== "object") return false;
  const args = input as Record<string, unknown>;
  return [args.path, args.filePath, args.file, args.filename].some(
    (v) => typeof v === "string" && sensitivePath(v),
  );
}

export function readPathHint(path: unknown, cwd?: string) {
  if (typeof path !== "string" || !path || sensitivePath(path)) return;
  const hint = isAbsolute(path) && cwd ? relative(cwd, path) : path;
  if (
    !hint ||
    hint.startsWith("~") ||
    isAbsolute(hint) ||
    hint.length > 256 ||
    /[\p{Cc}\\:]/u.test(hint) ||
    hint.split("/").includes("..") ||
    redact(hint) !== hint
  )
    return;
  return hint;
}

export function textFitsInline(text: string) {
  return (
    Buffer.byteLength(text) <= TOOL_TIMELINE.inlineBytes &&
    text.split("\n", TOOL_TIMELINE.inlineLines + 1).length <=
      TOOL_TIMELINE.inlineLines
  );
}

export function previewText(
  text: string,
  limit: number = TOOL_TIMELINE.previewBytes,
) {
  let end = 0;
  let bytes = 0;
  for (const point of text) {
    bytes += Buffer.byteLength(point);
    if (bytes > limit) break;
    end += point.length;
  }
  return text.slice(0, end);
}

export function payloadBytes(payload: ToolPayload) {
  return Buffer.byteLength(
    payload.storage === "inline"
      ? payload.text
      : "preview" in payload
        ? (payload.preview ?? "")
        : "",
  );
}

export function fitPayload(payload: ToolPayload, budget: number): ToolPayload {
  if (payloadBytes(payload) <= budget) return payload;
  if (payload.storage === "omitted") return payload;
  const preview = previewText(
    payload.storage === "inline" ? payload.text : (payload.preview ?? ""),
    Math.min(budget, TOOL_TIMELINE.previewBytes),
  );
  if (payload.storage === "inline")
    return { storage: "truncated", ...(preview ? { preview } : {}) };
  const { preview: _preview, ...rest } = payload;
  return { ...rest, ...(preview ? { preview } : {}) };
}

function parsePayload(value: unknown): ToolPayload {
  const p = object(value);
  if (p.storage === "omitted") return { storage: "omitted" };
  if (p.storage === "inline") {
    if (
      typeof p.text !== "string" ||
      p.text.includes("\0") ||
      !textFitsInline(p.text)
    )
      throw new Error("invalid inline tool output");
    const text = redact(p.text);
    return textFitsInline(text)
      ? { storage: "inline", text }
      : { storage: "truncated", preview: previewText(text) };
  }
  if (
    p.preview !== undefined &&
    (typeof p.preview !== "string" ||
      Buffer.byteLength(p.preview) > TOOL_TIMELINE.previewBytes ||
      p.preview.includes("\0"))
  )
    throw new Error("invalid tool output preview");
  const preview =
    typeof p.preview === "string"
      ? { preview: previewText(redact(p.preview)) }
      : {};
  if (p.storage === "truncated" || p.storage === "unavailable")
    return { storage: p.storage, ...preview };
  if (p.storage === "reference") {
    const ref = object(p.outputRef);
    return {
      storage: "reference",
      ...preview,
      outputRef: {
        project: identifier(ref.project),
        scope: identifier(ref.scope),
        id: identifier(ref.id),
      },
    };
  }
  throw new Error("invalid tool output storage");
}

// Traverse ancestors independently per branch, even if a provider reuses a
// call ID in sibling branches. Iterative so a long transcript cannot overflow.
export function visitToolResults(
  entries: TimelineEntry[],
  visit: (
    result: ToolResult,
    call: { entryId: string; event: ToolCall } | undefined,
  ) => void,
) {
  type Call = { entryId: string; event: ToolCall };
  const child = new Map<string | null, TimelineEntry[]>();
  for (const entry of entries) {
    const siblings = child.get(entry.parentId);
    if (siblings) siblings.push(entry);
    else child.set(entry.parentId, [entry]);
  }
  const active = new Map<string, Call>();
  const stack: (TimelineEntry | [string, Call | undefined][])[] = [
    ...(child.get(null) ?? []),
  ].reverse();
  while (stack.length) {
    const frame = stack.pop();
    if (!frame) break;
    if (Array.isArray(frame)) {
      for (const [key, previous] of frame.reverse()) {
        if (previous) active.set(key, previous);
        else active.delete(key);
      }
      continue;
    }
    const undo: [string, Call | undefined][] = [];
    for (const event of frame.events) {
      const key = `${event.toolCallId}\0${event.tool}`;
      if (event.kind === "result") visit(event, active.get(key));
      else {
        undo.push([key, active.get(key)]);
        active.set(key, { entryId: frame.entryId, event });
      }
    }
    if (undo.length) stack.push(undo);
    const children = child.get(frame.entryId) ?? [];
    for (let i = children.length - 1; i >= 0; i--) {
      const entry = children[i];
      if (entry) stack.push(entry);
    }
  }
}

export function parseToolTimeline(
  value: unknown,
  messages: SessionMessage[],
): ToolTimeline {
  const timeline = object(value);
  if (
    !Array.isArray(timeline.entries) ||
    timeline.entries.length > SNAPSHOT.maxMessages + TOOL_TIMELINE.maxEvents ||
    typeof timeline.truncated !== "boolean"
  )
    throw new Error("invalid tool timeline");
  const publicById = new Map(messages.map((m) => [m.id, m]));
  const nearestPublic = new Map<string, string | null>();
  const entries: TimelineEntry[] = [];
  const privateCalls = new Set<ToolCall>();
  let eventCount = 0;
  let budget: number = TOOL_TIMELINE.sessionBytes;
  for (const raw of timeline.entries) {
    const e = object(raw);
    const entryId = identifier(e.entryId);
    const parentId = e.parentId === null ? null : identifier(e.parentId);
    const at = timestamp(e.at);
    if (
      nearestPublic.has(entryId) ||
      (parentId !== null && !nearestPublic.has(parentId)) ||
      !Array.isArray(e.events)
    )
      throw new Error("invalid tool timeline entry order");
    const m = publicById.get(entryId);
    const publicParent =
      parentId === null ? null : (nearestPublic.get(parentId) ?? null);
    if (m && (m.parentId !== publicParent || m.at !== at))
      throw new Error("tool timeline differs from public message ancestry");
    if (!m && !e.events.length) throw new Error("empty tool timeline entry");
    eventCount += e.events.length;
    if (eventCount > TOOL_TIMELINE.maxEvents)
      throw new Error("too many tool timeline events");
    let lastBlock = -1;
    let lastOffset = 0;
    const events = e.events.map((rawEvent): ToolEvent => {
      const v = object(rawEvent);
      const toolCallId = toolCallIdentifier(v.toolCallId);
      const tool = identifier(v.tool);
      if (v.kind === "result") {
        if (
          m ||
          (e.events as unknown[]).length !== 1 ||
          typeof v.isError !== "boolean"
        )
          throw new Error("invalid tool result event");
        const output =
          tool === MCP.tools.query
            ? { storage: "omitted" as const }
            : fitPayload(parsePayload(v.output), budget);
        budget -= payloadBytes(output);
        return { kind: "result", toolCallId, tool, isError: v.isError, output };
      }
      if (
        v.kind !== "call" ||
        m?.role === "user" ||
        typeof v.blockIndex !== "number" ||
        !Number.isSafeInteger(v.blockIndex) ||
        v.blockIndex <= lastBlock ||
        typeof v.textOffset !== "number" ||
        !Number.isSafeInteger(v.textOffset) ||
        v.textOffset < lastOffset ||
        v.textOffset > (m?.text.length ?? 0)
      )
        throw new Error("invalid tool call placement");
      lastBlock = v.blockIndex;
      lastOffset = v.textOffset;
      const path = tool === "read" ? readPathHint(v.path) : undefined;
      const call: ToolCall = {
        kind: "call",
        toolCallId,
        tool,
        blockIndex: lastBlock,
        textOffset: lastOffset,
        ...(path ? { path } : {}),
      };
      if (tool === "read" && sensitiveToolInput({ path: v.path }))
        privateCalls.add(call);
      return call;
    });
    if (m) publicById.delete(entryId);
    nearestPublic.set(entryId, m ? entryId : publicParent);
    entries.push({ entryId, parentId, at, events });
  }
  if (publicById.size) throw new Error("tool timeline missing public messages");
  visitToolResults(entries, (result, call) => {
    if (call) result.callEntryId = call.entryId;
    if (!call || privateCalls.has(call.event))
      result.output = { storage: "omitted" };
  });
  return { entries, truncated: timeline.truncated };
}
