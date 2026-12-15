import {
  closeSync,
  constants,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, parse } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { object } from "./session-contract.ts";

export const SCOPE_MARKER = ".session-search.json";
export type Scope = { project: string; scope: string };
export type ScopeBinding = Scope & { root: string };
type ScopeMarker = Scope | { disabled: true };
type CreatedMarker = { path: string; dev: bigint; ino: bigint };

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

export function key(value: unknown): string {
  if (
    typeof value !== "string" ||
    !/^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/.test(value) ||
    /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/.test(value)
  )
    throw new Error(
      "project and scope keys must be 1–64 lowercase letters, digits or internal hyphens",
    );
  return value;
}

export function suggestedKey(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .slice(0, 64)
    .replace(/^-|-$/g, "");
}

export function parseScope(value: unknown): Scope {
  const entry = object(value);
  return { project: key(entry.project), scope: key(entry.scope) };
}

export function sameScope(a: Scope, b: Scope): boolean {
  return a.project === b.project && a.scope === b.scope;
}

function scopeCatalog(state: string, writable: boolean) {
  // The old project-only catalog and indexes remain untouched for recovery.
  const db = openDatabase(join(state, "scopes.sqlite"), writable);
  if (db && writable) {
    try {
      db.exec(`CREATE TABLE IF NOT EXISTS roots (
        root TEXT PRIMARY KEY, project TEXT NOT NULL, scope TEXT NOT NULL,
        local_identity TEXT NOT NULL, UNIQUE(project, scope)
      );`);
    } catch (e) {
      db.close();
      throw e;
    }
  }
  return db;
}

export function directory(path: string): string {
  if (!isAbsolute(path)) throw new Error("project path must be absolute");
  const root = realpathSync(path);
  if (!lstatSync(root).isDirectory())
    throw new Error("project path is not a directory");
  return root;
}

export function directoryIdentity(path: string): string {
  const st = lstatSync(path, { bigint: true });
  if (!st.isDirectory()) throw new Error("project path is not a directory");
  return `${st.dev}:${st.ino}:${st.birthtimeNs}`;
}

function filePresent(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
}

function gitBoundary(path: string): boolean {
  return filePresent(join(path, ".git"));
}

export function suggestedProjectRoot(cwd: string): string {
  const start = directory(cwd);
  for (let path = start; ; path = dirname(path)) {
    if (gitBoundary(path) || filePresent(join(path, SCOPE_MARKER))) return path;
    if (dirname(path) === path) return start;
  }
}

export function readMarker(path: string, maxBytes: number) {
  let fd: number;
  try {
    if (lstatSync(path).isSymbolicLink())
      throw new Error("linked project marker");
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
    if (!stat.isFile() || stat.size > maxBytes)
      throw new Error("invalid project marker");
    const bytes = Buffer.alloc(maxBytes + 1);
    let length = 0;
    while (length < bytes.length) {
      const read = readSync(fd, bytes, length, bytes.length - length, null);
      if (!read) break;
      length += read;
    }
    if (length > maxBytes) throw new Error("invalid project marker");
    try {
      return {
        marker: object(JSON.parse(bytes.toString("utf8", 0, length))),
        stat,
      };
    } catch {
      throw new Error(`invalid ${parse(path).base}`);
    }
  } finally {
    closeSync(fd);
  }
}

export function readScopeMarker(root: string): ScopeMarker | null {
  const found = readMarker(join(root, SCOPE_MARKER), 4096);
  if (!found) return null;
  const { marker } = found;
  if (Object.hasOwn(marker, "disabled")) {
    if (marker.disabled === true && Object.keys(marker).length === 1)
      return { disabled: true };
    throw new Error(`invalid disabled ${SCOPE_MARKER}`);
  }
  if (marker.projectId !== undefined && marker.project === undefined)
    throw new Error(
      `old ${SCOPE_MARKER}; back it up and move it aside before registering the new keys`,
    );
  return parseScope(marker);
}

