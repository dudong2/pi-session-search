import { randomUUID } from "node:crypto";
import {
  type BigIntStats,
  closeSync,
  constants,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, parse } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { identifier, object } from "./session-contract.ts";

export type Project = { id: string; name: string; aliases: string[] };
type Binding = { id: string; root: string; scopeId?: string };
export const SCOPE_MARKER = ".session-search.json";
const LEGACY_MARKER = ".pi-memory-scope.json";
type ScopeMarker = { version: 1; projectId: string; scopeId: string };
type CreatedMarker = { path: string; dev: bigint; ino: bigint };
type LegacySource = { stat: BigIntStats; rootIdentity: string };
type LegacyPlan = {
  projects: Project[];
  bindings: Binding[];
  skipped: { root: string; reason: string }[];
  removed: string[];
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

function gitBoundary(path: string): boolean {
  try {
    lstatSync(join(path, ".git"));
    return true;
  } catch (e) {
    if (!missing(e)) throw e;
    return false;
  }
}

export function suggestedProjectRoot(cwd: string): string {
  const fallback = directory(cwd);
  for (let path = fallback; ; path = dirname(path)) {
    if (gitBoundary(path)) return path;
    if (dirname(path) === path) return fallback;
  }
}

function resolveBinding(cwd: string, state: string): Binding | null {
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
        return { id: projectId(match.project_id), root: path };
      }
      // A nested unregistered repository (including linked worktrees) is a boundary.
      if (gitBoundary(path)) return null;
      const parent = dirname(path);
      if (parent === path) return null;
      path = parent;
    }
  } finally {
    db.close();
  }
}

function readMarker(path: string, maxBytes: number) {
  const invalid = `invalid ${parse(path).base}`;
  let fd: number;
  try {
    fd = openSync(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch (e) {
    if (missing(e)) return null;
    throw e;
  }
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (!stat.isFile() || stat.size > maxBytes) throw new Error(invalid);
    const data = Buffer.alloc(maxBytes + 1);
    let length = 0;
    while (length < data.length) {
      const read = readSync(fd, data, length, data.length - length, null);
      if (!read) break;
      length += read;
    }
    if (length > maxBytes) throw new Error(invalid);
    try {
      const marker = object(JSON.parse(data.toString("utf8", 0, length)));
      identifier(marker.scopeId);
      return { marker, stat };
    } catch {
      throw new Error(invalid);
    }
  } finally {
    closeSync(fd);
  }
}

function hasMatchingMarker(binding: Binding): boolean {
  const found = readMarker(join(binding.root, SCOPE_MARKER), 4096);
  if (!found) return false;
  const { marker } = found;
  if (marker.version !== 1) throw new Error(`invalid ${SCOPE_MARKER}`);
  if (
    marker.projectId !== binding.id ||
    (binding.scopeId !== undefined && marker.scopeId !== binding.scopeId)
  )
    throw new Error(
      `${SCOPE_MARKER} does not match the local project or scope binding`,
    );
  return true;
}

function ensureMarker(binding: Binding, created: CreatedMarker[]): void {
  if (hasMatchingMarker(binding)) return;
  const marker: ScopeMarker = {
    version: 1,
    projectId: binding.id,
    scopeId: binding.scopeId ?? `scope_${randomUUID()}`,
  };
  const path = join(binding.root, SCOPE_MARKER);
  const tempDir = mkdtempSync(join(binding.root, ".session-search-marker-"));
  const temp = join(tempDir, SCOPE_MARKER);
  try {
    writeFileSync(temp, `${JSON.stringify(marker, null, 2)}\n`, {
      mode: 0o600,
    });
    const { dev, ino } = lstatSync(temp, { bigint: true });
    try {
      // Publish the whole file atomically without replacing any existing marker.
      linkSync(temp, path);
    } catch (e) {
      if (hasMatchingMarker(binding)) return;
      throw e;
    }
    created.push({ path, dev, ino });
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

function withMarkers<T>(run: (created: CreatedMarker[]) => T): T {
  const created: CreatedMarker[] = [];
  try {
    return run(created);
  } catch (error) {
    for (const { path, dev, ino } of created) {
      try {
        const current = lstatSync(path, { bigint: true });
        if (current.dev === dev && current.ino === ino) unlinkSync(path);
      } catch (e) {
        if (!missing(e)) throw e;
      }
    }
    throw error;
  }
}

export function resolveProject(cwd: string, state: string): string | null {
  const binding = resolveBinding(cwd, state);
  if (!binding) return null;
  // Older catalog entries have no marker yet. A marker alone never authorizes a root.
  hasMatchingMarker(binding);
  return binding.id;
}

export function ensureRegisteredScope(cwd: string, state: string): boolean {
  const binding = resolveBinding(cwd, state);
  if (!binding) return false;
  withMarkers((created) => ensureMarker(binding, created));
  return true;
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
    return withMarkers((created) =>
      transaction(db, () => {
        let project: Project;
        if (link) {
          const id = projectId(nameOrId);
          const row = db
            .prepare("SELECT name, aliases FROM projects WHERE project_id=?")
            .get(id);
          if (!row) throw new Error("unknown project");
          project = {
            id,
            name: projectName(row.name),
            aliases: JSON.parse(String(row.aliases)),
          };
        } else {
          const id = `project_${randomUUID()}`;
          const name = projectName(nameOrId);
          db.prepare("INSERT INTO projects VALUES (?, ?, '[]')").run(id, name);
          project = { id, name, aliases: [] };
        }
        const binding = { id: project.id, root };
        bind(db, binding);
        ensureMarker(binding, created);
        return project;
      }),
    );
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
        id: projectId(row.project_id),
        name: projectName(row.name),
        aliases: JSON.parse(String(row.aliases)),
        roots: roots.all(row.project_id ?? null).map((r) => r.root),
      }));
  } finally {
    db.close();
  }
}

