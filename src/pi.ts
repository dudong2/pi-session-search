import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  configureProject,
  createPiSessionIndexer,
  queryGuidelines,
  queryTool,
  searchSession,
} from "./extension-shared.ts";

const id = Type.String({ minLength: 1, maxLength: 160 });
const Parameters = Type.Object(
  {
    mode: Type.Union([Type.Literal("search"), Type.Literal("around")]),
    text: Type.Optional(Type.String({ minLength: 1, maxLength: 300 })),
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 20 })),
    ref: Type.Optional(
      Type.Object(
        { project: id, scope: id, harness: id, sessionId: id, messageId: id },
        { additionalProperties: false },
      ),
    ),
    before: Type.Optional(Type.Integer({ minimum: 0, maximum: 6 })),
    after: Type.Optional(Type.Integer({ minimum: 0, maximum: 6 })),
  },
  { additionalProperties: false },
);

export default function sessionMemory(pi: ExtensionAPI) {
  const session = searchSession();
  const indexCompletedSession = createPiSessionIndexer();
  pi.on("session_start", (event, ctx) => {
    session.reset();
    if (event.reason === "startup") return configureProject(ctx);
  });
  pi.registerCommand("session-search-projects", session.command);
  pi.on("context", (event) => {
    // Reopened sessions can still contain the old extension's injected snapshots.
    // Filter only those messages, without mutating the source log or contacting a backend.
    const messages = event.messages.filter(
      (m) => !(m.role === "custom" && m.customType === "pi-memory-reference"),
    );
    if (messages.length !== event.messages.length) return { messages };
  });
  pi.on("agent_settled", (_event, ctx) => indexCompletedSession(ctx));
  pi.registerTool({
    ...queryTool,
    promptGuidelines: queryGuidelines,
    promptSnippet:
      "Search prior project conversations for decisions, implementation precedents, and ideas.",
    parameters: Parameters,
    async execute(_id, args, signal, _onUpdate, ctx) {
      return session.query(args, signal, ctx);
    },
  });
}
