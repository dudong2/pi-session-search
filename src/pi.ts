import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { type TSchema, Type } from "typebox";
import { MCP, PREVIOUS, QUERY, TOOL_OUTPUT } from "./constants.ts";
import {
  type SearchContext,
  configureProject,
  queryTool,
  searchSession,
} from "./extension-shared.ts";
import { indexWarnings } from "./index-warnings.ts";
import { matchesScope, resolveScope, stateDirectory } from "./projects.ts";
import { queryParameters } from "./query-parameters.ts";
import { saveSession, saveToolOutput } from "./shared-index.ts";
import { isLargeToolOutput, prepareToolOutput } from "./tool-outputs.ts";
import { readTranscriptSnapshot } from "./transcript-log.ts";

async function indexCompletedPiSession(
  ctx: SearchContext,
  warnings: ReturnType<typeof indexWarnings>,
) {
  const manager = ctx.sessionManager;
  const file = manager.getSessionFile();
  if (!file) return;
  try {
    const state = stateDirectory();
    const current = resolveScope(manager.getCwd());
    if (!current) return;
    const snapshot = await readTranscriptSnapshot(file);
    if (!matchesScope(snapshot.cwd, current)) return;
    await saveSession(state, current, snapshot);
    warnings.clear(file);
  } catch (error) {
    warnings.report(ctx.ui, file, error);
  }
}

export default function piSessionSearch(pi: ExtensionAPI) {
  const session = searchSession();
  const warnings = indexWarnings();
  pi.on("session_start", (event, ctx) => {
    session.reset();
    if (event.reason === "startup") return configureProject(ctx);
  });
  pi.registerCommand(QUERY.projectsCommand, session.command);
  pi.on("tool_result", async (event, ctx) => {
    if (
      event.isError ||
      event.parentToolCallId ||
      event.toolName === MCP.tools.query ||
      !pi.getActiveTools().includes(MCP.tools.query) ||
      event.content.some((block) => block.type !== "text")
    )
      return;
    const manager = ctx.sessionManager;
    if (!manager.getSessionFile()) return;
    const text = event.content
      .filter((block) => block.type === "text")
      .map((block) => block.text)
      .join("\n");
    const visibleBytes = Buffer.byteLength(text);
    if (
      !isLargeToolOutput(text, visibleBytes) ||
      text.includes(TOOL_OUTPUT.receipt) ||
      text.includes(PREVIOUS.receipt) ||
      text.includes(TOOL_OUTPUT.piContextReceipt)
    )
      return;
    const structured = event.structuredContent;
    const shell =
      (event.toolName === "bash" || event.toolName === "powershell") &&
      structured &&
      typeof structured === "object" &&
      "output" in structured &&
      "truncated" in structured
        ? structured
        : undefined;
    const shellText =
      typeof shell?.output === "string" && shell.truncated === false
        ? shell.output
        : undefined;
    if (
      structured !== undefined &&
      !(event.toolName === "read" && structured === text) &&
      shellText === undefined
    )
      return;
    try {
      const scope = resolveScope(manager.getCwd());
      if (!scope) return;
      const output = prepareToolOutput({
        sessionId: manager.getSessionId(),
        tool: event.toolName,
        text: shellText ?? text,
      });
      const outputRef = await saveToolOutput(stateDirectory(), scope, output);
      const read = JSON.stringify({ mode: "output", outputRef });
      const half = TOOL_OUTPUT.previewCharacters / 2;
      const preview =
        output.text.length > TOOL_OUTPUT.previewCharacters
          ? `${output.text.slice(0, half)}\n…\n${output.text.slice(-half)}`
          : output.text;
      const receipt = `${TOOL_OUTPUT.receipt} ${output.tool} (${Buffer.byteLength(output.text)} bytes). Read more with ${MCP.tools.query} ${read}.\n\n${preview}`;
      if (Buffer.byteLength(receipt) >= visibleBytes) return;
      return {
        content: [{ type: "text", text: receipt }],
        structuredContent: shell
          ? { ...shell, output: receipt, truncated: true }
          : structured === undefined
            ? undefined
            : receipt,
      };
    } catch {
      // Keep the original result whenever storage or scope resolution fails.
      return;
    }
  });
  pi.on("context", (event) => {
    // Reopened sessions can still contain the old extension's injected snapshots.
    // Filter only those messages, without mutating the source log or contacting a backend.
    const messages = event.messages.filter(
      (m) => !(m.role === "custom" && m.customType === "pi-memory-reference"),
    );
    if (messages.length !== event.messages.length) return { messages };
  });
  pi.on("agent_settled", (_event, ctx) =>
    indexCompletedPiSession(ctx, warnings),
  );
  pi.registerTool({
    ...queryTool,
    promptGuidelines: [
      `Proactively use ${MCP.tools.query} when prior conversations or tool results could materially improve the answer.`,
      "After compaction or when a tool result is shortened, retrieve the relevant part with output and outputRef if the exact text matters. If you need to find an earlier command result or error, start with output and text. Use search for the reasoning and decisions discussed in conversation.",
    ],
    promptSnippet:
      "Find past project decisions and retrieve captured tool output.",
    parameters: queryParameters<TSchema>(Type),
    async execute(_id, args, signal, _onUpdate, ctx) {
      return session.query(args, signal, ctx);
    },
  });
}
