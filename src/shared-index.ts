import { spawnSync } from "node:child_process";
import { basename } from "node:path";
import {
  type Scope,
  listProjects,
  parseScope,
  readScopeMarker,
  registerProject,
  registerScope,
  writeProjectMarker,
} from "./projects.ts";
import { type SessionSnapshot, object } from "./session-contract.ts";
import { indexScopeSnapshot, queryProject } from "./sessions.ts";

function sharedUrl() {
  const url = process.env.SESSION_SEARCH_MCP_URL;
  if (!url) return;
  const endpoint = new URL(url);
  if (
    endpoint.protocol !== "http:" ||
    endpoint.hostname !== "127.0.0.1" ||
    endpoint.pathname !== "/mcp" ||
    endpoint.username ||
    endpoint.password ||
    endpoint.search ||
    endpoint.hash
  )
    throw new Error(
      "SESSION_SEARCH_MCP_URL must point to http://127.0.0.1:PORT/mcp",
    );
  return endpoint.href;
}

const headers = {
  "content-type": "application/json",
  accept: "application/json, text/event-stream",
  "mcp-protocol-version": "2025-11-25",
};

function mcpRequest(name: string, args: object) {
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
  name: string,
  args: object,
  signal?: AbortSignal,
) {
  const timeout = AbortSignal.timeout(10_000);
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
  const url = sharedUrl();
  if (!url) return indexScopeSnapshot(state, snapshot, selection, options);
  const data = object(
    await callShared(url, "session_ingest", {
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
  const url = sharedUrl();
  if (!url) return indexScopeSnapshot(state, snapshot, selection);
  // OMP can exit as soon as its final hook returns.
  const result = spawnSync(
    "curl",
    [
      "--disable",
      "--silent",
      "--show-error",
      "--fail",
      "--max-time",
      "10",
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
      input: mcpRequest("session_ingest", indexArgs(selection, snapshot)),
      encoding: "utf8",
      timeout: 11_000,
    },
  );
  if (result.status !== 0)
    throw new Error("could not write to shared session-search MCP via curl");
  return mcpResult(JSON.parse(result.stdout));
}

export async function searchProject(
  state: string,
  project: string,
  input: unknown,
  additionalProjects: readonly string[] = [],
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const url = sharedUrl();
  return url
    ? callShared(
        url,
        "session_query",
        { ...object(input), project, additionalProjects },
        signal,
      )
    : queryProject(state, project, input, additionalProjects);
}

export async function searchProjects(
  state: string,
): Promise<ReturnType<typeof listProjects>> {
  const url = sharedUrl();
  if (!url) return listProjects(state);
  const result = await callShared(url, "session_projects", {});
  if (!Array.isArray(result))
    throw new Error("invalid shared session-search project list");
  return result;
}

export async function setupProject(
  state: string,
  project: string,
  root: string,
) {
  const url = sharedUrl();
  if (!url) return registerProject(state, project, root);
  const existing = readScopeMarker(root);
  if (existing) {
    if ("disabled" in existing || existing.project !== project)
      throw new Error(
        "the existing .session-search.json conflicts with the selected project",
      );
    return writeProjectMarker(root, existing);
  }
  const scope = parseScope(
    await callShared(url, "session_allocate_scope", {
      project,
      hint: basename(root),
    }),
  );
  return writeProjectMarker(root, scope);
}

export async function setupScope(state: string, scope: Scope, root: string) {
  const url = sharedUrl();
  if (!url) return registerScope(state, scope, root);
  const binding = writeProjectMarker(root, scope);
  await callShared(url, "session_allocate_scope", parseScope(binding));
  return binding;
}
