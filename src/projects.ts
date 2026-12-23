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
import { basename, dirname, isAbsolute, join, parse } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { APP_NAME, ENV, PREVIOUS, PROJECT, STORAGE } from "./constants.ts";
import { object } from "./session-contract.ts";

export const SCOPE_MARKER = PROJECT.marker;
export type Scope = { project: string; scope: string };
export type ScopeBinding = Scope & { root: string };
type ScopeMarker = Scope | { disabled: true };
type CreatedMarker = { path: string; dev: bigint; ino: bigint };

export function missing(e: unknown): boolean {
  return e instanceof Error && "code" in e && e.code === "ENOENT";
}

export function stateDirectory(env: NodeJS.ProcessEnv = process.env): string {
  const override = env[ENV.stateDirectory] ?? env[PREVIOUS.stateDirectoryEnv];
  const base = env[ENV.xdgStateHome] || join(homedir(), ".local", "state");
  const dir = override ?? join(base, APP_NAME);
  if (!isAbsolute(dir))
    throw new Error("session DB directory must be absolute");
  if (override === undefined && !filePresent(dir)) {
    const previous = join(base, PREVIOUS.appName);
    if (filePresent(previous)) return previous;
  }
  return dir;
}

function privatePath(path: string, kind: "directory" | "file"): void {
  const st = lstatSync(path);
  if (
    !(kind === "directory"
      ? st.isDirectory()
      : st.isFile() && st.nlink === 1) ||
    (process.getuid &&
      (st.uid !== process.getuid() ||
        (st.mode & STORAGE.nonOwnerModeMask) !== 0))
  )
    throw new Error("session DB state must be private and must not be linked");
}

