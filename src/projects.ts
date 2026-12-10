import { randomUUID } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  openSync,
  closeSync,
  realpathSync,
  readFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, parse } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { identifier, object } from "./session-contract.ts";

export type Project = { id: string; name: string; aliases: string[] };
type Binding = { id: string; root: string };
type LegacyPlan = {
  projects: Project[];
  bindings: Binding[];
  skipped: { root: string; reason: string }[];
};

export function missing(e: unknown): boolean {
  return e instanceof Error && "code" in e && e.code === "ENOENT";
}

export function stateDirectory(env: NodeJS.ProcessEnv = process.env): string {
  const dir =
    env.SESSION_SEARCH_STATE_DIR ??
    join(
      env.XDG_STATE_HOME || join(homedir(), ".local", "state"),
      "session-search",
    );
  if (!isAbsolute(dir))
    throw new Error("session DB directory must be absolute");
  return dir;
}

function privatePath(path: string, kind: "directory" | "file"): void {
  const st = lstatSync(path);
  if (
    !(kind === "directory"
      ? st.isDirectory()
      : st.isFile() && st.nlink === 1) ||
    (process.getuid && (st.uid !== process.getuid() || (st.mode & 0o077) !== 0))
  )
    throw new Error("session DB state must be private and must not be linked");
}

export function openDatabase(
  path: string,
  writable: boolean,
): DatabaseSync | null {
  const directory = dirname(path);
  if (writable) mkdirSync(directory, { recursive: true, mode: 0o700 });
  try {
    privatePath(directory, "directory");
    if (writable) {
      try {
        closeSync(openSync(path, "wx", 0o600));
      } catch (e) {
        if (!(e instanceof Error && "code" in e && e.code === "EEXIST"))
          throw e;
      }
    }
    privatePath(path, "file");
  } catch (e) {
    if (!writable && missing(e)) return null;
    throw e;
  }
  const db = new DatabaseSync(path, {
    readOnly: !writable,
    enableForeignKeyConstraints: true,
  });
  try {
    db.exec("PRAGMA busy_timeout=500;");
    return db;
  } catch (e) {
    db.close();
    throw e;
  }
}

export function transaction<T>(db: DatabaseSync, run: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = run();
    db.exec("COMMIT");
    return result;
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

function catalog(state: string, writable: boolean): DatabaseSync | null {
  const db = openDatabase(join(state, "projects.sqlite"), writable);
  if (db && writable) {
    try {
      db.exec(`
        CREATE TABLE IF NOT EXISTS projects (
          project_id TEXT PRIMARY KEY, name TEXT NOT NULL, aliases TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS roots (
          root TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(project_id),
          local_identity TEXT NOT NULL
        );
      `);
    } catch (e) {
      db.close();
      throw e;
    }
  }
  return db;
}

function directory(path: string): string {
  if (!isAbsolute(path)) throw new Error("project path must be absolute");
  const root = realpathSync(path);
  if (!lstatSync(root).isDirectory())
    throw new Error("project path is not a directory");
  return root;
}

function directoryIdentity(path: string): string {
  const st = lstatSync(path, { bigint: true });
  if (!st.isDirectory()) throw new Error("project path is not a directory");
  return `${st.dev}:${st.ino}:${st.birthtimeNs}`;
}

function projectId(value: unknown): string {
  const id = identifier(value);
  if (!/^project_[A-Za-z0-9-]+$/.test(id))
    throw new Error("invalid project ID");
  return id;
}

function projectName(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length > 180 ||
    !value.trim() ||
    /\p{Cc}/u.test(value)
  )
    throw new Error("invalid project name");
  return value.trim();
}

export function resolveProject(cwd: string, state: string): string | null {
  let path: string;
  try {
    path = directory(cwd);
  } catch (e) {
    if (missing(e)) return null;
    throw e;
  }
  const db = catalog(state, false);
  if (!db) return null;
  try {
    const lookup = db.prepare(
      "SELECT project_id, local_identity FROM roots WHERE root=?",
    );
    for (;;) {
      const match = lookup.get(path);
      if (match) {
        // A new checkout at a previously registered path is not implicitly trusted.
        if (match.local_identity !== directoryIdentity(path)) return null;
        return projectId(match.project_id);
      }
      // A nested unregistered repository (including linked worktrees) is a boundary.
      try {
        lstatSync(join(path, ".git"));
        return null;
      } catch (e) {
        if (!missing(e)) throw e;
      }
      const parent = dirname(path);
      if (parent === path) return null;
      path = parent;
    }
  } finally {
    db.close();
  }
}