function matchingMarker(
  binding: ScopeBinding,
  found = readScopeMarker(binding.root),
): boolean {
  if (!found) return false;
  if ("disabled" in found)
    throw new Error(
      `session search is disabled here; remove ${SCOPE_MARKER} before registering`,
    );
  if (!sameScope(found, binding))
    throw new Error(
      `${SCOPE_MARKER} does not match the local project or scope binding`,
    );
  return true;
}

function createMarker(root: string, marker: ScopeMarker): CreatedMarker {
  const path = join(root, SCOPE_MARKER);
  const tempDir = mkdtempSync(join(root, ".session-search-marker-"));
  const temp = join(tempDir, SCOPE_MARKER);
  try {
    writeFileSync(temp, `${JSON.stringify(marker, null, 2)}\n`, {
      mode: 0o600,
    });
    const { dev, ino } = lstatSync(temp, { bigint: true });
    linkSync(temp, path);
    return { path, dev, ino };
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

function ensureMarker(binding: ScopeBinding, created: CreatedMarker[]): void {
  if (matchingMarker(binding)) return;
  const { root, project, scope } = binding;
  try {
    created.push(createMarker(root, { project, scope }));
  } catch (e) {
    if (
      !(e instanceof Error && "code" in e && e.code === "EEXIST") ||
      !matchingMarker(binding)
    )
      throw e;
  }
}

export function rememberScopeSkip(root: string): void {
  if (directory(root) !== root) throw new Error("scope root changed");
  if (parse(root).root === root)
    throw new Error("cannot mark a filesystem root");
  try {
    createMarker(root, { disabled: true });
  } catch (e) {
    if (!(e instanceof Error && "code" in e && e.code === "EEXIST")) throw e;
    const existing = readScopeMarker(root);
    if (!existing || !("disabled" in existing))
      throw new Error(`${SCOPE_MARKER} already exists; it was not overwritten`);
  }
}

function withMarkers<T>(run: (created: CreatedMarker[]) => T): T {
  const created: CreatedMarker[] = [];
  try {
    return run(created);
  } catch (error) {
    for (const { path, dev, ino } of created) {
      const current = lstatSync(path, { bigint: true, throwIfNoEntry: false });
      if (current?.dev === dev && current.ino === ino) unlinkSync(path);
    }
    throw error;
  }
}

export function* scopeRoots(cwd: string): Iterable<string> {
  let path: string;
  try {
    path = directory(cwd);
  } catch (e) {
    if (missing(e)) return;
    throw e;
  }
  for (;;) {
    yield path;
    // A nested repository or an unapproved nested scope must not inherit authorization.
    if (gitBoundary(path) || filePresent(join(path, SCOPE_MARKER))) return;
    const parent = dirname(path);
    if (parent === path) return;
    path = parent;
  }
}

function resolveBinding(cwd: string, state: string): ScopeBinding | null {
  const db = scopeCatalog(state, false);
  if (!db) return null;
  try {
    const lookup = db.prepare(
      "SELECT project, scope, local_identity FROM roots WHERE root=?",
    );
    for (const path of scopeRoots(cwd)) {
      const match = lookup.get(path);
      if (match) {
        if (match.local_identity !== directoryIdentity(path)) return null;
        return { ...parseScope(match), root: path };
      }
    }
    return null;
  } finally {
    db.close();
  }
}

export function resolveScope(cwd: string, state: string): ScopeBinding | null {
  const binding = resolveBinding(cwd, state);
  if (!binding) return null;
  const marker = readScopeMarker(binding.root);
  if (marker && "disabled" in marker) return null;
  matchingMarker(binding, marker);
  return binding;
}

export function ensureRegisteredScope(cwd: string, state: string): boolean {
  const binding = resolveScope(cwd, state);
  if (!binding) return false;
  withMarkers((created) => ensureMarker(binding, created));
  return true;
}

function bind(db: DatabaseSync, binding: ScopeBinding): void {
  const { root } = binding;
  const { project, scope } = parseScope(binding);
  if (directory(root) !== root) throw new Error("scope root changed");
  if (parse(root).root === root)
    throw new Error("cannot register a filesystem root");
  const existing = db
    .prepare("SELECT project, scope FROM roots WHERE root=?")
    .get(root);
  if (existing && !sameScope(parseScope(existing), binding))
    throw new Error("root already belongs to a different project or scope");
  const owner = db
    .prepare(
      "SELECT root, local_identity FROM roots WHERE project=? AND scope=?",
    )
    .get(project, scope);
  if (typeof owner?.root === "string" && owner.root !== root) {
    const old = lstatSync(owner.root, { throwIfNoEntry: false });
    if (
      old?.isDirectory() &&
      directoryIdentity(owner.root) === owner.local_identity
    )
      throw new Error("project/scope already belongs to another local root");
    db.prepare("DELETE FROM roots WHERE root=?").run(owner.root);
  }
  db.prepare(`INSERT INTO roots(root,project,scope,local_identity) VALUES (?,?,?,?)
    ON CONFLICT(root) DO UPDATE SET local_identity=excluded.local_identity`).run(
    root,
    project,
    scope,
    directoryIdentity(root),
  );
}

export function registerScopes(
  state: string,
  bindings: ScopeBinding[],
  verify?: (binding: ScopeBinding) => void,
) {
  if (!bindings.length) return;
  const db = scopeCatalog(state, true);
  if (!db) throw new Error("scope catalog unavailable");
  try {
    withMarkers((created) =>
      transaction(db, () => {
        for (const binding of bindings) {
          verify?.(binding);
          bind(db, binding);
        }
        for (const binding of bindings) ensureMarker(binding, created);
      }),
    );
  } finally {
    db.close();
  }
}

export function registerScope(
  state: string,
  value: Scope,
  path: string,
): ScopeBinding {
  const binding = { ...parseScope(value), root: directory(path) };
  registerScopes(state, [binding]);
  return binding;
}

export function listProjects(state: string) {
  const db = scopeCatalog(state, false);
  if (!db) return [];
  try {
    const projects = new Map<string, { scope: string; root: string }[]>();
    const rows = db
      .prepare("SELECT project,scope,root FROM roots ORDER BY project,scope")
      .all();
    for (const row of rows) {
      const { project, scope } = parseScope(row);
      if (typeof row.root !== "string") throw new Error("invalid scope root");
      const entries = projects.get(project) ?? [];
      entries.push({ scope, root: row.root });
      projects.set(project, entries);
    }
    return [...projects].map(([project, scopes]) => ({ project, scopes }));
  } finally {
    db.close();
  }
}

export function registeredScope(
  state: string,
  value: Scope,
): ScopeBinding | null {
  const { project, scope } = parseScope(value);
  const db = scopeCatalog(state, false);
  if (!db) return null;
  try {
    const row = db
      .prepare("SELECT root FROM roots WHERE project=? AND scope=?")
      .get(project, scope);
    if (typeof row?.root !== "string") return null;
    const found = resolveScope(row.root, state);
    return found && sameScope(found, value) ? found : null;
  } finally {
    db.close();
  }
}

function stateSubdirectory(
  state: string,
  segments: string[],
  write: boolean,
): string | null {
  let path = state;
  try {
    if (write) mkdirSync(path, { recursive: true, mode: 0o700 });
    privatePath(path, "directory");
    for (const segment of segments) {
      path = join(path, segment);
      if (write) {
        try {
          mkdirSync(path, { mode: 0o700 });
        } catch (e) {
          if (!(e instanceof Error && "code" in e && e.code === "EEXIST"))
            throw e;
        }
      }
      privatePath(path, "directory");
    }
    return path;
  } catch (e) {
    if (!write && missing(e)) return null;
    throw e;
  }
}

export function scopeIndexDirectory(
  state: string,
  value: Scope,
  write: boolean,
): string | null {
  const { project, scope } = parseScope(value);
  return stateSubdirectory(
    state,
    ["projects", project, "scopes", scope],
    write,
  );
}

export function indexedScopes(state: string, project: string): Scope[] {
  const path = stateSubdirectory(
    state,
    ["projects", key(project), "scopes"],
    false,
  );
  if (!path) return [];
  return readdirSync(path, { withFileTypes: true }).flatMap((entry) => {
    if (!entry.isDirectory()) return [];
    try {
      return [{ project, scope: key(entry.name) }];
    } catch {
      return [];
    }
  });
}