function planLegacy(path: string) {
  const catalogPath = realpathSync(path);
  const data = object(JSON.parse(readFileSync(catalogPath, "utf8")));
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
  const sources = new Map<string, LegacySource>();
  const conflicts = new Set<string>();
  const skipped: LegacyPlan["skipped"] = [];
  for (const [scopeId, value] of Object.entries(object(data.scopes))) {
    const s = object(value);
    const marker = typeof s.markerPath === "string" ? s.markerPath : "";
    if (
      s.scopeId !== scopeId ||
      typeof s.projectId !== "string" ||
      !ids.has(s.projectId) ||
      !isAbsolute(marker) ||
      parse(marker).base !== LEGACY_MARKER
    ) {
      skipped.push({ root: marker, reason: "invalid-binding" });
      continue;
    }
    try {
      const root = directory(dirname(marker));
      const source = join(root, LEGACY_MARKER);
      if (parse(root).root === root || source === catalogPath)
        throw new Error("invalid legacy marker path");
      const rootIdentity = directoryIdentity(root);
      const found = readMarker(source, 16 * 1024);
      if (
        found?.marker.version !== 2 ||
        found.marker.projectId !== s.projectId ||
        found.marker.scopeId !== scopeId
      )
        throw new Error("binding mismatch");
      const old = bindings.get(root);
      if (old && (old.id !== s.projectId || old.scopeId !== scopeId))
        conflicts.add(root);
      bindings.set(root, { id: s.projectId, root, scopeId });
      sources.set(root, { stat: found.stat, rootIdentity });
    } catch {
      skipped.push({ root: dirname(marker), reason: "unverified-marker" });
    }
  }
  for (const root of conflicts) {
    bindings.delete(root);
    skipped.push({ root, reason: "conflicting-projects" });
  }
  const plan: LegacyPlan = {
    projects,
    bindings: [...bindings.values()],
    skipped,
    removed: [],
  };
  return { plan, sources };
}

function unchangedLegacySource(
  root: string,
  source: LegacySource | undefined,
): boolean {
  if (!source || directoryIdentity(root) !== source.rootIdentity) return false;
  const before = source.stat;
  const after = lstatSync(join(root, LEGACY_MARKER), {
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

function retireLegacyMarkers(
  state: string,
  plan: LegacyPlan,
  sources: Map<string, LegacySource>,
): void {
  for (const binding of plan.bindings) {
    const { root, id } = binding;
    try {
      const committed = resolveBinding(root, state);
      if (
        committed?.root !== root ||
        committed.id !== id ||
        !hasMatchingMarker(binding)
      )
        throw new Error("unverified migration");
    } catch {
      plan.skipped.push({ root, reason: "migration-verification-failed" });
      continue;
    }
    const path = join(root, LEGACY_MARKER);
    try {
      if (!unchangedLegacySource(root, sources.get(root))) {
        plan.skipped.push({ root, reason: "legacy-marker-changed" });
        continue;
      }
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
  const { plan, sources } = planLegacy(path);
  if (!apply) return plan;
  const db = catalog(state, true);
  if (!db) throw new Error("catalog unavailable");
  try {
    withMarkers((created) =>
      transaction(db, () => {
        const insert = db.prepare(
          "INSERT OR IGNORE INTO projects VALUES (?, ?, ?)",
        );
        for (const p of plan.projects)
          insert.run(p.id, p.name, JSON.stringify(p.aliases));
        for (const b of plan.bindings) {
          if (!unchangedLegacySource(b.root, sources.get(b.root)))
            throw new Error(
              "legacy marker changed before apply; retry the preview",
            );
          bind(db, b);
        }
        for (const b of plan.bindings) ensureMarker(b, created);
      }),
    );
  } finally {
    db.close();
  }
  // Never remove a source marker inside a transaction that can still roll back.
  retireLegacyMarkers(state, plan, sources);
  return plan;
}
