import { lstatSync } from "node:fs";
import { basename, join, parse } from "node:path";
import {
  type ScopeBinding,
  directory,
  directoryIdentity,
  key,
  openDatabase,
  registerScopes,
  suggestedKey,
} from "./projects.ts";

type Source = {
  binding: ScopeBinding;
  oldProject: string;
  identity: string;
};
type Plan = {
  bindings: ScopeBinding[];
  skipped: { root: string; reason: string }[];
  legacyIndexes: string[];
};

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

export function importRegistered(state: string, apply: boolean): Plan {
  const plan = result();
  const db = openDatabase(join(state, "projects.sqlite"), false);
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
      const path = join(state, "projects", project_id, "sessions.sqlite");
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
  if (apply) {
    registerScopes(state, plan.bindings, ({ root }) => {
      if (directoryIdentity(root) !== selected.get(root)?.identity)
        throw new Error("source changed; retry the preview");
    });
  }
  return plan;
}
