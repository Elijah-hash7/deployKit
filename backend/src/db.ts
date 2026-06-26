import Database from "better-sqlite3";
import path from "path";

const DB_PATH = path.join("/data", "deploykit.db");

export const db = new Database(DB_PATH);

db.exec(`
  CREATE TABLE IF NOT EXISTS deployments (
    id          TEXT PRIMARY KEY,
    git_url     TEXT NOT NULL,
    status      TEXT NOT NULL DEFAULT 'pending',
    image_tag   TEXT,
    url         TEXT,
    port        INTEGER,
    env_vars    TEXT,
    created_at  TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS logs (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    deployment_id  TEXT NOT NULL,
    message        TEXT NOT NULL,
    timestamp      TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);

// Safe migration: existing DBs predate the env_vars column, so add it if missing.
// SQLite has no "ADD COLUMN IF NOT EXISTS", so we check pragma first.
const cols = db.pragma("table_info(deployments)") as { name: string }[];
if (!cols.some(c => c.name === "env_vars")) {
  db.exec("ALTER TABLE deployments ADD COLUMN env_vars TEXT");
}
