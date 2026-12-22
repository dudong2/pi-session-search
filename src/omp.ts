import { constants, lstatSync } from "node:fs";
import { open } from "node:fs/promises";
import { MCP, QUERY, TOOL_OUTPUT } from "./constants.ts";
import {
  type SearchContext,
  configureProject,
  queryTool,
  searchSession,
} from "./extension-shared.ts";
import { indexWarnings } from "./index-warnings.ts";
import { matchesScope, resolveScope, stateDirectory } from "./projects.ts";
import {
  type QuerySchemaBuilder,
  queryParameters,
} from "./query-parameters.ts";
import { object } from "./session-contract.ts";
import { saveSessionSync, saveToolOutput } from "./shared-index.ts";
import { isLargeToolOutput, prepareToolOutput } from "./tool-outputs.ts";
import { projectOmpSession } from "./transcript-log.ts";

// The adapter only relies on OMP 19's documented host surface. Use its injected
// schema builder so loading the extension does not install another SDK/runtime.
type OmpContext = SearchContext & {
  agent: { kind: "main" | "sub" };
  sessionManager: SearchContext["sessionManager"] & {
    getHeader(): {
      type: "session";
      version?: number;
      id: string;
      cwd: string;
    } | null;
    getEntries(): readonly unknown[];
    getArtifactPath?(id: string): Promise<string | null>;
  };
};
type OmpSpill = { artifactId?: string; artifactElidedBytes?: number };
type OmpToolResult = {
  toolName: string;
  parentToolCallId?: string;
  isError: boolean;
  content: readonly { type: string; text?: string }[];
  details?: {
    meta?: {
      truncation?: OmpSpill;
      minimized?: OmpSpill;
      limits?: { columnTruncated?: OmpSpill };
    };
    spotlight?: { original?: { url?: string } };
  };
};
type OmpApi = {
  typebox: { Type: QuerySchemaBuilder<object> };
  on(
    event: "tool_result",
    handler: (event: OmpToolResult, ctx: OmpContext) => Promise<void>,
  ): void;
  on(
    event: "session_start" | "session_switch" | "session_clear",
    handler: (event: unknown, ctx: OmpContext) => void | Promise<void>,
  ): void;
  on(
    event: "agent_end",
    handler: (
      event: { willContinue?: boolean },
      ctx: OmpContext,
    ) => void | Promise<void>,
  ): void;
  registerCommand(
    name: string,
    command: ReturnType<typeof searchSession>["command"],
  ): void;
  registerTool(
    tool: typeof queryTool & {
      approval: "read";
      loadMode: "essential";
      parameters: object;
      execute(
        id: string,
        args: unknown,
        signal: AbortSignal | undefined,
        update: unknown,
        ctx: OmpContext,
      ): ReturnType<ReturnType<typeof searchSession>["query"]>;
    },
  ): void;
};

async function readOmpSpill(
  manager: OmpContext["sessionManager"],
  details: OmpToolResult["details"],
) {
  const meta = details?.meta;
  const spotlight = details?.spotlight?.original?.url?.match(
    /^local:\/\/(\d{1,16})\.log$/,
  )?.[1];
  const candidates = [
    meta?.minimized,
    meta?.truncation,
    meta?.limits?.columnTruncated,
    { artifactId: spotlight },
  ];
  for (const spill of candidates) {
    const id = spill?.artifactId;
    // Resolve only native spill IDs via the session manager. Tool text may
    // contain arbitrary paths or URLs and is never used to choose a file.
    if (typeof id !== "string" || !/^\d{1,16}$/.test(id)) continue;
    const path = await manager.getArtifactPath?.(id).catch(() => null);
    if (!path) continue;
    const file = await open(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    ).catch(() => undefined);
    if (!file) continue;
    try {
      const info = await file.stat();
      if (!info.isFile() || info.size > TOOL_OUTPUT.maxBytes || info.size === 0)
        continue;
      const buffer = Buffer.allocUnsafe(info.size);
      let offset = 0;
      while (offset < buffer.length) {
        const { bytesRead } = await file.read(
          buffer,
          offset,
          buffer.length - offset,
          offset,
        );
        if (!bytesRead) break;
        offset += bytesRead;
      }
      const after = await file.stat();
      if (
        offset !== info.size ||
        after.size !== info.size ||
        after.mtimeMs !== info.mtimeMs
      )
        continue;
      const text = new TextDecoder("utf-8", { fatal: true }).decode(buffer);
      return spill?.artifactElidedBytes
        ? `[OMP saved a partial output]\n${text}`
        : text;
    } catch {
      // A missing or unreadable spill can still have a usable native preview.
    } finally {
      await file.close();
    }
  }
}

