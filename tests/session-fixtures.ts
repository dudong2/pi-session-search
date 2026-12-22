import { type Scope, resolveScope } from "../src/projects.ts";
import { parseSnapshot } from "../src/session-contract.ts";
import { indexScopeSnapshot, queryProject } from "../src/sessions.ts";

export function ingestSession(state: string, input: unknown, target?: Scope) {
  const snapshot = parseSnapshot(input);
  const scope = target ?? resolveScope(snapshot.cwd);
  if (!scope) return { status: "unregistered" as const };
  return indexScopeSnapshot(state, snapshot, scope);
}

export function querySessions(
  state: string,
  cwd: string,
  query: unknown,
  additionalProjects: readonly string[] = [],
) {
  const scope = resolveScope(cwd);
  if (!scope) return { status: "unregistered" as const };
  return queryProject(state, scope.project, query, additionalProjects);
}
