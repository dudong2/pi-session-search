import type { DatabaseSync } from "node:sqlite";
import { APP_NAME } from "./constants.ts";
import { transaction } from "./projects.ts";

export const SCOPE_SCHEMA_VERSION = 2;

export function sessionTables(replacement = false) {
  const sessions = replacement ? "sessions_next" : "sessions";
  const messages = replacement ? "messages_next" : "messages";
  return `
    CREATE TABLE ${sessions} (
      session_id TEXT NOT NULL PRIMARY KEY, digest TEXT NOT NULL
    );
    CREATE TABLE ${messages} (
      rowid INTEGER PRIMARY KEY,
      session_id TEXT NOT NULL, message_id TEXT NOT NULL,
      parent_id TEXT, role TEXT NOT NULL, at TEXT NOT NULL, body TEXT NOT NULL, normalized TEXT NOT NULL,
      UNIQUE (session_id, message_id),
      FOREIGN KEY (session_id) REFERENCES ${sessions}(session_id)
    );
  `;
}

export const MESSAGE_PARENT_INDEX =
  "CREATE INDEX message_parent ON messages(session_id, parent_id);";

export const TOOL_OUTPUT_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS tool_outputs (
    id TEXT NOT NULL UNIQUE, session_id TEXT NOT NULL, tool TEXT NOT NULL,
    at TEXT NOT NULL, body TEXT NOT NULL, bytes INTEGER NOT NULL,
    is_error INTEGER NOT NULL DEFAULT 0
  );
`;

export function scopeSchemaState(db: DatabaseSync) {
  const version = db.prepare("PRAGMA user_version").get()?.user_version;
  if (version === SCOPE_SCHEMA_VERSION) return "current";
  if (version !== 0) throw new Error(`unsupported scope database version: ${version}`);
  const tables = db
    .prepare("SELECT name FROM sqlite_schema WHERE type = 'table'")
    .all();
  if (!tables.length) return "empty";
  const names = new Set(tables.map(({ name }) => name));
  if (names.has("sessions") && names.has("messages") && names.has("search_fts"))
    return "legacy";
  throw new Error("unrecognized scope database schema");
}

export function ensureScopeSchema(db: DatabaseSync, write: boolean): boolean {
  const check = () => {
    const state = scopeSchemaState(db);
    if (state === "legacy")
      throw new Error(`scope database requires migration; run ${APP_NAME} migrate --apply`);
    return state === "current";
  };
  if (check()) return true;
  if (!write) return false;
  return transaction(db, () => {
    if (!check()) {
      db.exec(`
        ${sessionTables()}
        ${MESSAGE_PARENT_INDEX}
        CREATE VIRTUAL TABLE search_fts USING fts5(tokens, tokenize='unicode61');
        PRAGMA user_version=${SCOPE_SCHEMA_VERSION};
      `);
    }
    return true;
  });
}
