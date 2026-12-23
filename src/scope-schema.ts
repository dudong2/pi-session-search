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

export const TOOL_OUTPUT_CALL_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS tool_output_calls (
    output_id TEXT PRIMARY KEY NOT NULL, call_entry_id TEXT NOT NULL, tool_call_id TEXT NOT NULL,
    FOREIGN KEY (output_id) REFERENCES tool_outputs(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS tool_output_call_entry ON tool_output_calls(call_entry_id, tool_call_id);
`;

export const TOOL_OUTPUT_RESULTS_SQL = `
  CREATE TABLE IF NOT EXISTS tool_output_results (
    session_id TEXT NOT NULL, result_entry_id TEXT NOT NULL, output_id TEXT NOT NULL UNIQUE,
    PRIMARY KEY (session_id, result_entry_id),
    FOREIGN KEY (output_id) REFERENCES tool_outputs(id) ON DELETE CASCADE
  );
`;

export const TOOL_TIMELINE_TABLES_SQL = `
  CREATE TABLE IF NOT EXISTS tool_timelines (
    session_id TEXT PRIMARY KEY NOT NULL, digest TEXT NOT NULL,
    public_digest TEXT NOT NULL, truncated INTEGER NOT NULL,
    FOREIGN KEY (session_id) REFERENCES sessions(session_id)
  );
  CREATE TABLE IF NOT EXISTS tool_timeline_entries (
    session_id TEXT NOT NULL, entry_id TEXT NOT NULL, parent_id TEXT,
    at TEXT NOT NULL, events TEXT NOT NULL,
    PRIMARY KEY (session_id, entry_id),
    FOREIGN KEY (session_id) REFERENCES tool_timelines(session_id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS tool_timeline_parent ON tool_timeline_entries(session_id, parent_id);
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
