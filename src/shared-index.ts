import { spawnSync } from "node:child_process";
import { basename, join } from "node:path";
import { ENV, MCP, PROJECT, STORAGE, TOOL_OUTPUT } from "./constants.ts";
import {
  type Scope,
  existingProjectMarker,
  listProjects,
  parseScope,
  readMarker,
  registerProject,
  registerScope,
  resolveScope,
  sameScope,
  writeProjectMarker,
} from "./projects.ts";
import {
  type SessionSnapshot,
  identifier,
  object,
} from "./session-contract.ts";
import {
  indexScopeSnapshot,
  indexToolOutput,
  queryProject,
} from "./sessions.ts";
import type { prepareToolOutput } from "./tool-outputs.ts";

function sharedUrl(state: string) {
  const url =
    process.env[ENV.mcpUrl] ??
    readMarker(join(state, STORAGE.endpointSettings), PROJECT.maxMarkerBytes)
      ?.marker.url;
  if (!url) return;
  if (typeof url !== "string") throw new Error("invalid shared MCP URL");
  const endpoint = new URL(url);
  if (
    endpoint.protocol !== "http:" ||
    endpoint.hostname !== MCP.host ||
    endpoint.pathname !== MCP.path ||
    endpoint.username ||
    endpoint.password ||
    endpoint.search ||
    endpoint.hash
  )
    throw new Error(
      `${ENV.mcpUrl} must point to http://${MCP.host}:PORT${MCP.path}`,
    );
  return endpoint.href;
}

const headers = {
  "content-type": "application/json",
  accept: "application/json, text/event-stream",
  "mcp-protocol-version": MCP.protocolVersion,
};

type McpTool = (typeof MCP.tools)[keyof typeof MCP.tools];

function mcpRequest(name: McpTool, args: object) {
  return JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name, arguments: args },
  });
}

function mcpResult(input: unknown): unknown {
  const reply = object(input);
  const result = object(reply.result);
  if (result.isError || !Array.isArray(result.content))
    throw new Error("shared session-search MCP tool failed");
  const block = object(result.content[0]);
  if (block.type !== "text" || typeof block.text !== "string")
    throw new Error("invalid shared session-search MCP result");
  return JSON.parse(block.text);
}

async function callShared(
  url: string,
  name: McpTool,
  args: object,
  signal?: AbortSignal,
) {
  const timeout = AbortSignal.timeout(MCP.requestTimeoutMs);
  const response = await fetch(url, {
    method: "POST",
    headers,
    body: mcpRequest(name, args),
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    redirect: "error",
  });
  if (!response.ok)
    throw new Error(
      `shared session-search MCP returned HTTP ${response.status}`,
    );
  return mcpResult(await response.json());
}

function indexArgs(selection: Scope, snapshot: SessionSnapshot) {
  const { version, harness, sessionId, messages } = snapshot;
  return {
    selection: parseScope(selection),
    snapshot: { version, harness, sessionId, messages },
  };
}

export async function saveSession(
  state: string,
  selection: Scope,
  snapshot: SessionSnapshot,
  options: { preserveExisting?: boolean } = {},
): Promise<ReturnType<typeof indexScopeSnapshot>> {
  const url = sharedUrl(state);
  if (!url) return indexScopeSnapshot(state, snapshot, selection, options);
  const data = object(
    await callShared(url, MCP.tools.ingest, {
      ...indexArgs(selection, snapshot),
      preserveExisting: options.preserveExisting,
    }),
  );
  const scope = parseScope(data);
  const { status, messages } = data;
  if (status === "empty" || status === "existing-conflict")
    return { ...scope, status };
  if (
    (status === "indexed" || status === "unchanged") &&
    typeof messages === "number"
  )
    return { ...scope, status, messages };
  throw new Error("invalid shared session-search indexing result");
}

export function saveSessionSync(
  state: string,
  selection: Scope,
  snapshot: SessionSnapshot,
) {
  const url = sharedUrl(state);
  if (!url) {
    indexScopeSnapshot(state, snapshot, selection);
    return;
  }
  // OMP can exit as soon as its final hook returns.
  const result = spawnSync(
    "curl",
    [
      "--disable",
      "--silent",
      "--show-error",
      "--fail",
      "--max-time",
      String(MCP.requestTimeoutMs / 1000),
      "--noproxy",
      "*",
      ...Object.entries(headers).flatMap(([key, value]) => [
        "--header",
        `${key}: ${value}`,
      ]),
      "--data-binary",
      "@-",
      url,
    ],
    {
      input: mcpRequest(MCP.tools.ingest, indexArgs(selection, snapshot)),
      encoding: "utf8",
      timeout: MCP.requestTimeoutMs + MCP.curlExitGraceMs,
    },
  );
  if (result.status !== 0)
    throw new Error("could not write to shared session-search MCP via curl");
  mcpResult(JSON.parse(result.stdout));
}

export async function saveToolOutput(
  state: string,
  selection: Scope,
  input: ReturnType<typeof prepareToolOutput>,
) {
  const url = sharedUrl(state);
  if (!url) return indexToolOutput(state, selection, input);
  const result = object(
    await callShared(
      url,
      MCP.tools.saveOutput,
      { selection: parseScope(selection), output: input },
      AbortSignal.timeout(TOOL_OUTPUT.writeTimeoutMs),
    ),
  );
  const scope = parseScope(result);
  if (!sameScope(scope, selection))
    throw new Error("unexpected tool output scope");
  return { ...scope, id: identifier(result.id) };
}

export async function searchWorkspace(
  state: string,
  cwd: string,
  input: unknown,
  additionalProjects: readonly string[] = [],
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const scope = resolveScope(cwd);
  if (!scope) return { status: "unregistered" as const };
  const { project } = scope;
  const url = sharedUrl(state);
  return url
    ? callShared(
        url,
        MCP.tools.query,
        { ...object(input), project, additionalProjects },
        signal,
      )
    : queryProject(state, project, input, additionalProjects);
}

export async function listAvailableProjects(
  state: string,
): Promise<ReturnType<typeof listProjects>> {
  const url = sharedUrl(state);
  if (!url) return listProjects(state);
  const result = await callShared(url, MCP.tools.projects, {});
  if (!Array.isArray(result))
    throw new Error("invalid shared session-search project list");
  return result;
}

export async function setupProject(
  state: string,
  project: string,
  root: string,
) {
  const url = sharedUrl(state);
  if (!url) return registerProject(state, project, root);
  const existing = existingProjectMarker(root, project);
  if (existing) return writeProjectMarker(root, existing);
  const scope = parseScope(
    await callShared(url, MCP.tools.allocateScope, {
      project,
      hint: basename(root),
    }),
  );
  return writeProjectMarker(root, scope);
}

export async function setupScope(state: string, scope: Scope, root: string) {
  const url = sharedUrl(state);
  if (!url) return registerScope(state, scope, root);
  const binding = writeProjectMarker(root, scope);
  await callShared(url, MCP.tools.allocateScope, parseScope(binding));
  return binding;
}
