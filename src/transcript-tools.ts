import { MCP, PREVIOUS, TOOL_OUTPUT } from "./constants.ts";
import { redact } from "./redaction.ts";
import { identifier, object, toolCallIdentifier } from "./session-values.ts";
import {
  previewText,
  readPathHint,
  sensitiveToolInput,
  textFitsInline,
  type ToolCall,
  type ToolPayload,
  type ToolResult,
} from "./timeline-contract.ts";

export function toolCallBlock(
  block: Record<string, unknown>,
  blockIndex: number,
  textOffset: number,
  cwd: string,
): ToolCall | undefined {
  if (block.type !== "toolCall") return;
  try {
    const toolCallId = toolCallIdentifier(block.id);
    const tool = identifier(block.name);
    const args = block.arguments;
    const path =
      tool === "read" && args && typeof args === "object"
        ? readPathHint((args as Record<string, unknown>).path, cwd)
        : undefined;
    return {
      kind: "call",
      toolCallId,
      tool,
      blockIndex,
      textOffset,
      ...(path ? { path } : {}),
    };
  } catch {
    // A malformed optional tool block must not remove public conversation.
  }
}

export function privateToolCall(block: Record<string, unknown>) {
  return sensitiveToolInput(block.arguments);
}

function receipt(text: string, tool: string): ToolPayload | undefined {
  const header = `${TOOL_OUTPUT.receipt} ${tool} (`;
  const separator = ` bytes). Read more with ${MCP.tools.query} `;
  if (text.startsWith(header)) {
    const newline = text.indexOf("\n\n");
    const first = newline < 0 ? text : text.slice(0, newline);
    const split = first.indexOf(separator, header.length);
    try {
      if (
        split >= 0 &&
        /^\d+$/.test(first.slice(header.length, split)) &&
        first.endsWith(".")
      ) {
        const q = object(JSON.parse(first.slice(split + separator.length, -1)));
        if (q.mode === "output") {
          const ref = object(q.outputRef);
          return {
            storage: "reference",
            outputRef: {
              project: identifier(ref.project),
              scope: identifier(ref.scope),
              id: identifier(ref.id),
            },
            ...(newline < 0
              ? {}
              : { preview: previewText(redact(text.slice(newline + 2))) }),
          };
        }
      }
    } catch {
      // The storage layer also verifies valid-looking receipts against the capture.
    }
  }
  if (
    [TOOL_OUTPUT.receipt, PREVIOUS.receipt, TOOL_OUTPUT.piContextReceipt].some(
      (prefix) => text.startsWith(prefix),
    )
  )
    return { storage: "truncated" };
}

function textResult(content: unknown, tool: string): string | undefined {
  if (tool === MCP.tools.query) return;
  let text = typeof content === "string" ? content : "";
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const b of content) {
      if (b?.type !== "text" || typeof b.text !== "string") return;
      parts.push(b.text);
    }
    text = parts.join("\n");
  }
  if (text && !text.includes("\0")) return text;
}

export function readArchiveText(message: Record<string, unknown>) {
  const tool = identifier(message.toolName);
  const text = textResult(message.content, tool);
  if (
    !text ||
    Buffer.byteLength(text) > TOOL_OUTPUT.maxBytes ||
    receipt(text, tool)
  )
    return;
  const masked = redact(text);
  if (Buffer.byteLength(masked) <= TOOL_OUTPUT.maxBytes) return masked;
}

function resultPayload(
  content: unknown,
  tool: string,
  archive: boolean,
): { output: ToolPayload; readBody?: true } {
  const text = textResult(content, tool);
  if (!text) return { output: { storage: "omitted" } };
  const link = receipt(text, tool);
  if (link) return { output: link };
  if (archive && Buffer.byteLength(text) <= TOOL_OUTPUT.maxBytes)
    return { output: { storage: "unavailable" }, readBody: true };
  const masked = redact(text);
  if (archive)
    return { output: { storage: "unavailable", preview: previewText(masked) } };
  return {
    output:
      textFitsInline(text) && textFitsInline(masked)
        ? { storage: "inline", text: masked }
        : { storage: "truncated", preview: previewText(masked) },
  };
}

export function toolResultMessage(
  message: Record<string, unknown>,
  archive: boolean,
): { event: ToolResult; readBody?: true } | undefined {
  if (message.role !== "toolResult") return;
  try {
    const toolCallId = toolCallIdentifier(message.toolCallId);
    const tool = identifier(message.toolName);
    const { output, readBody } = resultPayload(message.content, tool, archive);
    return {
      event: {
        kind: "result",
        toolCallId,
        tool,
        isError: message.isError === true,
        output,
      },
      readBody,
    };
  } catch {
    // Ignore invalid tool-only data, preserving public text.
  }
}
