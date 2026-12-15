import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { z } from "zod";
import { querySessions } from "./sessions.ts";

export function serveSessionSearch(state: string, cwd: string) {
  serveStdio(() => {
    const server = new McpServer({ name: "session-search", version: "1.0.0" });
    server.registerTool(
      "session_query",
      {
        description:
          "Search local session history in the current registered project. Use search with text, or around with a ref returned by search.",
        inputSchema: z.strictObject({
          mode: z.enum(["search", "around"]),
          text: z.string().min(1).max(300).optional(),
          limit: z.number().int().min(1).max(20).optional(),
          ref: z
            .strictObject({
              project: z.string(),
              scope: z.string(),
              harness: z.string(),
              sessionId: z.string(),
              messageId: z.string(),
            })
            .optional(),
          before: z.number().int().min(0).max(6).optional(),
          after: z.number().int().min(0).max(6).optional(),
        }),
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
      (args) => {
        const data = querySessions(state, cwd, args);
        return { content: [{ type: "text", text: JSON.stringify(data) }] };
      },
    );
    return server;
  });
}
