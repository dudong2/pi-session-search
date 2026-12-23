#!/usr/bin/env node
import { resolve } from "node:path";
import { stdin } from "node:process";
import {
  APP_NAME,
  MAX_STDIN_BYTES,
  MCP,
  MIB,
  PROJECT,
  SNAPSHOT,
} from "./constants.ts";
import { importLegacy, importRegistered } from "./migration.ts";
import {
  type Scope,
  key,
  parseScope,
  readScopeMarker,
  rememberScopeSkip,
  resolveScope,
  stateDirectory,
  suggestedProjectRoot,
} from "./projects.ts";
import { migrateScopeDatabases } from "./scope-migration.ts";
import { parseSnapshot } from "./session-contract.ts";
import {
  savePiTranscript,
  saveSession,
  listAvailableProjects,
  searchWorkspace,
  setupProject,
  setupScope,
} from "./shared-index.ts";
import { bulkIngestTranscripts } from "./transcript-bulk.ts";

const help = `${APP_NAME} ingest [--pi SESSION.jsonl [--include-tools]] [--scope PROJECT/SCOPE]
  Reads a v${SNAPSHOT.version} or v${SNAPSHOT.timelineVersion} snapshot on stdin without a transcript flag. --scope sets the logical destination.
${APP_NAME} ingest --pi-dir DIRECTORY [--map MAPPINGS.json] [--apply]
  Preview by default. --apply requires every selected session to be mapped and readable.
${APP_NAME} mcp                         # Current project's ${MCP.tools.query} over stdio
${APP_NAME} mcp --http [PORT]           # Shared server on ${MCP.host} (default: ${MCP.port})
${APP_NAME} setup [--port PORT] [--dry-run] # Install the shared server and configure Pi on macOS
${APP_NAME} migrate [--apply]          # Preview the scope DB upgrade; stop writers and back up before --apply
${APP_NAME} query [--project KEY]...   # query JSON on stdin; add projects explicitly
${APP_NAME} project list
${APP_NAME} project add PROJECT [--path PATH]  # allocate a scope for a new folder
${APP_NAME} project add PROJECT SCOPE [PATH]
${APP_NAME} project restore [PATH]     # add an existing marker's keys to the local project list
${APP_NAME} project skip [PATH]
${APP_NAME} project import-registered [--apply]
${APP_NAME} project import-legacy CATALOG.json [--apply]
  Both preview by default. --apply registers roots without moving indexes or importing logs.
  Legacy --apply also removes verified ${PROJECT.legacyMarker} files.`;

async function readInput(): Promise<unknown> {
  const buffers: Buffer[] = [];
  let bytes = 0;
  for await (const part of stdin) {
    const buf = Buffer.isBuffer(part) ? part : Buffer.from(part);
    bytes += buf.length;
    if (bytes > MAX_STDIN_BYTES)
      throw new Error(`JSON on stdin exceeds ${MAX_STDIN_BYTES / MIB} MiB`);
    buffers.push(buf);
  }
  return JSON.parse(Buffer.concat(buffers).toString("utf8"));
}

function usage(): never {
  throw new Error("invalid usage (see --help)");
}

async function ingestDirectory(state: string, args: string[]) {
  const [root, ...flags] = args;
  if (!root || root.startsWith("--")) return usage();
  let map: string | undefined;
  let apply = false;
  for (let i = 0; i < flags.length; i++) {
    if (flags[i] === "--apply" && !apply) apply = true;
    else if (flags[i] === "--map" && map === undefined) {
      const value = flags[++i];
      if (!value || value.startsWith("--")) return usage();
      map = value;
    } else return usage();
  }
  const report = await bulkIngestTranscripts(state, resolve(root), map, apply);
  if (report.status === "blocked" || report.status === "incomplete")
    process.exitCode = 1;
  return report;
}

