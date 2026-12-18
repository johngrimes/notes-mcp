/**
 * SQLite connection setup and the ordered `.sql` migration runner. The
 * migrations live in `migrations/` at the repository root (copied into
 * the image beside `src/`).
 */
import { Database } from "bun:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** The repository's migrations directory. */
export const MIGRATIONS_DIR = fileURLToPath(
  new URL("../../migrations", import.meta.url),
);

/**
 * Open (or create) a SQLite database with foreign keys enforced, WAL
 * journaling and a busy timeout.
 *
 * @param path - database file path or ":memory:"
 * @returns an open database connection
 */
export function openDatabase(path: string): Database {
  const db = new Database(path);
  db.run("PRAGMA foreign_keys = ON;");
  db.run("PRAGMA journal_mode = WAL;");
  db.run("PRAGMA busy_timeout = 5000;");
  return db;
}

/**
 * Apply every `.sql` file in a directory not yet recorded in
 * `schema_migrations`, in name order, each in its own transaction.
 *
 * @param db - open database connection
 * @param dirPath - migrations directory, defaults to {@link MIGRATIONS_DIR}
 * @returns the names of the migrations applied now
 */
export function migrate(db: Database, dirPath = MIGRATIONS_DIR): string[] {
  db.run(
    "CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, appliedAt TEXT NOT NULL);",
  );
  const applied = new Set(
    (
      db.query("SELECT name FROM schema_migrations").all() as Array<{
        name: string;
      }>
    ).map((row) => row.name),
  );
  const names = readdirSync(dirPath)
    .filter((name) => name.endsWith(".sql"))
    .sort();
  const appliedNow: string[] = [];
  for (const name of names) {
    if (applied.has(name)) continue;
    const sql = readFileSync(join(dirPath, name), "utf8");
    db.transaction(() => {
      db.run(sql);
      db.query(
        "INSERT INTO schema_migrations (name, appliedAt) VALUES (?, ?)",
      ).run(name, new Date().toISOString());
    })();
    appliedNow.push(name);
  }
  return appliedNow;
}

/**
 * Open a database and bring its schema up to date.
 *
 * @param path - database file path or ":memory:"
 * @returns the migrated connection
 */
export function openMigratedDatabase(path: string): Database {
  const db = openDatabase(path);
  migrate(db);
  return db;
}
