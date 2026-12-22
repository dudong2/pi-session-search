#!/usr/bin/env node
import { resolve } from "node:path";
import { stdin } from "node:process";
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
import { parseSnapshot } from "./session-contract.ts";
import {
  saveSession,
  searchProject,
  searchProjects,
  setupProject,
  setupScope,
} from "./shared-index.ts";
import { bulkIngestTranscripts } from "./transcript-bulk.ts";
import {
  type TranscriptHarness,
  readTranscriptSnapshot,
} from "./transcript-log.ts";

const help = `session-search ingest [--pi SESSION.jsonl | --omp SESSION.jsonl | --codex ROLLOUT.jsonl] [--scope PROJECT/SCOPE]
  Reads a v1 snapshot on stdin without a transcript flag. --scope sets the logical destination.
session-search ingest (--pi-dir | --omp-dir | --codex-dir) DIRECTORY [--map MAPPINGS.json] [--apply]
  Preview by default. --apply requires every selected session to be mapped and readable.
  OMP directory imports read main sessions, not nested subagents or tool journals.
session-search codex-start | codex-stop    # Codex hook JSON on stdin
session-search mcp                         # Current project's session_query over stdio
session-search mcp --http [PORT]           # Shared server on 127.0.0.1 (default: 7339)
session-search query [--project KEY]...   # query JSON on stdin; add projects explicitly
session-search project list
session-search project add PROJECT [--path PATH]  # allocate a scope for a new folder
session-search project add PROJECT SCOPE [PATH]
session-search project restore [PATH]     # add an existing marker's keys to the local project list
session-search project skip [PATH]
session-search project import-registered [--apply]
session-search project import-legacy CATALOG.json [--apply]
  Both preview by default. --apply registers roots without moving indexes or importing logs.
  Legacy --apply also removes verified .pi-memory-scope.json files.`;

const MAX_STDIN_BYTES = 32 * 1024 * 1024;

async function readInput(): Promise<unknown> {
  const buffers: Buffer[] = [];
  let bytes = 0;
  for await (const part of stdin) {
    const buf = Buffer.isBuffer(part) ? part : Buffer.from(part);
    bytes += buf.length;
    if (bytes > MAX_STDIN_BYTES)
      throw new Error("JSON on stdin exceeds 32 MiB");
    buffers.push(buf);
  }
  return JSON.parse(Buffer.concat(buffers).toString("utf8"));
}

function usage(): never {
  throw new Error("invalid usage (see --help)");
}

async function ingestDirectory(
  harness: TranscriptHarness,
  state: string,
  args: string[],
) {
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
  const report = await bulkIngestTranscripts(
    harness,
    state,
    resolve(root),
    map,
    apply,
  );
  if (report.status === "blocked" || report.status === "incomplete")
    process.exitCode = 1;
  return report;
}

const transcriptHarnesses = ["pi", "omp", "codex"] as const;

async function ingest(state: string, args: string[]) {
  const bulk = transcriptHarnesses.find((h) => args[0] === `--${h}-dir`);
  if (bulk) return ingestDirectory(bulk, state, args.slice(1));
  let file: { path: string; harness: TranscriptHarness } | undefined;
  let target: Scope | undefined;
  for (let i = 0; i < args.length; i += 2) {
    const value = args[i + 1];
    if (!value || value.startsWith("--")) return usage();
    const flag = args[i];
    const harness = transcriptHarnesses.find((h) => flag === `--${h}`);
    if (harness && file === undefined) {
      file = { path: value, harness };
    } else if (flag === "--scope" && target === undefined) {
      const [project, scope, ...rest] = value.split("/");
      if (rest.length) return usage();
      target = parseScope({ project, scope });
    } else return usage();
  }
  const snapshot = file
    ? await readTranscriptSnapshot(file.harness, file.path)
    : parseSnapshot(await readInput());
  const scope = target ?? resolveScope(snapshot.cwd);
  return scope
    ? saveSession(state, scope, snapshot)
    : { status: "unregistered" };
}

async function run(args: string[]) {
  const [command, action, value, extra, path] = args;
  const state = stateDirectory();
  if (command === "codex-start" && args.length === 1) {
    const { onCodexStart } = await import("./codex.ts");
    return onCodexStart(await readInput(), [
      process.execPath,
      process.argv[1] ?? "session-search",
    ]);
  }
  if (command === "ingest") return ingest(state, args.slice(1));
  if (command === "codex-stop" && args.length === 1) {
    const { onCodexStop } = await import("./codex.ts");
    return onCodexStop(state, await readInput());
  }
  if (command === "mcp" && args.length === 1) {
    const { serveSessionSearch } = await import("./mcp.ts");
    serveSessionSearch(state, process.cwd());
    return;
  }
  if (command === "mcp" && action === "--http" && args.length <= 3) {
    if (value !== undefined && !/^\d{1,5}$/.test(value)) return usage();
    const port = Number(value ?? 7339);
    if (port > 65535) return usage();
    const { serveSharedSessionSearch } = await import("./mcp.ts");
    serveSharedSessionSearch(state, port);
    return;
  }
  if (command === "query") {
    const projects: string[] = [];
    for (let i = 1; i < args.length; i += 2) {
      if (args[i] !== "--project" || !args[i + 1]) return usage();
      projects.push(key(args[i + 1]));
    }
    const input = await readInput();
    const binding = resolveScope(process.cwd());
    return binding
      ? searchProject(state, binding.project, input, projects)
      : { status: "unregistered" };
  }
  if (command === "project") {
    if (action === "list" && args.length === 2) return searchProjects(state);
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
      if (!marker) throw new Error("no .session-search.json to restore");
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
    process.stderr.write(`session-search: ${message}\n`);
    process.exitCode = 1;
  }
}
