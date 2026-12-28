import type { Database } from "bun:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { splitD1MigrationStatements } from "@prism/storage-sql";

/** The ledger Wrangler and the deploy pipeline keep, so a database exported from D1 carries on from where it was. */
const LEDGER =
  "CREATE TABLE IF NOT EXISTS d1_migrations(id INTEGER PRIMARY KEY AUTOINCREMENT,name TEXT UNIQUE,applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)";

export type MigrationRun =
  /** The database is kept by its ledger; `applied` names the files this run added. */
  | { state: "migrated"; applied: string[] }
  /** The database has tables but no ledger: it was not built from the migrations, and is left as it is. */
  | { state: "unmanaged"; applied: [] };

/**
 * Bring a SQLite database up to the migrations in `directory`: every file the
 * ledger does not name, in name order, each in one transaction with its ledger
 * row. A new database is built whole; one exported from D1 gets what was added
 * since. A failed file changes nothing and stops the run.
 */
export function applyMigrations(db: Database, directory: string): MigrationRun {
  const tables = db
    .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .all()
    .map((row) => row.name);
  if (tables.length && !tables.includes("d1_migrations")) return { state: "unmanaged", applied: [] };

  // D1 keeps foreign keys on, and the files were written and run against that.
  db.run("PRAGMA foreign_keys = ON");
  db.run(LEDGER);
  const done = new Set(db.query<{ name: string }, []>("SELECT name FROM d1_migrations").all().map((row) => row.name));
  const pending = readdirSync(directory)
    .filter((name) => /^\d+_[a-z0-9_-]+\.sql$/.test(name) && !done.has(name))
    .sort();

  const applied: string[] = [];
  for (const name of pending) {
    const statements = splitD1MigrationStatements(readFileSync(join(directory, name), "utf8"));
    try {
      db.transaction(() => {
        for (const statement of statements) db.run(statement);
        db.run("INSERT INTO d1_migrations(name) VALUES (?)", [name]);
      })();
    } catch (error) {
      throw new Error(`Migration ${name} failed: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
    applied.push(name);
  }
  return { state: "migrated", applied };
}
