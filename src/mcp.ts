import { createServer, type IncomingMessage } from "node:http";
import {
  McpServer,
  WebStandardStreamableHTTPServerTransport,
} from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { z } from "zod";
import {
  APP_NAME,
  MAX_IDENTIFIER_LENGTH,
  MCP,
  PROJECT,
  QUERY,
  SNAPSHOT,
  TOOL_OUTPUT,
  TRANSCRIPT,
} from "./constants.ts";
import { allocateScope, listProjects } from "./projects.ts";
import { queryDescription, queryFields } from "./query-parameters.ts";
import { parseIndexSnapshot } from "./session-contract.ts";
import {
  indexScopeSnapshot,
  indexToolOutput,
  queryProject,
} from "./sessions.ts";
import { searchWorkspace } from "./shared-index.ts";

const query = z.strictObject(
  queryFields<z.ZodType>(
    {
      String: ({ minLength, maxLength, description }) =>
        z.string().min(minLength).max(maxLength).meta({ description }),
      Integer: ({ minimum, maximum, description }) =>
        z.number().int().min(minimum).max(maximum).meta({ description }),
      Object: (fields, { description }) =>
        z.strictObject(fields).meta({ description }),
      Optional: (schema) => schema.optional(),
    },
    z.enum(QUERY.modes),
  ),
);
const projectKey = z.string().max(PROJECT.maxKeyLength);
const selection = z.strictObject({ project: projectKey, scope: projectKey });
const snapshot = z.strictObject({
  version: z.literal(SNAPSHOT.version),
  harness: z.string().max(MAX_IDENTIFIER_LENGTH),
  sessionId: z.string().max(MAX_IDENTIFIER_LENGTH),
  messages: z.array(z.unknown()).max(SNAPSHOT.maxMessages),
});

function result(value: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value) }] };
}

function createServerTools(state: string) {
  const server = new McpServer({ name: APP_NAME, version: MCP.serverVersion });
  server.registerTool(
    MCP.tools.query,
    {
      description: queryDescription,
      inputSchema: query.extend({
        project: projectKey,
        additionalProjects: z
          .array(projectKey)
          .max(QUERY.maxAdditionalProjects)
          .optional(),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ project, additionalProjects, ...input }) =>
      result(queryProject(state, project, input, additionalProjects)),
  );
  server.registerTool(
    MCP.tools.saveOutput,
    {
      description:
        "Store a large tool result for bounded retrieval. Used by session-search adapters.",
      inputSchema: z.strictObject({
        selection,
        output: z.strictObject({
          sessionId: z.string().max(MAX_IDENTIFIER_LENGTH),
          tool: z.string().max(MAX_IDENTIFIER_LENGTH),
          text: z.string().min(1).max(TOOL_OUTPUT.maxBytes),
          harness: z.enum(TRANSCRIPT.harnesses).optional(),
          isError: z.boolean().optional(),
        }),
      }),
      annotations: { openWorldHint: false },
    },
    ({ selection, output }) =>
      result(indexToolOutput(state, selection, output)),
  );
  server.registerTool(
    MCP.tools.ingest,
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
          parseIndexSnapshot(input.snapshot),
          input.selection,
          { preserveExisting: input.preserveExisting },
        ),
      ),
  );
  server.registerTool(
    MCP.tools.projects,
    {
      description: "List projects and their logical scopes.",
      inputSchema: z.strictObject({}),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    () => result(listProjects(state)),
  );
  server.registerTool(
    MCP.tools.allocateScope,
    {
      description:
        "Allocate a scope after the user chooses a project, or remember an explicit scope key.",
      inputSchema: z.strictObject({
        project: projectKey,
        hint: z.string().max(PROJECT.maxScopeHintLength).optional(),
        scope: projectKey.optional(),
      }),
      annotations: { destructiveHint: false, openWorldHint: false },
    },
    ({ project, hint, scope }) =>
      result(
        allocateScope(state, project, hint ?? PROJECT.defaultScope, scope),
      ),
  );
  return server;
}

export function serveSessionSearch(state: string, cwd: string) {
  serveStdio(() => {
    const server = new McpServer({
      name: APP_NAME,
      version: MCP.serverVersion,
    });
    server.registerTool(
      MCP.tools.query,
      {
        description: queryDescription,
        inputSchema: query,
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
      async (args) => result(await searchWorkspace(state, cwd, args)),
    );
    return server;
  });
}

async function requestBody(request: IncomingMessage) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > MCP.maxBodyBytes) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

export function serveSharedSessionSearch(state: string, port: number) {
  const listener = createServer(async (request, response) => {
    const address = listener.address();
    if (!address || typeof address === "string") {
      response.writeHead(503).end();
      return;
    }
    const endpoint = new URL(`http://${MCP.host}:${address.port}`);
    const { host, origin } = endpoint;
    if (
      request.headers.host !== host ||
      (request.headers.origin && request.headers.origin !== origin)
    ) {
      response.writeHead(403).end();
      return;
    }
    if (request.url !== MCP.path) {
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
      const incoming = new Request(`${origin}${MCP.path}`, {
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
  listener.listen(port, MCP.host, () => {
    const address = listener.address();
    if (address && typeof address !== "string")
      process.stderr.write(
        `${APP_NAME} MCP listening at http://${MCP.host}:${address.port}${MCP.path}\n`,
      );
  });
}