export function openDatabase(
  path: string,
  writable: boolean,
): DatabaseSync | null {
  const directory = dirname(path);
  if (writable)
    mkdirSync(directory, { recursive: true, mode: STORAGE.directoryMode });
  try {
    privatePath(directory, "directory");
    if (writable) {
      try {
        closeSync(openSync(path, "wx", STORAGE.fileMode));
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
    db.exec(`PRAGMA busy_timeout=${STORAGE.busyTimeoutMs};`);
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
    value.length > PROJECT.maxKeyLength ||
    !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(value) ||
    /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/.test(value)
  )
    throw new Error(
      `project and scope keys must be 1–${PROJECT.maxKeyLength} lowercase letters, digits or internal hyphens`,
    );
  return value;
}

export function suggestedKey(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .slice(0, PROJECT.maxKeyLength)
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
  const db = openDatabase(join(state, STORAGE.scopeCatalog), writable);
  if (db && writable) {
    try {
      db.exec(`CREATE TABLE IF NOT EXISTS scopes (
        project TEXT NOT NULL, scope TEXT NOT NULL, PRIMARY KEY(project, scope)
      );`);
    } catch (error) {
      db.close();
      throw error;
    }
  }
  return db;
}

function catalogScopes(db: DatabaseSync): Scope[] {
  const scopes = new Map<string, Scope>();
  // Read keys from the previous catalog so existing markers and indexes work immediately.
  for (const table of ["scopes", "roots"]) {
    if (
      !db
        .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?")
        .get(table)
    )
      continue;
    for (const row of db
      .prepare(`SELECT DISTINCT project, scope FROM ${table}`)
      .iterate()) {
      const entry = parseScope(row);
      scopes.set(`${entry.project}/${entry.scope}`, entry);
    }
  }
  return [...scopes.values()];
}

export function directory(path: string): string {
  if (!isAbsolute(path)) throw new Error("project path must be absolute");
  const root = realpathSync(path);
  if (!lstatSync(root).isDirectory())
    throw new Error("project path is not a directory");
  return root;
}

function registrationRoot(path: string): string {
  const root = directory(path);
  if (parse(root).root === root)
    throw new Error("cannot register a filesystem root");
  return root;
}

function filePresent(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
}

function gitBoundary(path: string): boolean {
  return filePresent(join(path, ".git"));
}

function hasScopeMarker(root: string): boolean {
  return (
    filePresent(join(root, SCOPE_MARKER)) ||
    filePresent(join(root, PREVIOUS.marker))
  );
}

export function suggestedProjectRoot(cwd: string): string {
  const start = directory(cwd);
  for (let path = start; ; path = dirname(path)) {
    if (gitBoundary(path) || hasScopeMarker(path)) return path;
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
  const filename = filePresent(join(root, SCOPE_MARKER))
    ? SCOPE_MARKER
    : PREVIOUS.marker;
  const found = readMarker(join(root, filename), PROJECT.maxMarkerBytes);
  if (!found) return null;
  const { marker } = found;
  if (Object.hasOwn(marker, "disabled")) {
    if (marker.disabled === true && Object.keys(marker).length === 1)
      return { disabled: true };
    throw new Error(`invalid disabled ${filename}`);
  }
  if (marker.projectId !== undefined && marker.project === undefined)
    throw new Error(
      `old ${filename}; back it up and move it aside before registering the new keys`,
    );
  return parseScope(marker);
}

function matchingMarker(binding: ScopeBinding): boolean {
  const found = readScopeMarker(binding.root);
  if (!found) return false;
  if ("disabled" in found)
    throw new Error(
      `session search is disabled here; remove the project marker before registering`,
    );
  if (!sameScope(found, binding))
    throw new Error(
      `${SCOPE_MARKER} does not match the local project or scope binding`,
    );
  return true;
}

function createMarker(root: string, marker: ScopeMarker): CreatedMarker {
  const path = join(root, SCOPE_MARKER);
  const tempDir = mkdtempSync(join(root, `.${APP_NAME}-marker-`));
  const temp = join(tempDir, SCOPE_MARKER);
  try {
    writeFileSync(temp, `${JSON.stringify(marker, null, 2)}\n`, {
      mode: STORAGE.fileMode,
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
  const marker = readScopeMarker(root);
  if (marker) {
    if ("disabled" in marker) return;
    throw new Error("a project marker already exists; it was not overwritten");
  }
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
    if (gitBoundary(path) || hasScopeMarker(path)) return;
    const parent = dirname(path);
    if (parent === path) return;
    path = parent;
  }
}

export function resolveScope(cwd: string): ScopeBinding | null {
  for (const root of scopeRoots(cwd)) {
    if (parse(root).root === root) return null;
    const marker = readScopeMarker(root);
    if (marker) return "disabled" in marker ? null : { ...marker, root };
  }
  return null;
}

export function matchesScope(cwd: string, scope: Scope): boolean {
  const binding = resolveScope(cwd);
  return binding !== null && sameScope(binding, scope);
}

export function existingProjectMarker(
  root: string,
  project: string,
): Scope | null {
  const marker = readScopeMarker(root);
  if (marker && ("disabled" in marker || marker.project !== project))
    throw new Error(
      `existing ${PROJECT.marker} conflicts with project ${project}`,
    );
  return marker;
}

function rememberScope(db: DatabaseSync, { project, scope }: Scope): void {
  db.prepare("INSERT INTO scopes VALUES (?,?) ON CONFLICT DO NOTHING").run(
    project,
    scope,
  );
}

function writeBindings<T>(
  state: string,
  run: (db: DatabaseSync, created: CreatedMarker[]) => T,
): T {
  const db = scopeCatalog(state, true);
  if (!db) throw new Error("scope catalog unavailable");
  try {
    return withMarkers((created) => transaction(db, () => run(db, created)));
  } finally {
    db.close();
  }
}

export function registerScopes(
  state: string,
  bindings: ScopeBinding[],
  verify?: (binding: ScopeBinding) => void,
) {
  if (!bindings.length) return;
  writeBindings(state, (db, created) => {
    for (const binding of bindings) {
      if (registrationRoot(binding.root) !== binding.root)
        throw new Error("scope root changed");
      verify?.(binding);
      ensureMarker(binding, created);
      rememberScope(db, parseScope(binding));
    }
  });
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

function nextScope(
  db: DatabaseSync,
  state: string,
  project: string,
  hint: string,
) {
  let base: string = PROJECT.defaultScope;
  try {
    base = key(suggestedKey(hint));
  } catch {
    // Folder names do not always make valid keys.
  }
  const reserved = new Set(
    [...catalogScopes(db), ...indexedScopes(state, project)]
      .filter((scope) => scope.project === project)
      .map((scope) => scope.scope),
  );
  let scope = base;
  for (let number = 2; reserved.has(scope); number++) {
    const suffix = `-${number}`;
    scope = `${base.slice(0, PROJECT.maxKeyLength - suffix.length).replace(/-+$/, "")}${suffix}`;
  }
  return { project, scope };
}

export function allocateScope(
  state: string,
  project: string,
  hint: string,
  requestedScope?: string,
): Scope {
  return writeBindings(state, (db) => {
    const scope =
      requestedScope === undefined
        ? nextScope(db, state, key(project), hint)
        : parseScope({ project, scope: requestedScope });
    rememberScope(db, scope);
    return scope;
  });
}

export function writeProjectMarker(path: string, scope: Scope): ScopeBinding {
  const root = registrationRoot(path);
  const binding = { ...parseScope(scope), root };
  withMarkers((created) => ensureMarker(binding, created));
  return binding;
}

export function registerProject(
  state: string,
  projectKey: string,
  path: string,
): ScopeBinding {
  const project = key(projectKey);
  const root = registrationRoot(path);
  return writeBindings(state, (db, created) => {
    const scope =
      existingProjectMarker(root, project) ??
      nextScope(db, state, project, basename(root));
    const binding = { ...scope, root };
    ensureMarker(binding, created);
    rememberScope(db, scope);
    return binding;
  });
}

export function listProjects(state: string) {
  const db = scopeCatalog(state, false);
  const projects = new Map<string, Set<string>>();
  function add({ project, scope }: Scope) {
    const entries = projects.get(project) ?? new Set();
    entries.add(scope);
    projects.set(project, entries);
  }
  if (db) {
    try {
      for (const scope of catalogScopes(db)) add(scope);
    } finally {
      db.close();
    }
  }
  const root = stateSubdirectory(state, [STORAGE.projectsDirectory], false);
  if (root) {
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      let project: string;
      try {
        project = key(entry.name);
      } catch {
        continue;
      }
      for (const scope of indexedScopes(state, project)) add(scope);
    }
  }
  return [...projects]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([project, scopes]) => ({
      project,
      scopes: [...scopes].sort().map((scope) => ({ scope })),
    }));
}

function stateSubdirectory(
  state: string,
  segments: string[],
  write: boolean,
): string | null {
  let path = state;
  try {
    if (write)
      mkdirSync(path, { recursive: true, mode: STORAGE.directoryMode });
    privatePath(path, "directory");
    for (const segment of segments) {
      path = join(path, segment);
      if (write) {
        try {
          mkdirSync(path, { mode: STORAGE.directoryMode });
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
    [STORAGE.projectsDirectory, project, STORAGE.scopesDirectory, scope],
    write,
  );
}

export function indexedProjects(state: string): string[] {
  const path = stateSubdirectory(state, [STORAGE.projectsDirectory], false);
  if (!path) return [];
  return readdirSync(path, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isDirectory() &&
        lstatSync(join(path, entry.name, STORAGE.scopesDirectory), {
          throwIfNoEntry: false,
        }),
    )
    .map((entry) => key(entry.name))
    .sort();
}

export function indexedScopes(state: string, project: string): Scope[] {
  const path = stateSubdirectory(
    state,
    [STORAGE.projectsDirectory, key(project), STORAGE.scopesDirectory],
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