async function ingest(state: string, args: string[]) {
  if (args[0] === "--pi-dir") return ingestDirectory(state, args.slice(1));
  let file: string | undefined;
  let target: Scope | undefined;
  let includeTools = false;
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (flag === "--include-tools" && !includeTools) {
      includeTools = true;
      continue;
    }
    const value = args[++i];
    if (!value || value.startsWith("--")) return usage();
    if (flag === "--pi" && file === undefined) {
      file = value;
    } else if (flag === "--scope" && target === undefined) {
      const [project, scope, ...rest] = value.split("/");
      if (rest.length) return usage();
      target = parseScope({ project, scope });
    } else return usage();
  }
  if (includeTools && !file) return usage();
  if (file) return savePiTranscript(state, file, target, { includeTools });
  const snapshot = parseSnapshot(await readInput());
  const scope = target ?? resolveScope(snapshot.cwd);
  return scope
    ? saveSession(state, scope, snapshot)
    : { status: "unregistered" };
}

async function run(args: string[]) {
  const [command, action, value, extra, path] = args;
  const state = stateDirectory();
  if (command === "setup") {
    let port: number = MCP.port;
    let dryRun = false;
    for (let i = 1; i < args.length; i++) {
      if (args[i] === "--dry-run" && !dryRun) dryRun = true;
      else if (args[i] === "--port" && /^\d{1,5}$/.test(args[i + 1] ?? ""))
        port = Number(args[++i]);
      else return usage();
    }
    if (port < 1 || port > MCP.maxPort || !process.argv[1]) return usage();
    const { setup } = await import("./setup.ts");
    return setup(state, process.argv[1], port, dryRun);
  }
  if (command === "migrate") {
    if (args.length !== 1 && !(args.length === 2 && action === "--apply"))
      return usage();
    return migrateScopeDatabases(state, action === "--apply");
  }
  if (command === "ingest") return ingest(state, args.slice(1));
  if (command === "mcp" && args.length === 1) {
    const { servePiSessionSearch } = await import("./mcp.ts");
    servePiSessionSearch(state, process.cwd());
    return;
  }
  if (command === "mcp" && action === "--http" && args.length <= 3) {
    if (value !== undefined && !/^\d{1,5}$/.test(value)) return usage();
    const port = Number(value ?? MCP.port);
    if (port > MCP.maxPort) return usage();
    const { serveSharedPiSessionSearch } = await import("./mcp.ts");
    serveSharedPiSessionSearch(state, port);
    return;
  }
  if (command === "query") {
    const projects: string[] = [];
    for (let i = 1; i < args.length; i += 2) {
      if (args[i] !== "--project" || !args[i + 1]) return usage();
      projects.push(key(args[i + 1]));
    }
    return searchWorkspace(state, process.cwd(), await readInput(), projects);
  }
  if (command === "project") {
    if (action === "list" && args.length === 2)
      return listAvailableProjects(state);
    if (action === "add" && value) {
      if (args.length === 3)
        return setupProject(state, value, suggestedProjectRoot(process.cwd()));
      if (extra === "--path") {
        if (args.length !== 5 || !path) return usage();
        return setupProject(state, value, resolve(path));
      }
      if (extra && args.length <= 5)
        return setupScope(
          state,
          { project: value, scope: extra },
          resolve(path ?? "."),
        );
    }
    if (action === "skip" && args.length <= 3) {
      rememberScopeSkip(suggestedProjectRoot(resolve(value ?? ".")));
      return;
    }
    if (action === "restore" && args.length <= 3) {
      const root = suggestedProjectRoot(resolve(value ?? "."));
      const marker = readScopeMarker(root);
      if (!marker) throw new Error(`no ${PROJECT.marker} to restore`);
      if ("disabled" in marker)
        throw new Error("disabled marker has no project to restore");
      return setupScope(state, marker, root);
    }
    if (
      action === "import-registered" &&
      (args.length === 2 || (args.length === 3 && value === "--apply"))
    )
      return importRegistered(state, value === "--apply");
    if (
      action === "import-legacy" &&
      value &&
      (args.length === 3 || (args.length === 4 && extra === "--apply"))
    )
      return importLegacy(state, value, extra === "--apply");
  }
  return usage();
}

const args = process.argv.slice(2);
if (args[0] === "--help" || !args.length) {
  process.stdout.write(`${help}\n`);
} else {
  try {
    const result = await run(args);
    if (result !== undefined)
      process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch (error) {
    const message =
      error instanceof SyntaxError
        ? "invalid JSON"
        : error instanceof Error && "code" in error
          ? String(error.code)
          : error instanceof Error
            ? error.message
            : "unknown error";
    process.stderr.write(`${APP_NAME}: ${message}\n`);
    process.exitCode = 1;
  }
}
