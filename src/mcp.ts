import { createServer, type IncomingMessage } from "node:http";
import {
  McpServer,
  WebStandardStreamableHTTPServerTransport,
} from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { z } from "zod";
import { allocateScope, listProjects, resolveScope } from "./projects.ts";
import { MAX_SNAPSHOT_MESSAGES, parseSnapshot } from "./session-contract.ts";
import { indexScopeSnapshot, queryProject } from "./sessions.ts";
import { searchProject } from "./shared-index.ts";

const query = z.strictObject({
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
});
const selection = z.strictObject({
  project: z.string().max(64),
  scope: z.string().max(64),
});
const snapshot = z.strictObject({
  version: z.literal(1),
  harness: z.string().max(160),
  sessionId: z.string().max(160),
  messages: z.array(z.unknown()).max(MAX_SNAPSHOT_MESSAGES),
});

function result(value: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value) }] };
}

function createServerTools(state: string) {
  const server = new McpServer({ name: "session-search", version: "1.0.0" });
  server.registerTool(
    "session_query",
    {
      description:
        "Search a project from its .session-search.json marker. Use search with text, or around with a ref returned by search.",
      inputSchema: query.extend({
        project: z.string().max(64),
        additionalProjects: z.array(z.string().max(64)).max(20).optional(),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ project, additionalProjects, ...input }) =>
      result(queryProject(state, project, input, additionalProjects)),
  );
  server.registerTool(
    "session_ingest",
    {
      description:
        "Store a complete, projected session snapshot in the specified project and scope. Used by session-search adapters.",
      inputSchema: z.strictObject({
        selection,
        snapshot,
        preserveExisting: z.boolean().optional(),
      }),
      annotations: { idempotentHint: true, openWorldHint: false },
    },
    (input) =>
      result(
        indexScopeSnapshot(
          state,
          parseSnapshot({ ...input.snapshot, cwd: "" }),
          input.selection,
          { preserveExisting: input.preserveExisting },
        ),
      ),
  );
  server.registerTool(
    "session_projects",
    {
      description: "List projects and their logical scopes.",
      inputSchema: z.strictObject({}),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    () => result(listProjects(state)),
  );
  server.registerTool(
    "session_allocate_scope",
    {
      description:
        "Allocate a scope after the user chooses a project, or remember an explicit scope key.",
      inputSchema: z.strictObject({
        project: z.string().max(64),
        hint: z.string().max(255).optional(),
        scope: z.string().max(64).optional(),
      }),
      annotations: { destructiveHint: false, openWorldHint: false },
    },
    ({ project, hint, scope }) =>
      result(allocateScope(state, project, hint ?? "checkout", scope)),
  );
  return server;
}

export function serveSessionSearch(state: string, cwd: string) {
  serveStdio(() => {
    const server = new McpServer({ name: "session-search", version: "1.0.0" });
    server.registerTool(
      "session_query",
      {
        description:
          "Search local session history in the project selected by .session-search.json. Use search with text, or around with a ref returned by search.",
        inputSchema: query,
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
      async (args) => {
        const scope = resolveScope(cwd);
        return result(
          scope
            ? await searchProject(state, scope.project, args)
            : { status: "unregistered" },
        );
      },
    );
    return server;
  });
}

// JSON escaping can use up to six bytes per byte of searchable text.
const MAX_MCP_BODY = 224 * 1024 * 1024;

async function requestBody(request: IncomingMessage) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > MAX_MCP_BODY) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

export function serveSharedSessionSearch(state: string, port: number) {
  const listenAddress = "127.0.0.1";
  const listener = createServer(async (request, response) => {
    const address = listener.address();
    if (!address || typeof address === "string") {
      response.writeHead(503).end();
      return;
    }
    const endpoint = new URL(`http://${listenAddress}:${address.port}`);
    const { host, origin } = endpoint;
    if (
      request.headers.host !== host ||
      (request.headers.origin && request.headers.origin !== origin)
    ) {
      response.writeHead(403).end();
      return;
    }
    if (request.url !== "/mcp") {
      response.writeHead(404).end();
      return;
    }
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    const server = createServerTools(state);
    try {
      const body =
        request.method === "POST" ? await requestBody(request) : undefined;
      if (body === null) {
        response.writeHead(413, { connection: "close" }).end();
        return;
      }
      await server.connect(transport);
      const headers = new Headers();
      for (const [name, value] of Object.entries(request.headers)) {
        if (value !== undefined)
          headers.set(name, Array.isArray(value) ? value.join(", ") : value);
      }
      const incoming = new Request(`${origin}/mcp`, {
        method: request.method,
        headers,
        body: body ? new Uint8Array(body) : undefined,
      });
      const result = await transport.handleRequest(incoming);
      const payload = result.body
        ? Buffer.from(await result.arrayBuffer())
        : undefined;
      response
        .writeHead(result.status, Object.fromEntries(result.headers))
        .end(payload);
    } catch {
      if (!response.headersSent) response.writeHead(500);
      response.end();
    } finally {
      await server.close();
    }
  });
  listener.listen(port, listenAddress, () => {
    const address = listener.address();
    if (address && typeof address !== "string")
      process.stderr.write(
        `session-search MCP listening at http://${listenAddress}:${address.port}/mcp\n`,
      );
  });
  return listener;
}
