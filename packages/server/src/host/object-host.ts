import type { Database } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";
import { logger } from "../log.js";
import { HostStorage, openObjectStore, type AlarmRow, type ObjectStore } from "./object-storage.js";
import {
  HostWebSocket,
  HostWebSocketPair,
  HostWebSocketRequestResponsePair,
  pairScope,
  upgradeScope,
} from "./web-socket.js";

/**
 * Runs the platform's Durable Object classes in a Bun process, so the server
 * can run without Cloudflare: one instance per name, its storage and alarm in
 * SQLite, its WebSockets joined to real connections, and its methods callable
 * through the same namespace and stub shapes the Worker uses.
 *
 * What it keeps from Workers, because the classes rely on it:
 *
 * - **A read-change-write of storage is never interleaved.** Every event (a
 *   call, a `fetch`, a socket message, an alarm) starts on its own turn of the
 *   event loop, and storage answers within the turn. So code that only awaits
 *   storage (and the local database) runs to its end before another event of
 *   any object starts; events interleave only where one waits on a timer, the
 *   network or another object, as on Workers.
 * - **Calls copy what crosses.** Arguments and results are structured clones.
 * - **Objects are forgotten when idle** and built again on the next event, with
 *   their sockets and attachments kept: the hibernation the classes are written for.
 * - **An alarm runs at least once**: it stays stored until its handler has
 *   finished, and a handler that throws is retried with a growing delay.
 *
 * What it does not provide is listed where it would be used: `storage.sql`,
 * storage transactions, jurisdictions.
 */

const log = logger("object-host");

export type HostedClass = new (ctx: any, env: any) => object;

export type ObjectHostOptions = {
  /** The SQLite database that holds every object's storage and alarm. */
  database: Database;
  /** The bindings each object is built with; read when an object is built, so it may be filled in afterwards. */
  env: object;
  /**
   * How long an object with nothing under way stays in memory. Workers lets go
   * after about ten seconds. `0` keeps every object for the life of the process.
   */
  idleMs?: number;
};

/** Methods Workers never exposes to a caller. */
const NOT_CALLABLE = new Set([
  "constructor", "fetch", "connect", "alarm", "webSocketMessage", "webSocketClose", "webSocketError", "dup",
]);
/** Workers gives up on an alarm after this many retries. */
const ALARM_RETRIES = 6;
const ALARM_RETRY_MS = 2_000;
/** The longest delay a timer takes. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** What an event that arrives after `close()` is refused with. */
export class HostStopped extends Error {
  constructor() {
    super("The object host has stopped.");
  }
}

export class HostObjectId {
  constructor(private readonly hex: string, readonly name?: string) {}

  toString(): string {
    return this.hex;
  }

  equals(other: unknown): boolean {
    return String(other) === this.hex;
  }
}

type Hosted = {
  cls: string;
  build: HostedClass;
  id: HostObjectId;
  storage: HostStorage;
  instance: object | null;
  /** The ends this object accepted; they outlive the instance. */
  sockets: Set<HostWebSocket>;
  autoResponse: HostWebSocketRequestResponsePair | null;
  /** Events and `waitUntil` work under way; the object is not forgotten while there is any. */
  busy: number;
  idleSince: number;
  /** A `blockConcurrencyWhile` under way; resolves to whether it succeeded. */
  gate: Promise<boolean> | null;
};

export type HostNamespace = {
  idFromName(name: string): HostObjectId;
  idFromString(hex: string): HostObjectId;
  newUniqueId(): HostObjectId;
  get(id: HostObjectId): any;
  getByName(name: string): any;
};

export class ObjectHost {
  private readonly store: ObjectStore;
  private readonly env: object;
  private readonly idleMs: number;
  private readonly classes = new Map<string, HostedClass>();
  private readonly objects = new Map<string, Hosted>();
  private readonly restoreGlobals: Array<() => void> = [];
  /** Objects whose alarm handler is running; an object's next alarm waits for it. */
  private readonly alarming = new Set<string>();
  private alarmTimer: ReturnType<typeof setTimeout> | null = null;
  private idleTimer: ReturnType<typeof setInterval> | null = null;
  private closed = false;

