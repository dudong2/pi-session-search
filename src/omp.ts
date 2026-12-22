import { lstatSync } from "node:fs";
import { QUERY } from "./constants.ts";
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
import { saveSessionSync } from "./shared-index.ts";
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
  };
};
type OmpApi = {
  typebox: { Type: QuerySchemaBuilder<object> };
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
      // OMP tool calls can include optional fields from both modes.
      const { text, limit, ref, before, after, ...query } = object(args);
      const input =
        query.mode === "search"
          ? { ...query, text, limit }
          : { ...query, ref, before, after };
      return session.query(input, signal, ctx);
    },
  });
}
