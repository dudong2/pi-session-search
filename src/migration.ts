import {
  type BigIntStats,
  lstatSync,
  readFileSync,
  realpathSync,
  unlinkSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, parse } from "node:path";
import { PROJECT, STORAGE } from "./constants.ts";
import {
  type ScopeBinding,
  directory,
  key,
  openDatabase,
  readMarker,
  readScopeMarker,
  registerScopes,
  sameScope,
  suggestedKey,
} from "./projects.ts";
import { identifier, object } from "./session-contract.ts";

type Source = {
  binding: ScopeBinding;
  oldProject: string;
  identity: string;
  legacy?: BigIntStats;
};
type Plan = {
  bindings: ScopeBinding[];
  skipped: { root: string; reason: string }[];
  legacyIndexes: string[];
};
type LegacyPlan = Plan & { removed: string[] };

function result(): Plan {
  return { bindings: [], skipped: [], legacyIndexes: [] };
}

function plannedBinding(root: string, name: string): ScopeBinding {
  if (parse(root).root === root) throw new Error("invalid registration root");
  return {
    project: key(suggestedKey(name)),
    scope: key(suggestedKey(basename(root))),
    root,
  };
}

function selectDistinct(sources: Source[], plan: Plan) {
  const projects = new Map<string, Set<string>>();
  const pairs = new Map<string, Set<string>>();
  const roots = new Map<string, Set<string>>();
  const add = (storage: Map<string, Set<string>>, k: string, value: string) => {
    const set = storage.get(k) ?? new Set<string>();
    set.add(value);
    storage.set(k, set);
  };
  for (const {
    binding: { project, scope, root },
    oldProject,
  } of sources) {
    const pair = `${project}/${scope}`;
    add(projects, project, oldProject);
    add(pairs, pair, root);
    add(roots, root, pair);
  }
  const selected = new Map<string, Source>();
  for (const source of sources) {
    const { root, project, scope } = source.binding;
    if (
      projects.get(project)?.size !== 1 ||
      pairs.get(`${project}/${scope}`)?.size !== 1 ||
      roots.get(root)?.size !== 1
    ) {
      plan.skipped.push({ root, reason: "ambiguous-project-or-scope-key" });
    } else {
      selected.set(root, source);
    }
  }
  plan.bindings = [...selected.values()].map(({ binding }) => binding);
  return selected;
}

export function directoryIdentity(path: string): string {
  const st = lstatSync(path, { bigint: true });
  if (!st.isDirectory()) throw new Error("project path is not a directory");
  return `${st.dev}:${st.ino}:${st.birthtimeNs}`;
}

function unchangedSource(source: Source) {
  const { root } = source.binding;
  if (directoryIdentity(root) !== source.identity) return false;
  const before = source.legacy;
  if (!before) return true;
  const after = lstatSync(join(root, PROJECT.legacyMarker), {
    bigint: true,
    throwIfNoEntry: false,
  });
  return (
    !!after &&
    after.isFile() &&
    before.dev === after.dev &&
    before.ino === after.ino &&
    before.size === after.size &&
    before.mtimeNs === after.mtimeNs &&
    before.ctimeNs === after.ctimeNs
  );
}

function registerPlan(
  state: string,
  plan: Plan,
  selected: Map<string, Source>,
) {
  registerScopes(state, plan.bindings, ({ root }) => {
    const source = selected.get(root);
    if (!source || !unchangedSource(source))
      throw new Error("source changed; retry the preview");
  });
}

function removeLegacyMarkers(plan: LegacyPlan, selected: Map<string, Source>) {
  for (const source of selected.values()) {
    if (!source.legacy) continue;
    const { root } = source.binding;
    try {
      const marker = readScopeMarker(root);
      if (
        !marker ||
        "disabled" in marker ||
        !sameScope(marker, source.binding)
      ) {
        plan.skipped.push({ root, reason: "migration-verification-failed" });
        continue;
      }
      if (!unchangedSource(source)) {
        plan.skipped.push({ root, reason: "legacy-marker-changed" });
        continue;
      }
      const path = join(root, PROJECT.legacyMarker);
      unlinkSync(path);
      plan.removed.push(path);
    } catch {
      plan.skipped.push({ root, reason: "legacy-marker-cleanup-failed" });
    }
  }
}

