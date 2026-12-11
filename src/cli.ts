#!/usr/bin/env node
import { stdin } from "node:process";
import { readPiSnapshot } from "./pi-log.ts";
import {
  importLegacy,
  listProjects,
  registerProject,
  stateDirectory,
} from "./projects.ts";
import { MAX_INPUT } from "./session-contract.ts";
import { ingestSession, querySessions } from "./sessions.ts";

const help = `session-search ingest                     # v1 session JSON on stdin
session-search ingest --pi SESSION.jsonl   # import an existing Pi log
session-search query                      # query JSON on stdin, bound to cwd
session-search project list
session-search project add NAME [PATH]
session-search project link PROJECT_ID [PATH]
session-search project import-legacy CATALOG.json [--apply]
  Preview by default; --apply writes .session-search.json and removes verified .pi-memory-scope.json files.`;

async function readInput(): Promise<unknown> {
  const buffers: Buffer[] = [];
  let bytes = 0;
  for await (const part of stdin) {
    const buf = Buffer.isBuffer(part) ? part : Buffer.from(part);
    bytes += buf.length;
    if (bytes > MAX_INPUT) throw new Error("input too large");
    buffers.push(buf);
  }
  return JSON.parse(Buffer.concat(buffers).toString("utf8"));
}

async function run(args: string[]) {
  const [command, action, value, path] = args;
  const state = stateDirectory();
  if (command === "ingest") {
    if (args.length === 1) return ingestSession(state, await readInput());
    if (args.length === 3 && action === "--pi" && value)
      return ingestSession(state, await readPiSnapshot(value));
  }
  if (command === "query" && args.length === 1)
    return querySessions(state, process.cwd(), await readInput());
  if (command === "project") {
    if (action === "list" && args.length === 2) return listProjects(state);
    if ((action === "add" || action === "link") && value && args.length <= 4) {
      const { resolve } = await import("node:path");
      return registerProject(
        state,
        value,
        resolve(path ?? "."),
        action === "link",
      );
    }
    if (
      action === "import-legacy" &&
      value &&
      (args.length === 3 || (args.length === 4 && path === "--apply"))
    )
      return importLegacy(state, value, path === "--apply");
  }
  throw new Error("invalid usage (see --help)");
}

const args = process.argv.slice(2);
if (args[0] === "--help" || !args.length) {
  process.stdout.write(`${help}\n`);
} else {
  try {
    process.stdout.write(`${JSON.stringify(await run(args))}\n`);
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