  constructor(options: ObjectHostOptions) {
    this.store = openObjectStore(options.database);
    this.env = options.env;
    this.idleMs = options.idleMs ?? 10_000;
    this.provideGlobal("WebSocketPair", HostWebSocketPair);
    this.provideGlobal("WebSocketRequestResponsePair", HostWebSocketRequestResponsePair);
    if (this.idleMs > 0) {
      this.idleTimer = setInterval(() => this.forgetIdle(), Math.max(10, this.idleMs / 2));
      this.idleTimer.unref?.();
    }
  }

  /** The binding for one class, as `env.SHOP_HUB` is on Workers. */
  namespace(className: string, build: HostedClass): HostNamespace {
    this.classes.set(className, build);
    const stub = (id: HostObjectId) => this.stub(className, id);
    const idFromName = (name: string) =>
      new HostObjectId(createHash("sha256").update(`${className}\n${name}`).digest("hex"), name);
    return {
      idFromName,
      idFromString(hex) {
        if (!/^[0-9a-f]{64}$/.test(hex)) throw new TypeError("Invalid Durable Object ID: expected 64 hex digits.");
        return new HostObjectId(hex);
      },
      newUniqueId: () => new HostObjectId(randomBytes(32).toString("hex")),
      get: stub,
      getByName: (name) => stub(idFromName(name)),
    };
  }

  /** Begin firing alarms, those that came due while the process was down first. */
  start(): void {
    this.scheduleAlarms();
  }

  /**
   * Let what is under way finish (a node whose connection just closed is marked
   * offline), for at most `graceMs`, then stop timers and give the globals back.
   */
  async close(graceMs = 2_000): Promise<void> {
    const until = Date.now() + graceMs;
    while ([...this.objects.values()].some((hosted) => hosted.busy) && Date.now() < until) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    this.closed = true;
    if (this.alarmTimer) clearTimeout(this.alarmTimer);
    if (this.idleTimer) clearInterval(this.idleTimer);
    for (const restore of this.restoreGlobals.splice(0)) restore();
  }

  /** How many objects are in memory now; for tests and diagnostics. */
  get awake(): number {
    let count = 0;
    for (const hosted of this.objects.values()) if (hosted.instance) count += 1;
    return count;
  }

  private provideGlobal(name: string, value: unknown): void {
    const scope = globalThis as Record<string, unknown>;
    const had = name in scope;
    const previous = scope[name];
    scope[name] = value;
    this.restoreGlobals.push(() => {
      if (scope[name] !== value) return;
      if (had) scope[name] = previous;
      else delete scope[name];
    });
  }

  private hosted(cls: string, id: HostObjectId): Hosted {
    const key = `${cls}\n${id}`;
    const known = this.objects.get(key);
    if (known) return known;
    const build = this.classes.get(cls);
    if (!build) throw new Error(`No Durable Object class is hosted as ${cls}.`);
    const hosted: Hosted = {
      cls,
      build,
      id,
      storage: new HostStorage(this.store, cls, id.toString(), id.name ?? null, () => this.scheduleAlarms()),
      instance: null,
      sockets: new Set(),
      autoResponse: null,
      busy: 0,
      idleSince: Date.now(),
      gate: null,
    };
    this.objects.set(key, hosted);
    return hosted;
  }

  private stub(cls: string, id: HostObjectId): object {
    const host = this;
    const fetch = (input: Request | string | URL, init?: RequestInit) =>
      host.fetch(host.hosted(cls, id), input instanceof Request && !init ? input : new Request(input, init));
    return new Proxy({}, {
      get(_target, property) {
        // Not a thenable: a caller may `await` the stub itself.
        if (typeof property !== "string" || property === "then") return undefined;
        if (property === "fetch") return fetch;
        if (property === "id") return id;
        if (property === "name") return id.name;
        return (...args: unknown[]) => host.call(host.hosted(cls, id), property, args);
      },
    });
  }

  /**
   * Run one event of an object: on its own turn of the event loop, after any
   * `blockConcurrencyWhile`, with the object held in memory until it is done.
   */
  private async deliver<T>(hosted: Hosted, run: (instance: any) => T | Promise<T>): Promise<T> {
    hosted.busy += 1;
    try {
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (this.closed) throw new HostStopped();
      const instance = (hosted.instance ??= new hosted.build(this.state(hosted), this.env));
      while (hosted.gate) {
        if (!(await hosted.gate)) throw new Error("The object was reset: its blockConcurrencyWhile() callback threw.");
      }
      return await run(instance);
    } finally {
      hosted.busy -= 1;
      hosted.idleSince = Date.now();
    }
  }

