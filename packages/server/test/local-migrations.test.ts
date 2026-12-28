import { afterEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256 } from "../src/crypto.js";
import { applyMigrations } from "../src/host/migrations.js";
import { createLocalServer, type LocalServer } from "../src/local-server.js";
import { provisionMunetUser } from "../src/routes/platform/munet-appclip.js";

const repoMigrations = join(import.meta.dir, "../../../migrations");

const tablesOf = (db: Database) =>
  db
    .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all()
    .map((row) => row.name);
const columnsOf = (db: Database, table: string) =>
  db
    .query<{ name: string }, []>(`SELECT name FROM pragma_table_info('${table}')`)
    .all()
    .map((row) => row.name);
const ledgerOf = (db: Database) =>
  db
    .query<{ name: string }, []>("SELECT name FROM d1_migrations ORDER BY id")
    .all()
    .map((row) => row.name);

describe("migrations on the Bun server's database", () => {
  let server: LocalServer | undefined;
  const folders: string[] = [];

  const folder = (files: Record<string, string>) => {
    const path = mkdtempSync(join(tmpdir(), "prism-migrations-"));
    folders.push(path);
    for (const [name, sql] of Object.entries(files)) writeFileSync(join(path, name), sql);
    return path;
  };

  afterEach(async () => {
    await server?.stop(true);
    server = undefined;
    for (const path of folders.splice(0)) rmSync(path, { recursive: true, force: true });
  });

  it("builds a new database from every migration, and applies none of them twice", () => {
    const files = readdirSync(repoMigrations).filter((name) => name.endsWith(".sql")).sort();
    const db = new Database(":memory:");

    const first = applyMigrations(db, repoMigrations);
    expect(first.state).toBe("migrated");
    expect(first.applied).toEqual(files);
    expect(ledgerOf(db)).toEqual(files);
    // Tables and columns the hand-written local schema had fallen behind on.
    expect(tablesOf(db)).toContain("shop_data_export_allowances");
    expect(columnsOf(db, "machine_tickets")).toContain("token_hash");
    expect(columnsOf(db, "oauth_credentials")).toContain("access_token_encrypted");
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);

    expect(applyMigrations(db, repoMigrations)).toEqual({ state: "migrated", applied: [] });
    expect(ledgerOf(db)).toEqual(files);
  });

  it("applies only the files the ledger does not name, in name order", () => {
    const path = folder({
      "0002_second.sql": "ALTER TABLE things ADD COLUMN note TEXT;",
      "0001_first.sql": "CREATE TABLE things (id TEXT PRIMARY KEY); -- a comment; with a semicolon\nINSERT INTO things VALUES ('a');",
      "README.md": "not a migration",
      "0003_draft.sql.bak": "CREATE TABLE never (id TEXT);",
    });
    const db = new Database(":memory:");
    expect(applyMigrations(db, path).applied).toEqual(["0001_first.sql", "0002_second.sql"]);

    writeFileSync(join(path, "20260101000000_third.sql"), "CREATE TABLE more (id TEXT);");
    expect(applyMigrations(db, path).applied).toEqual(["20260101000000_third.sql"]);
    expect(ledgerOf(db)).toEqual(["0001_first.sql", "0002_second.sql", "20260101000000_third.sql"]);
    expect(columnsOf(db, "things")).toEqual(["id", "note"]);
    expect(tablesOf(db)).not.toContain("never");
  });

  it("leaves nothing behind from a file that fails, and stops there", () => {
    const path = folder({
      "0001_first.sql": "CREATE TABLE things (id TEXT PRIMARY KEY);",
      "0002_broken.sql": "CREATE TABLE half (id TEXT);\nINSERT INTO things VALUES ('a');\nINSERT INTO things VALUES ('a');",
      "0003_after.sql": "CREATE TABLE after (id TEXT);",
    });
    const db = new Database(":memory:");
    expect(() => applyMigrations(db, path)).toThrow(/0002_broken\.sql/);
    expect(ledgerOf(db)).toEqual(["0001_first.sql"]);
    expect(tablesOf(db)).not.toContain("half");
    expect(tablesOf(db)).not.toContain("after");
    expect(db.query("SELECT COUNT(*) AS n FROM things").get()).toEqual({ n: 0 });

    // Repaired, the run carries on from the file that failed.
    writeFileSync(join(path, "0002_broken.sql"), "CREATE TABLE half (id TEXT);");
    expect(applyMigrations(db, path).applied).toEqual(["0002_broken.sql", "0003_after.sql"]);
  });

  it("does not touch a database that was built some other way", () => {
    const db = new Database(":memory:");
    db.run("CREATE TABLE shops (id TEXT PRIMARY KEY)");
    expect(applyMigrations(db, repoMigrations)).toEqual({ state: "unmanaged", applied: [] });
    expect(tablesOf(db)).toEqual(["shops"]);
  });

  it("carries on a database exported from D1 from where its ledger stops", () => {
    const path = folder({
      "0001_first.sql": "CREATE TABLE things (id TEXT PRIMARY KEY);",
      "0002_second.sql": "ALTER TABLE things ADD COLUMN note TEXT;",
    });
    // As `wrangler d1 export` leaves it: the tables of the first file, and the ledger that names it.
    const exported = new Database(":memory:");
    exported.run("CREATE TABLE things (id TEXT PRIMARY KEY)");
    exported.run("CREATE TABLE d1_migrations(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)");
    exported.run("INSERT INTO d1_migrations(name) VALUES ('0001_first.sql')");

    expect(applyMigrations(exported, path).applied).toEqual(["0002_second.sql"]);
    expect(columnsOf(exported, "things")).toEqual(["id", "note"]);
  });

  it("serves the pages that need those tables once the server builds its database from the migrations", async () => {
    server = createLocalServer({ db: new Database(":memory:"), port: 0, migrations: repoMigrations });
    const origin = `http://localhost:${server.port}`;
    const session = "owner-session-token";
    server.db.run(
      "INSERT INTO auth_sessions (id, user_id, token_hash, expires_at, created_at) VALUES ('owner', 'admin', ?, ?, CURRENT_TIMESTAMP)",
      [await sha256(session), new Date(Date.now() + 3_600_000).toISOString()],
    );

    // The data page of the shop's settings reads `shop_data_export_allowances`.
    const exportStatus = await fetch(`${origin}/api/v1/shops/default/data/export-status`, {
      headers: { cookie: `arcadelink_session=${session}` },
    });
    expect(exportStatus.status).toBe(200);
    // A link from before signed tickets is looked up in `machine_tickets` by its hash, and is simply expired.
    const oldLink = await fetch(`${origin}/api/v1/devices/session/page?ticket=an-old-printed-link`);
    expect(oldLink.status).toBe(410);
    // The default shop was added on top, as on any new database.
    expect(server.db.query("SELECT id FROM shops").all()).toEqual([{ id: "default" }]);
  });

  it("starts a self-hosted database without accounts, so the first to sign in administers it", async () => {
    server = createLocalServer({
      db: new Database(":memory:"), port: 0, migrations: repoMigrations, seed: false,
      env: { URL_ENCRYPTION_KEY: "a-key-for-this-test" },
    });
    // No stand-in administrator and no shop of its: either would leave everyone who signs in an ordinary user.
    expect(server.db.query("SELECT COUNT(*) AS n FROM users").get()).toEqual({ n: 0 });
    expect(server.db.query("SELECT COUNT(*) AS n FROM shops").get()).toEqual({ n: 0 });

    // What a completed MuNET sign-in does with the profile it was given.
    const context = { env: server.env } as unknown as Parameters<typeof provisionMunetUser>[0];
    const signIn = (subject: string) =>
      provisionMunetUser(context, {
        subject, name: subject, username: subject, cards: [],
        tokens: { accessToken: "access", expiresIn: 3600, refreshToken: "refresh" },
      });
    const first = await signIn("owner");
    const second = await signIn("player");
    const roleOf = (id: string) => server!.db.query<{ role: string }, [string]>("SELECT role FROM users WHERE id = ?").get(id)?.role;
    expect(roleOf(first.userId)).toBe("admin");
    expect(roleOf(second.userId)).toBe("user");
    // Signing in again changes neither.
    expect((await signIn("owner")).userId).toBe(first.userId);
    expect(roleOf(first.userId)).toBe("admin");
  });

  it("keeps the stand-in administrator and the default shop for development", () => {
    server = createLocalServer({ db: new Database(":memory:"), port: 0, migrations: repoMigrations });
    expect(server.db.query("SELECT id, role FROM users").all()).toEqual([{ id: "admin", role: "admin" }]);
    // Stored in cents: thirty yuan an hour and 180 at most, not three thousand and eighteen thousand.
    const plan = server.db.query<{ provider_json: string }, []>("SELECT provider_json FROM pricing_configs").get();
    expect(JSON.parse(plan!.provider_json).rules[0].pricing).toMatchObject({ unitMinutes: 60, unitPrice: 3000, priceCap: 18000 });
  });
});