async function captureOmpOutput(event: OmpToolResult, ctx: OmpContext) {
  const manager = ctx.sessionManager;
  if (
    ctx.agent.kind !== "main" ||
    !manager.getSessionFile() ||
    event.parentToolCallId ||
    event.toolName === MCP.tools.query
  )
    return;
  try {
    const scope = resolveScope(manager.getCwd());
    const header = manager.getHeader();
    if (!scope || !header || !matchesScope(header.cwd, scope)) return;
    const spillText = await readOmpSpill(manager, event.details);
    const text =
      spillText ??
      event.content
        .filter(
          (block) => block.type === "text" && typeof block.text === "string",
        )
        .map((block) => block.text)
        .join("\n");
    if (spillText === undefined && !isLargeToolOutput(text)) return;
    await saveToolOutput(
      stateDirectory(),
      scope,
      prepareToolOutput({
        harness: "omp",
        sessionId: header.id,
        tool: event.toolName,
        isError: event.isError,
        text,
      }),
    );
  } catch {
    // A failed copy must leave the native OMP result usable.
  }
}

function indexCompletedOmpSession(
  ctx: OmpContext,
  warnings: ReturnType<typeof indexWarnings>,
) {
  const manager = ctx.sessionManager;
  const file = manager.getSessionFile();
  if (!file) return;
  try {
    const state = stateDirectory();
    const current = resolveScope(manager.getCwd());
    if (!current || !lstatSync(file, { throwIfNoEntry: false })?.isFile())
      return;
    // OMP does not await notification hooks before print-mode shutdown. At
    // agent_end the local writer has appended the entries; project its native
    // snapshot synchronously rather than starting a background file read.
    const snapshot = projectOmpSession(
      manager.getHeader(),
      manager.getEntries(),
    );
    if (!matchesScope(snapshot.cwd, current)) return;
    saveSessionSync(state, current, snapshot);
    warnings.clear(file);
  } catch (error) {
    warnings.report(ctx.ui, file, error);
  }
}

export default function sessionSearch(omp: OmpApi) {
  const session = searchSession();
  const warnings = indexWarnings();
  omp.on("session_start", (_event, ctx) => {
    session.reset();
    if (ctx.agent.kind === "main") return configureProject(ctx);
  });
  omp.on("session_switch", () => session.reset());
  omp.on("session_clear", () => session.reset());
  omp.on("tool_result", captureOmpOutput);
  omp.on("agent_end", (event, ctx) => {
    if (ctx.agent.kind === "main" && !event.willContinue)
      indexCompletedOmpSession(ctx, warnings);
  });
  omp.registerCommand(QUERY.projectsCommand, session.command);
  omp.registerTool({
    ...queryTool,
    approval: "read",
    loadMode: "essential",
    parameters: queryParameters(omp.typebox.Type),
    async execute(_id, args, signal, _update, ctx) {
      // OMP tool calls can include optional fields from other modes.
      const { text, limit, ref, before, after, outputRef, offset, ...query } =
        object(args);
      if (query.mode === "search")
        return session.query({ ...query, text, limit }, signal, ctx);
      if (query.mode === "output") {
        const input =
          outputRef === undefined
            ? { ...query, text, limit }
            : {
                ...query,
                outputRef,
                ...(offset === undefined ? {} : { offset }),
              };
        return session.query(input, signal, ctx);
      }
      return session.query({ ...query, ref, before, after }, signal, ctx);
    },
  });
}
