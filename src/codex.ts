import { isAbsolute } from "node:path";
import {
  readScopeMarker,
  resolveScope,
  sameScope,
  suggestedProjectRoot,
} from "./projects.ts";
import { identifier, object } from "./session-contract.ts";
import { saveSession } from "./shared-index.ts";
import {
  readTranscriptHeader,
  readTranscriptSnapshot,
} from "./transcript-log.ts";

function quote(arg: string): string {
  return `'${arg.replaceAll("'", "'\\''")}'`;
}

export function onCodexStart(input: unknown, command: string[]) {
  const event = object(input);
  if (
    event.hook_event_name !== "SessionStart" ||
    typeof event.cwd !== "string" ||
    !isAbsolute(event.cwd)
  )
    return;
  const binding = resolveScope(event.cwd);
  if (
    !binding &&
    (event.source !== "startup" ||
      readScopeMarker(suggestedProjectRoot(event.cwd)))
  )
    return;
  const env = [
    "SESSION_SEARCH_MCP_URL",
    "SESSION_SEARCH_STATE_DIR",
    "XDG_STATE_HOME",
  ].flatMap((name) => {
    const value = process.env[name];
    return value ? [`${name}=${quote(value)}`] : [];
  });
  const cli = [...env, ...command.map(quote)].join(" ");
  const context = binding
    ? `Session Search is connected. Its project is ${JSON.stringify(binding.project)} and scope is ${JSON.stringify(binding.scope)}. Use this project for session_query if the tool asks for a project key.`
    : `Session Search has no .session-search.json for this workspace. Offer the user a one-time choice of project or skip. To list choices run ${cli} project list. After the user chooses, run ${cli} project add PROJECT with the chosen key from this workspace. After the user chooses to skip, run ${cli} project skip. Do not choose or register a project on their behalf before they answer.`;
  return {
    hookSpecificOutput: {
      hookEventName: "SessionStart",
      additionalContext: context,
    },
  };
}

export async function onCodexStop(state: string, input: unknown) {
  const event = object(input);
  if (event.hook_event_name !== "Stop" || event.transcript_path == null) return;
  const path = event.transcript_path;
  const cwd = event.cwd;
  if (
    typeof path !== "string" ||
    !isAbsolute(path) ||
    typeof cwd !== "string" ||
    !isAbsolute(cwd)
  )
    throw new Error("invalid Codex Stop paths");
  const sessionId = identifier(event.session_id);
  const scope = resolveScope(cwd);
  if (!scope) return;
  const head = await readTranscriptHeader("codex", path);
  if (!head) return;
  if (head.sessionId !== sessionId)
    throw new Error("Codex Stop session does not match its transcript");
  const origin = resolveScope(head.cwd);
  if (!origin || !sameScope(scope, origin)) return;
  const snapshot = await readTranscriptSnapshot("codex", path);
  if (snapshot.sessionId !== sessionId || snapshot.cwd !== head.cwd)
    throw new Error("Codex Stop transcript changed while reading");
  const current = resolveScope(cwd);
  const currentOrigin = resolveScope(snapshot.cwd);
  if (
    current &&
    currentOrigin &&
    sameScope(scope, current) &&
    sameScope(scope, currentOrigin)
  )
    await saveSession(state, current, snapshot);
}
