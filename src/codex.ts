import { isAbsolute } from "node:path";
import { resolveScope, sameScope } from "./projects.ts";
import { identifier, object } from "./session-contract.ts";
import { indexScopeSnapshot } from "./sessions.ts";
import {
  readTranscriptHeader,
  readTranscriptSnapshot,
} from "./transcript-log.ts";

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
  const scope = resolveScope(cwd, state);
  if (!scope) return;
  const head = await readTranscriptHeader("codex", path);
  if (!head) return;
  if (head.sessionId !== sessionId)
    throw new Error("Codex Stop session does not match its transcript");
  const origin = resolveScope(head.cwd, state);
  if (!origin || !sameScope(scope, origin)) return;
  const snapshot = await readTranscriptSnapshot("codex", path);
  if (snapshot.sessionId !== sessionId || snapshot.cwd !== head.cwd)
    throw new Error("Codex Stop transcript changed while reading");
  const current = resolveScope(cwd, state);
  const currentOrigin = resolveScope(snapshot.cwd, state);
  if (
    current &&
    currentOrigin &&
    sameScope(scope, current) &&
    sameScope(scope, currentOrigin)
  )
    indexScopeSnapshot(state, snapshot, current);
}
