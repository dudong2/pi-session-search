import { basename, join } from "node:path";
import {
  ENV,
  MCP,
  PREVIOUS,
  PROJECT,
  STORAGE,
  TOOL_OUTPUT,
} from "./constants.ts";
import {
  type Scope,
  existingProjectMarker,
  listProjects,
  matchesScope,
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
  hasSessionToolTimeline,
  indexScopeSnapshot,
  indexToolOutput,
  indexToolResults,
  queryProject,
} from "./sessions.ts";
import type { prepareToolOutput } from "./tool-outputs.ts";
import type { ArchiveResult, ArchivedResult } from "./tool-result-archive.ts";
import { archiveTranscriptResults } from "./transcript-archive.ts";
import { readTranscriptSnapshot } from "./transcript-log.ts";

function sharedUrl(state: string) {
  const url =
    process.env[ENV.mcpUrl] ??
    process.env[PREVIOUS.mcpUrlEnv] ??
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
    throw new Error("shared pi-session-search MCP tool failed");
  const block = object(result.content[0]);
  if (block.type !== "text" || typeof block.text !== "string")
    throw new Error("invalid shared pi-session-search MCP result");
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
      `shared pi-session-search MCP returned HTTP ${response.status}`,
    );
  return mcpResult(await response.json());
}

function indexArgs(selection: Scope, snapshot: SessionSnapshot) {
  const { version, sessionId, messages, toolTimeline } = snapshot;
  return {
    selection: parseScope(selection),
    snapshot: { version, sessionId, messages, ...(toolTimeline ? { toolTimeline } : {}) },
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
  throw new Error("invalid shared pi-session-search indexing result");
}

async function archiveResultBatch(
  state: string,
  selection: Scope,
  sessionId: string,
  results: ArchiveResult[],
): Promise<ArchivedResult[]> {
  const url = sharedUrl(state);
  if (!url) return indexToolResults(state, selection, sessionId, results);
  const data = object(await callShared(url, MCP.tools.archiveOutputs, { selection: parseScope(selection), sessionId, results }));
  if (!Array.isArray(data.archived)) throw new Error("invalid shared tool archive result");
  const expected = new Set(results.map((r) => r.entryId));
  return data.archived.map((value) => {
    const item = object(value);
    const entryId = identifier(item.entryId);
    const ref = object(item.outputRef);
    const scope = parseScope(ref);
    if (!expected.delete(entryId) || !sameScope(scope, selection))
      throw new Error("unexpected shared tool archive reference");
    return { entryId, outputRef: { ...scope, id: identifier(ref.id) } };
  });
}

export async function savePiTranscript(
  state: string,
  file: string,
  target?: Scope,
  options: { includeTools?: boolean; requireMatchingScope?: boolean } = {},
) {
  let selected: Scope | null | undefined;
  const select = (cwd: string) => {
    if (selected !== undefined) return selected;
    selected = target && options.requireMatchingScope && !matchesScope(cwd, target)
      ? null : target ?? resolveScope(cwd);
    return selected;
  };
  const snapshot = await readTranscriptSnapshot(file, {
    includeTools: options.includeTools,
    archive: async (snapshot, bodies) => {
      const scope = select(snapshot.cwd);
      if (!scope) return;
      await archiveTranscriptResults(snapshot, bodies, (results) =>
        archiveResultBatch(state, scope, snapshot.sessionId, results),
      );
    },
  });
  const scope = select(snapshot.cwd);
  return scope ? saveSession(state, scope, snapshot) : { status: "unregistered" as const };
}

export async function storedToolTimeline(state: string, selection: Scope, sessionId: string) {
  const url = sharedUrl(state);
  if (!url) return hasSessionToolTimeline(state, selection, sessionId);
  const data = object(await callShared(
    url,
    MCP.tools.hasToolTimeline,
    { selection: parseScope(selection), sessionId: identifier(sessionId) },
    AbortSignal.timeout(TOOL_OUTPUT.writeTimeoutMs),
  ));
  if (typeof data.enabled !== "boolean" || data.archiveResults !== true)
    throw new Error("shared server does not support tool result archiving");
  return data.enabled;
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
    throw new Error("invalid shared pi-session-search project list");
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
