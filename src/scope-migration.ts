import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { STORAGE } from "./constants.ts";
import {
  type Scope,
  indexedProjects,
  indexedScopes,
  openDatabase,
  scopeIndexDirectory,
  transaction,
} from "./projects.ts";
import {
  MESSAGE_PARENT_INDEX,
  SCOPE_SCHEMA_VERSION,
  scopeSchemaState,
  sessionTables,
} from "./scope-schema.ts";

function rejectCollisions(db: DatabaseSync) {
  const result = db.prepare(`
    SELECT session_id FROM sessions GROUP BY session_id HAVING count(*) > 1 LIMIT 1
  `).get();
  if (result) throw new Error(`duplicate session_id: ${result.session_id}`);
}

function migrateScope(db: DatabaseSync) {
  return transaction(db, () => {
    const schema = scopeSchemaState(db);
    if (schema === "current") return false;
    if (schema !== "legacy") throw new Error("scope database changed after preview");
    rejectCollisions(db);
    // Preserve rowids: FTS references them, not the session key.
    db.exec(`
      ${sessionTables(true)}
      INSERT INTO sessions_next (session_id, digest)
        SELECT session_id, digest FROM sessions;
      INSERT INTO messages_next (rowid, session_id, message_id, parent_id, role, at, body, normalized)
        SELECT rowid, session_id, message_id, parent_id, role, at, body, normalized FROM messages;
      DROP TABLE messages;
      DROP TABLE sessions;
      ALTER TABLE sessions_next RENAME TO sessions;
      ALTER TABLE messages_next RENAME TO messages;
      ${MESSAGE_PARENT_INDEX}
    `);
    const columns = new Set(
      db.prepare("PRAGMA table_info(tool_outputs)").all().map(({ name }) => name),
    );
    if (columns.has("harness")) db.exec("ALTER TABLE tool_outputs DROP COLUMN harness");
    if (columns.size && !columns.has("is_error"))
      db.exec("ALTER TABLE tool_outputs ADD COLUMN is_error INTEGER NOT NULL DEFAULT 0");
    if (db.prepare("PRAGMA foreign_key_check").get())
      throw new Error("foreign key check failed");
    db.exec(`PRAGMA user_version=${SCOPE_SCHEMA_VERSION};`);
    return true;
  });
}

function withinScope<T>({ project, scope }: Scope, run: () => T): T {
  try {
    return run();
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`cannot migrate ${project}/${scope}: ${detail}`, { cause: error });
  }
}

export function migrateScopeDatabases(state: string, apply: boolean) {
  const pending: { scope: Scope; path: string }[] = [];
  let current = 0;
  for (const project of indexedProjects(state)) {
    const scopes = indexedScopes(state, project).sort((a, b) =>
      a.scope.localeCompare(b.scope),
    );
    for (const scope of scopes) {
      withinScope(scope, () => {
        const dir = scopeIndexDirectory(state, scope, false);
        if (!dir) return;
        const path = join(dir, STORAGE.sessionsDatabase);
        const db = openDatabase(path, false);
        if (!db) return;
        try {
          const schema = scopeSchemaState(db);
          if (schema === "current") current++;
          if (schema === "legacy") {
            rejectCollisions(db);
            pending.push({ scope, path });
          }
        } finally {
          db.close();
        }
      });
    }
  }
  if (!apply) return { current, pending: pending.map(({ scope }) => scope), migrated: [] };
  // All known conflicts were checked above before opening any database for writing.
  const migrated: Scope[] = [];
  for (const { scope, path } of pending) {
    withinScope(scope, () => {
      const db = openDatabase(path, true);
      if (!db) throw new Error("scope database unavailable");
      try {
        if (migrateScope(db)) migrated.push(scope);
        else current++;
      } finally {
        db.close();
      }
    });
  }
  return { current, pending: [], migrated };
}