export function importLegacy(
  state: string,
  path: string,
  apply: boolean,
): LegacyPlan {
  const catalogPath = realpathSync(path);
  const data = object(JSON.parse(readFileSync(catalogPath, "utf8")));
  const names = new Map(
    Object.entries(object(data.projects)).map(([id, value]) => {
      const entry = object(value);
      if (entry.projectId !== id || typeof entry.name !== "string")
        throw new Error("invalid legacy project");
      return [id, entry.name];
    }),
  );
  const plan: LegacyPlan = { ...result(), removed: [] };
  const sources: Source[] = [];
  for (const [scopeId, value] of Object.entries(object(data.scopes))) {
    const entry = object(value);
    const path = typeof entry.markerPath === "string" ? entry.markerPath : "";
    const oldProject =
      typeof entry.projectId === "string" ? entry.projectId : "";
    const name = names.get(oldProject);
    if (
      entry.scopeId !== scopeId ||
      !name ||
      !isAbsolute(path) ||
      basename(path) !== PROJECT.legacyMarker
    ) {
      plan.skipped.push({ root: path, reason: "invalid-binding" });
      continue;
    }
    try {
      identifier(scopeId);
      const root = directory(dirname(path));
      const markerPath = join(root, PROJECT.legacyMarker);
      if (markerPath === catalogPath)
        throw new Error("the catalog is not a source marker");
      const identity = directoryIdentity(root);
      const found = readMarker(markerPath, PROJECT.maxLegacyMarkerBytes);
      if (
        found?.marker.version !== 2 ||
        found.marker.projectId !== oldProject ||
        found.marker.scopeId !== scopeId
      )
        throw new Error("invalid legacy marker");
      sources.push({
        binding: plannedBinding(root, name),
        oldProject,
        identity,
        legacy: found.stat,
      });
    } catch {
      plan.skipped.push({
        root: dirname(path),
        reason: "unverified-marker-or-key",
      });
    }
  }
  const selected = selectDistinct(sources, plan);
  if (apply) {
    registerPlan(state, plan, selected);
    removeLegacyMarkers(plan, selected);
  }
  return plan;
}

export function importRegistered(state: string, apply: boolean): Plan {
  const plan = result();
  const db = openDatabase(join(state, STORAGE.legacyCatalog), false);
  if (!db) return plan;
  const sources: Source[] = [];
  try {
    for (const { project_id } of db
      .prepare("SELECT project_id FROM projects ORDER BY project_id")
      .all()) {
      if (
        typeof project_id !== "string" ||
        !/^project_[A-Za-z0-9-]+$/.test(project_id)
      )
        continue;
      const path = join(
        state,
        STORAGE.projectsDirectory,
        project_id,
        STORAGE.sessionsDatabase,
      );
      if (lstatSync(path, { throwIfNoEntry: false })?.isFile())
        plan.legacyIndexes.push(path);
    }
    for (const row of db
      .prepare(
        "SELECT r.root,r.project_id,r.local_identity,p.name FROM roots r JOIN projects p ON p.project_id=r.project_id ORDER BY r.root",
      )
      .all()) {
      if (
        typeof row.root !== "string" ||
        typeof row.project_id !== "string" ||
        typeof row.name !== "string"
      )
        continue;
      try {
        const root = directory(row.root);
        const identity = directoryIdentity(root);
        if (root !== row.root || identity !== row.local_identity)
          throw new Error("unverified root");
        sources.push({
          binding: plannedBinding(root, row.name),
          oldProject: row.project_id,
          identity,
        });
      } catch {
        plan.skipped.push({ root: row.root, reason: "unverified-root-or-key" });
      }
    }
  } finally {
    db.close();
  }
  const selected = selectDistinct(sources, plan);
  if (apply) registerPlan(state, plan, selected);
  return plan;
}