  private call(hosted: Hosted, name: string, args: unknown[]): Promise<unknown> {
    const sent = copy(args, hosted.cls, name) as unknown[];
    return this.deliver(hosted, async (instance) => {
      // Only what the class declares is callable: not handlers, not a field that happens to hold a function.
      const method = NOT_CALLABLE.has(name) || name in Object.prototype || Object.hasOwn(instance, name)
        ? undefined
        : instance[name];
      if (typeof method !== "function") {
        throw new TypeError(`The RPC receiver does not implement the method "${name}".`);
      }
      return copy(await method.apply(instance, sent), hosted.cls, name);
    });
  }

  private fetch(hosted: Hosted, request: Request): Promise<Response> {
    return this.deliver(hosted, async (instance) => {
      if (typeof instance.fetch !== "function") throw new TypeError(`${hosted.cls} does not implement fetch().`);
      const made = { pairs: [] as HostWebSocketPair[] };
      // An end the object kept whose other end goes to nobody (it threw, or answered
      // something else) is closed, as it is when Workers drops the end nobody holds.
      const abandon = (pairs: HostWebSocketPair[]) => {
        for (const entry of pairs) (entry[0].tags ? entry[1] : entry[0]).close(1006, "");
      };
      let response: Response;
      try {
        response = await pairScope.run(made, () => instance.fetch(request));
      } catch (error) {
        abandon(made.pairs);
        throw error;
      }
      // The end the object kept says which one it meant to return.
      const pair = response.status === 101 ? made.pairs.find((entry) => entry[0].tags || entry[1].tags) : undefined;
      abandon(made.pairs.filter((entry) => entry !== pair));
      if (response.status !== 101) return response;
      if (!pair) throw new TypeError(`${hosted.cls} answered 101 without accepting a WebSocket.`);
      const client = pair[0].tags ? pair[1] : pair[0];
      const upgrading = upgradeScope.getStore();
      if (!upgrading || upgrading.socket) {
        // Nothing is asking for this connection: let the object see it close.
        client.close(1011, "No connection to upgrade");
      } else {
        upgrading.socket = client;
      }
      return response;
    });
  }

  private state(hosted: Hosted): object {
    const host = this;
    return {
      id: hosted.id,
      storage: hosted.storage,
      waitUntil(promise: Promise<unknown>) {
        hosted.busy += 1;
        Promise.resolve(promise)
          .catch((error) => log.error(`${hosted.cls} left work that failed`, { error }))
          .finally(() => {
            hosted.busy -= 1;
            hosted.idleSince = Date.now();
          });
      },
      acceptWebSocket(socket: HostWebSocket, tags: string[] = []) {
        if (!(socket instanceof HostWebSocket)) throw new TypeError("acceptWebSocket() needs an end of a WebSocketPair.");
        if (socket.tags) throw new TypeError("This WebSocket was already accepted.");
        if (tags.length > 10 || tags.some((tag) => tag.length > 256)) {
          throw new TypeError("A WebSocket takes at most 10 tags of at most 256 characters each.");
        }
        socket.tags = [...tags];
        hosted.sockets.add(socket);
        socket.attach({
          message: (data) => host.socketMessage(hosted, socket, data),
          close: (code, reason) => host.socketClosed(hosted, socket, code, reason),
        });
      },
      getWebSockets(tag?: string) {
        return [...hosted.sockets].filter((socket) => tag === undefined || socket.tags!.includes(tag));
      },
      getTags(socket: HostWebSocket) {
        return [...(socket.tags ?? [])];
      },
      setWebSocketAutoResponse(pair?: HostWebSocketRequestResponsePair) {
        hosted.autoResponse = pair ?? null;
      },
      getWebSocketAutoResponse() {
        return hosted.autoResponse;
      },
      getWebSocketAutoResponseTimestamp(socket: HostWebSocket) {
        return socket.autoResponseAt;
      },
      blockConcurrencyWhile<T>(callback: () => Promise<T>): Promise<T> {
        const before = hosted.gate;
        const result = (async () => {
          if (before) await before;
          return callback();
        })();
        const gate: Promise<boolean> = result.then(() => true, (error) => {
          log.error(`${hosted.cls} was reset: blockConcurrencyWhile() threw`, { error });
          hosted.instance = null;
          return false;
        }).finally(() => {
          if (hosted.gate === gate) hosted.gate = null;
        });
        hosted.gate = gate;
        return result;
      },
      abort(reason?: string): never {
        hosted.instance = null;
        throw new Error(reason ?? "The object was aborted.");
      },
    };
  }

