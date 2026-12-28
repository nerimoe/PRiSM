import type { Database } from "bun:sqlite";
import { deserialize, serialize } from "bun:jsc";

/**
 * Where hosted Durable Objects keep what they store, and when each asked to be
 * woken: one SQLite file for every object of every class. Values are kept in
 * JavaScriptCore's structured-clone format, so what comes back is what went in
 * (dates, maps, `undefined` fields), never something the caller still holds.
 *
 * Every call is synchronous underneath and answers with a settled promise. That
 * is what keeps a read-change-write of storage in one piece: see `object-host.ts`.
 */

export type AlarmRow = { class: string; object: string; name: string | null; at: number; attempt: number };

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS object_entries (
    class TEXT NOT NULL, object TEXT NOT NULL, key TEXT NOT NULL, value BLOB NOT NULL,
    PRIMARY KEY (class, object, key)) WITHOUT ROWID`,
  // `firing` marks an alarm whose handler is running: it is no longer the object's
  // alarm (`getAlarm` says none), but stays on disk until the handler has finished.
  `CREATE TABLE IF NOT EXISTS object_alarms (
    class TEXT NOT NULL, object TEXT NOT NULL, name TEXT, at INTEGER NOT NULL,
    attempt INTEGER NOT NULL DEFAULT 0, firing INTEGER NOT NULL DEFAULT 0 CHECK (firing IN (0,1)),
    PRIMARY KEY (class, object)) WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS object_alarms_due ON object_alarms(at) WHERE firing = 0`,
];

export type ObjectStore = ReturnType<typeof openObjectStore>;

export function openObjectStore(db: Database) {
  for (const statement of SCHEMA) db.run(statement);
  // A handler that was running when the process stopped runs again.
  db.run("UPDATE object_alarms SET firing = 0 WHERE firing = 1");

  const getEntry = db.query<{ value: Uint8Array }, [string, string, string]>(
    "SELECT value FROM object_entries WHERE class = ? AND object = ? AND key = ?",
  );
  const putEntry = db.query<never, [string, string, string, Uint8Array]>(
    `INSERT INTO object_entries (class, object, key, value) VALUES (?, ?, ?, ?)
     ON CONFLICT(class, object, key) DO UPDATE SET value = excluded.value`,
  );
  const deleteEntry = db.query<never, [string, string, string]>(
    "DELETE FROM object_entries WHERE class = ? AND object = ? AND key = ?",
  );
  const deleteEntries = db.query<never, [string, string]>("DELETE FROM object_entries WHERE class = ? AND object = ?");
  const getAlarm = db.query<{ at: number }, [string, string]>(
    "SELECT at FROM object_alarms WHERE class = ? AND object = ? AND firing = 0",
  );
  const setAlarm = db.query<never, [string, string, string | null, number]>(
    `INSERT INTO object_alarms (class, object, name, at) VALUES (?, ?, ?, ?)
     ON CONFLICT(class, object) DO UPDATE SET name = excluded.name, at = excluded.at, attempt = 0, firing = 0`,
  );
  const deleteAlarm = db.query<never, [string, string]>("DELETE FROM object_alarms WHERE class = ? AND object = ?");
  const pendingAlarms = db.query<AlarmRow, [number]>(
    "SELECT class, object, name, at, attempt FROM object_alarms WHERE firing = 0 ORDER BY at LIMIT ?",
  );
  const dueAlarms = db.query<AlarmRow, [number]>(
    "SELECT class, object, name, at, attempt FROM object_alarms WHERE firing = 0 AND at <= ? ORDER BY at",
  );
  const markFiring = db.query<never, [string, string]>("UPDATE object_alarms SET firing = 1 WHERE class = ? AND object = ?");
  const clearFired = db.query<never, [string, string]>(
    "DELETE FROM object_alarms WHERE class = ? AND object = ? AND firing = 1",
  );
  const retryFired = db.query<never, [number, string, string]>(
    "UPDATE object_alarms SET at = ?, attempt = attempt + 1, firing = 0 WHERE class = ? AND object = ? AND firing = 1",
  );
  const inTransaction = <T>(run: () => T): T => (db.inTransaction ? run() : db.transaction(run)());

  return {
    get(cls: string, object: string, key: string): unknown {
      const row = getEntry.get(cls, object, key);
      return row ? deserialize(row.value) : undefined;
    },
    put(cls: string, object: string, entries: Array<[string, unknown]>): void {
      const rows = entries.map(([key, value]) => [key, new Uint8Array(serialize(value))] as const);
      inTransaction(() => {
        for (const [key, value] of rows) putEntry.run(cls, object, key, value);
      });
    },
    delete(cls: string, object: string, keys: string[]): number {
      return inTransaction(() => keys.reduce((count, key) => count + deleteEntry.run(cls, object, key).changes, 0));
    },
    deleteAll(cls: string, object: string): void {
      deleteEntries.run(cls, object);
    },
    list(cls: string, object: string, options: ListOptions): Map<string, unknown> {
      const where = ["class = ?", "object = ?"];
      const values: Array<string | number> = [cls, object];
      const bound = (clause: string, ...bind: Array<string | number>) => {
        where.push(clause);
        values.push(...bind);
      };
      if (options.prefix) bound("key >= ? AND substr(key, 1, ?) = ?", options.prefix, [...options.prefix].length, options.prefix);
      if (options.start !== undefined) bound("key >= ?", options.start);
      if (options.startAfter !== undefined) bound("key > ?", options.startAfter);
      if (options.end !== undefined) bound("key < ?", options.end);
      const limit = options.limit === undefined ? "" : ` LIMIT ${Math.max(0, Math.floor(options.limit))}`;
      const rows = db
        .query<{ key: string; value: Uint8Array }, Array<string | number>>(
          `SELECT key, value FROM object_entries WHERE ${where.join(" AND ")} ORDER BY key${options.reverse ? " DESC" : ""}${limit}`,
        )
        .all(...values);
      return new Map(rows.map((row) => [row.key, deserialize(row.value)]));
    },
    getAlarm: (cls: string, object: string): number | null => getAlarm.get(cls, object)?.at ?? null,
    setAlarm(cls: string, object: string, name: string | null, at: number): void {
      setAlarm.run(cls, object, name, at);
    },
    deleteAlarm(cls: string, object: string): void {
      deleteAlarm.run(cls, object);
    },
    /** The earliest alarms not running, soonest first. */
    pendingAlarms: (limit: number): AlarmRow[] => pendingAlarms.all(limit),
    dueAlarms: (now: number): AlarmRow[] => dueAlarms.all(now),
    /** The handler is about to run: this is no longer the object's alarm. */
    alarmFiring(cls: string, object: string): void {
      markFiring.run(cls, object);
    },
    /** The handler finished: the alarm is gone, unless the handler set another. */
    alarmDone(cls: string, object: string): void {
      clearFired.run(cls, object);
    },
    /** The handler threw: run it again at `at`, unless it set another alarm itself. */
    alarmRetry(cls: string, object: string, at: number): void {
      retryFired.run(at, cls, object);
    },
  };
}

type ListOptions = {
  prefix?: string;
  start?: string;
  startAfter?: string;
  end?: string;
  limit?: number;
  reverse?: boolean;
};

const unsupported = (what: string) =>
  new Error(`${what} is not provided by the Bun object host; only the key-value storage API and alarms are.`);

/** One object's `ctx.storage`. */
export class HostStorage {
  constructor(
    private readonly store: ObjectStore,
    private readonly cls: string,
    private readonly object: string,
    private readonly name: string | null,
    /** The earliest alarm may have changed. */
    private readonly alarmsChanged: () => void,
  ) {}

  async get(keys: string | string[]): Promise<unknown> {
    if (typeof keys === "string") return this.store.get(this.cls, this.object, keys);
    const found = new Map<string, unknown>();
    for (const key of keys) {
      const value = this.store.get(this.cls, this.object, key);
      if (value !== undefined) found.set(key, value);
    }
    return found;
  }

  async put(key: string | Record<string, unknown>, value?: unknown): Promise<void> {
    // As on Workers: a single key with no value is refused, it is how a caller with a bug loses one unnoticed.
    if (typeof key === "string" && value === undefined) throw new TypeError("put() called with undefined value.");
    this.store.put(this.cls, this.object, typeof key === "string" ? [[key, value]] : Object.entries(key));
  }

  async delete(keys: string | string[]): Promise<boolean | number> {
    if (typeof keys === "string") return this.store.delete(this.cls, this.object, [keys]) > 0;
    return this.store.delete(this.cls, this.object, keys);
  }

  /** Every stored value; the alarm stays, so a caller that wants it gone deletes it too. */
  async deleteAll(): Promise<void> {
    this.store.deleteAll(this.cls, this.object);
  }

  async list(options: ListOptions = {}): Promise<Map<string, unknown>> {
    return this.store.list(this.cls, this.object, options);
  }

  async getAlarm(): Promise<number | null> {
    return this.store.getAlarm(this.cls, this.object);
  }

  async setAlarm(at: number | Date): Promise<void> {
    const time = at instanceof Date ? at.getTime() : at;
    if (!Number.isFinite(time)) throw new TypeError("setAlarm() needs a time in milliseconds since the epoch, or a Date.");
    this.store.setAlarm(this.cls, this.object, this.name, time);
    this.alarmsChanged();
  }

  async deleteAlarm(): Promise<void> {
    this.store.deleteAlarm(this.cls, this.object);
    this.alarmsChanged();
  }

  async sync(): Promise<void> {}

  get sql(): never {
    throw unsupported("storage.sql");
  }

  get kv(): never {
    throw unsupported("storage.kv");
  }

  transaction(): never {
    throw unsupported("storage.transaction()");
  }

  transactionSync(): never {
    throw unsupported("storage.transactionSync()");
  }
}