function bind(db: DatabaseSync, binding: Binding): void {
  if (parse(binding.root).root === binding.root)
    throw new Error("cannot register a filesystem root");
  const old = db
    .prepare("SELECT project_id FROM roots WHERE root=?")
    .get(binding.root);
  if (old && old.project_id !== binding.id)
    throw new Error("root already belongs to a different project");
  db.prepare(`
    INSERT INTO roots(root, project_id, local_identity) VALUES (?, ?, ?)
    ON CONFLICT(root) DO UPDATE SET local_identity=excluded.local_identity
  `).run(binding.root, binding.id, directoryIdentity(binding.root));
}

export function registerProject(
  state: string,
  nameOrId: string,
  path: string,
  link: boolean,
): Project {
  const root = directory(path);
  const db = catalog(state, true);
  if (!db) throw new Error("catalog unavailable");
  try {
    return transaction(db, () => {
      if (link) {
        const id = projectId(nameOrId);
        const row = db
          .prepare("SELECT name, aliases FROM projects WHERE project_id=?")
          .get(id);
        if (!row) throw new Error("unknown project");
        bind(db, { id, root });
        return {
          id,
          name: projectName(row.name),
          aliases: JSON.parse(String(row.aliases)),
        };
      }
      const id = `project_${randomUUID()}`;
      const name = projectName(nameOrId);
      db.prepare("INSERT INTO projects VALUES (?, ?, '[]')").run(id, name);
      bind(db, { id, root });
      return { id, name, aliases: [] };
    });
  } finally {
    db.close();
  }
}

export function listProjects(state: string) {
  const db = catalog(state, false);
  if (!db) return [];
  try {
    const roots = db.prepare(
      "SELECT root FROM roots WHERE project_id=? ORDER BY root",
    );
    return db
      .prepare(
        "SELECT project_id, name, aliases FROM projects ORDER BY name, project_id",
      )
      .all()
      .map((row) => ({
        id: row.project_id,
        name: row.name,
        aliases: JSON.parse(String(row.aliases)),
        roots: roots.all(row.project_id ?? null).map((r) => r.root),
      }));
  } finally {
    db.close();
  }
}

export function planLegacy(path: string): LegacyPlan {
  const data = object(JSON.parse(readFileSync(path, "utf8")));
  const projects = Object.entries(object(data.projects)).map(([id, value]) => {
    const p = object(value);
    if (p.projectId !== id || !Array.isArray(p.aliases))
      throw new Error("invalid legacy project");
    return {
      id: projectId(id),
      name: projectName(p.name),
      aliases: p.aliases.map(projectName),
    };
  });
  const ids = new Set(projects.map((p) => p.id));
  const bindings = new Map<string, Binding>();
  const conflicts = new Set<string>();
  const skipped: LegacyPlan["skipped"] = [];
  for (const [scopeId, value] of Object.entries(object(data.scopes))) {
    const s = object(value);
    const marker = typeof s.markerPath === "string" ? s.markerPath : "";
    if (
      s.scopeId !== scopeId ||
      typeof s.projectId !== "string" ||
      !ids.has(s.projectId) ||
      !isAbsolute(marker)
    ) {
      skipped.push({ root: marker, reason: "invalid-binding" });
      continue;
    }
    try {
      const st = lstatSync(marker);
      if (!st.isFile() || st.size > 16 * 1024)
        throw new Error("invalid marker");
      const m = object(JSON.parse(readFileSync(marker, "utf8")));
      if (
        m.version !== 2 ||
        m.projectId !== s.projectId ||
        m.scopeId !== scopeId
      )
        throw new Error("binding mismatch");
      const root = directory(dirname(marker));
      if (parse(root).root === root) throw new Error("filesystem root");
      const old = bindings.get(root);
      if (old && old.id !== s.projectId) conflicts.add(root);
      bindings.set(root, { id: s.projectId, root });
    } catch {
      skipped.push({ root: dirname(marker), reason: "unverified-marker" });
    }
  }
  for (const root of conflicts) {
    bindings.delete(root);
    skipped.push({ root, reason: "conflicting-projects" });
  }
  return { projects, bindings: [...bindings.values()], skipped };
}

export function importLegacy(
  state: string,
  path: string,
  apply: boolean,
): LegacyPlan {
  const plan = planLegacy(path);
  if (!apply) return plan;
  const db = catalog(state, true);
  if (!db) throw new Error("catalog unavailable");
  try {
    transaction(db, () => {
      const insert = db.prepare(
        "INSERT OR IGNORE INTO projects VALUES (?, ?, ?)",
      );
      for (const p of plan.projects)
        insert.run(p.id, p.name, JSON.stringify(p.aliases));
      for (const b of plan.bindings) bind(db, b);
    });
    return plan;
  } finally {
    db.close();
  }
}