  private socketMessage(hosted: Hosted, socket: HostWebSocket, data: string | ArrayBuffer): void {
    const auto = hosted.autoResponse;
    if (auto && data === auto.request) {
      // Answered without waking the object, as on Workers.
      socket.autoResponseAt = new Date();
      try {
        socket.send(auto.response);
      } catch {
        // The object closed this end meanwhile.
      }
      return;
    }
    this.deliver(hosted, (instance) => instance.webSocketMessage?.(socket, data))
      .catch((error) => error instanceof HostStopped || log.error(`${hosted.cls} failed on a WebSocket message`, { error }));
  }

  private socketClosed(hosted: Hosted, socket: HostWebSocket, code: number, reason: string): void {
    this.deliver(hosted, (instance) => instance.webSocketClose?.(socket, code, reason, code !== 1006))
      .catch((error) => error instanceof HostStopped || log.error(`${hosted.cls} failed on a WebSocket close`, { error }))
      .finally(() => {
        socket.end();
        hosted.sockets.delete(socket);
      });
  }

  private scheduleAlarms(): void {
    if (this.closed) return;
    if (this.alarmTimer) clearTimeout(this.alarmTimer);
    this.alarmTimer = null;
    const next = this.store.pendingAlarms(this.alarming.size + 1).find((alarm) => !this.alarming.has(alarmKey(alarm)));
    if (!next) return;
    this.alarmTimer = setTimeout(() => this.fireDueAlarms(), Math.min(Math.max(0, next.at - Date.now()), MAX_TIMER_MS));
    this.alarmTimer.unref?.();
  }

  private fireDueAlarms(): void {
    this.alarmTimer = null;
    if (this.closed) return;
    for (const alarm of this.store.dueAlarms(Date.now())) {
      if (this.alarming.has(alarmKey(alarm))) continue;
      this.alarming.add(alarmKey(alarm));
      this.store.alarmFiring(alarm.class, alarm.object);
      void this.fireAlarm(alarm).finally(() => {
        this.alarming.delete(alarmKey(alarm));
        this.scheduleAlarms();
      });
    }
    this.scheduleAlarms();
  }

  private async fireAlarm(alarm: AlarmRow): Promise<void> {
    if (!this.classes.has(alarm.class)) {
      // Left by a class this server no longer hosts.
      this.store.alarmDone(alarm.class, alarm.object);
      return;
    }
    const hosted = this.hosted(alarm.class, new HostObjectId(alarm.object, alarm.name ?? undefined));
    try {
      await this.deliver(hosted, (instance) => instance.alarm?.({ isRetry: alarm.attempt > 0, retryCount: alarm.attempt }));
      this.store.alarmDone(alarm.class, alarm.object);
    } catch (error) {
      if (this.closed) return;
      if (alarm.attempt >= ALARM_RETRIES) {
        log.error(`${alarm.class} alarm failed ${alarm.attempt + 1} times and was dropped`, { error });
        this.store.alarmDone(alarm.class, alarm.object);
      } else {
        log.error(`${alarm.class} alarm failed and will run again`, { error, attempt: alarm.attempt + 1 });
        this.store.alarmRetry(alarm.class, alarm.object, Date.now() + ALARM_RETRY_MS * 2 ** alarm.attempt);
      }
    }
  }

  private forgetIdle(): void {
    const now = Date.now();
    for (const [key, hosted] of this.objects) {
      if (hosted.busy || now - hosted.idleSince < this.idleMs) continue;
      hosted.instance = null;
      if (!hosted.sockets.size) this.objects.delete(key);
    }
  }
}

const alarmKey = (alarm: AlarmRow) => `${alarm.class}\n${alarm.object}`;

const warned = new Set<string>();

/** What crosses a call is a copy, so neither side can change what the other holds. */
function copy(value: unknown, cls: string, method: string): unknown {
  try {
    return structuredClone(value);
  } catch {
    // Something only a reference can carry (a function, a stream). It works here, in one process.
    const where = `${cls}.${method}`;
    if (!warned.has(where)) {
      warned.add(where);
      log.warn(`${where} passed a value that cannot be copied; it was passed by reference`);
    }
    return value;
  }
}
