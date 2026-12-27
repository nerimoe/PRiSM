import { afterEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { ObjectHost, type HostNamespace } from "../src/host/object-host.js";
import { joinConnection, upgradeScope, type HostWebSocket } from "../src/host/web-socket.js";

/**
 * The Bun host for Durable Objects (`src/host/object-host.ts`), against small
 * classes written the way the platform's are: storage for what must last,
 * fields for what need not, handlers for sockets and alarms.
 */

const events: string[] = [];
let built = 0;

class Counter {
  /** Lost when the object is forgotten; storage is what lasts. */
  memory = 0;
  secret = () => "not callable";

  constructor(readonly ctx: any, readonly env: any) {
    built += 1;
  }

  async add(by = 1): Promise<number> {
    const next = ((await this.ctx.storage.get("count")) ?? 0) + by;
    await this.ctx.storage.put("count", next);
    this.memory += by;
    return next;
  }

  async count(): Promise<{ stored: number; memory: number }> {
    return { stored: (await this.ctx.storage.get("count")) ?? 0, memory: this.memory };
  }

  /** Waits on a timer between reading and writing: another event may come in between. */
  async slowAdd(waitMs: number): Promise<void> {
    events.push("slow started");
    await Bun.sleep(waitMs);
    events.push("slow finished");
  }

  async note(text: string): Promise<void> {
    events.push(text);
  }

  async keep(value: unknown): Promise<unknown> {
    await this.ctx.storage.put("kept", value);
    return this.ctx.storage.get("kept");
  }

  async change(list: number[]): Promise<number[]> {
    list.push(99);
    return list;
  }

  async entries(options?: object): Promise<Array<[string, unknown]>> {
    return [...(await this.ctx.storage.list(options)).entries()];
  }

  async fill(): Promise<{ one: boolean; many: number; some: Array<[string, unknown]> }> {
    await this.ctx.storage.put({ "req:1": 1, "req:2": 2, "req:3": 3, other: "x" });
    const one = await this.ctx.storage.delete("req:1");
    const many = await this.ctx.storage.delete(["req:2", "nothing"]);
    return { one, many, some: [...(await this.ctx.storage.get(["req:3", "other", "gone"])).entries()] };
  }

  async fail(): Promise<never> {
    throw new RangeError("no");
  }

  async wakeAt(at: number): Promise<number | null> {
    await this.ctx.storage.setAlarm(at);
    return this.ctx.storage.getAlarm();
  }

  async alarm(info: { retryCount: number }): Promise<void> {
    events.push(`alarm ${info.retryCount} pending=${await this.ctx.storage.getAlarm()}`);
    const plan = await this.ctx.storage.get("alarm-plan");
    if (plan === "throw-once" && info.retryCount === 0) throw new Error("first run fails");
    if (plan === "again") {
      await this.ctx.storage.put("alarm-plan", "done");
      await this.ctx.storage.setAlarm(Date.now() + 5);
    }
  }

  async plan(what: string): Promise<void> {
    await this.ctx.storage.put("alarm-plan", what);
  }

  async askOther(name: string): Promise<number> {
    return this.env.COUNTER.getByName(name).add(10);
  }
}

class Room {
  constructor(readonly ctx: any) {
    built += 1;
    ctx.setWebSocketAutoResponse(new (globalThis as any).WebSocketRequestResponsePair("ping", "pong"));
  }

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("upgrade") !== "websocket") return new Response("plain", { status: 200 });
    const [client, server] = Object.values(new (globalThis as any).WebSocketPair()) as HostWebSocket[];
    const name = new URL(request.url).searchParams.get("name") ?? "guest";
    this.ctx.acceptWebSocket(server!, ["member", `name:${name}`]);
    server!.serializeAttachment({ name });
    if (name === "unlucky") throw new Error("failed after accepting");
    server!.send(`welcome ${name}`);
    return new Response(null, { status: 101, webSocket: client } as unknown as ResponseInit);
  }

  async webSocketMessage(socket: HostWebSocket, message: string): Promise<void> {
    const { name } = socket.deserializeAttachment() as { name: string };
    for (const member of this.ctx.getWebSockets("member")) member.send(`${name}: ${message}`);
  }

  async webSocketClose(socket: HostWebSocket, code: number, reason: string): Promise<void> {
    const { name } = socket.deserializeAttachment() as { name: string };
    events.push(`${name} left ${code} ${reason} state=${socket.readyState}`);
    socket.close(code, reason);
  }

  async members(): Promise<string[]> {
    return this.ctx.getWebSockets("member").map((socket: HostWebSocket) => (socket.deserializeAttachment() as { name: string }).name);
  }

  async kick(name: string): Promise<void> {
    for (const socket of this.ctx.getWebSockets(`name:${name}`)) socket.close(4000, "kicked");
  }
}

/** A real connection's part: what the object sent, and how it was closed. */
function guest() {
  const visitor = {
    received: [] as string[],
    closed: null as { code?: number; reason?: string } | null,
    connection: {
      send: (data: string | ArrayBuffer) => visitor.received.push(String(data)),
      close: (code?: number, reason?: string) => {
        visitor.closed = { code, reason };
      },
    },
  };
  return visitor;
}

const settle = (ms = 30) => Bun.sleep(ms);

describe("the Bun host for Durable Objects", () => {
  let host: ObjectHost | undefined;
  let database: Database;

  const start = (options: { idleMs?: number; database?: Database } = {}) => {
    database = options.database ?? new Database(":memory:");
    const env: Record<string, unknown> = {};
    host = new ObjectHost({ database, env, idleMs: options.idleMs ?? 0 });
    const counters = host.namespace("Counter", Counter);
    const rooms = host.namespace("Room", Room);
    env.COUNTER = counters;
    host.start();
    return { counters, rooms };
  };

  /** Connect to a room the way the server does: the object's `101` names the end to join. */
  const join = async (rooms: HostNamespace, room: string, name: string) => {
    const upgrading = { socket: null as HostWebSocket | null };
    const response: Response = await upgradeScope.run(upgrading, () =>
      rooms.getByName(room).fetch(new Request(`http://room/?name=${name}`, { headers: { upgrade: "websocket" } })));
    expect(response.status).toBe(101);
    const visitor = guest();
    return Object.assign(visitor, { joined: joinConnection(upgrading.socket!, visitor.connection) });
  };

  afterEach(async () => {
    await host?.close(200);
    host = undefined;
    events.length = 0;
    built = 0;
  });

  it("keeps one object per name, with storage of its own", async () => {
    const { counters } = start();
    expect(await counters.getByName("a").add()).toBe(1);
    expect(await counters.getByName("a").add(2)).toBe(3);
    expect(await counters.getByName("b").add()).toBe(1);
    expect(await counters.get(counters.idFromName("a")).count()).toEqual({ stored: 3, memory: 3 });
    expect(built).toBe(2);
    expect(counters.idFromName("a").toString()).toMatch(/^[0-9a-f]{64}$/);
    expect(counters.idFromName("a").equals(counters.idFromName("a"))).toBe(true);
    expect(counters.idFromName("a").equals(counters.idFromName("b"))).toBe(false);
  });

  it("stores values as they were given, and lists and deletes by key", async () => {
    const { counters } = start();
    const stub = counters.getByName("values");
    const value = { at: new Date(5), seen: new Map([["a", new Set([1])]]), missing: undefined, bytes: new Uint8Array([1, 2]) };
    expect(await stub.keep(value)).toEqual(value);
    expect(await stub.fill()).toEqual({ one: true, many: 1, some: [["req:3", 3], ["other", "x"]] });
    await stub.keep(1);
    expect(await stub.entries({ prefix: "req:" })).toEqual([["req:3", 3]]);
    expect(await stub.entries({ reverse: true, limit: 2 })).toEqual([["req:3", 3], ["other", "x"]]);
    expect(await stub.entries({ start: "kept", end: "req:" })).toEqual([["kept", 1], ["other", "x"]]);
  });

  it("copies what crosses a call, and only calls what the class declares", async () => {
    const { counters } = start();
    const stub = counters.getByName("calls");
    const mine = [1, 2];
    expect(await stub.change(mine)).toEqual([1, 2, 99]);
    expect(mine).toEqual([1, 2]);
    // A stub is not a promise: awaiting one gives the stub back.
    expect(typeof (await stub).add).toBe("function");
    expect(stub.fail()).rejects.toThrow(RangeError);
    for (const hidden of ["alarm", "fetch2", "secret", "constructor", "toString"]) {
      expect(stub[hidden]()).rejects.toThrow(`does not implement the method "${hidden}"`);
    }
  });

  it("never interleaves a read-change-write of storage, even for calls made together", async () => {
    const { counters } = start();
    const stub = counters.getByName("busy");
    const results = await Promise.all(Array.from({ length: 25 }, () => stub.add()));
    expect([...results].sort((a, b) => a - b)).toEqual(Array.from({ length: 25 }, (_, index) => index + 1));
    // One object calling another is a call like any other.
    expect(await stub.askOther("elsewhere")).toBe(10);
  });

  it("lets another event in while one waits on a timer", async () => {
    const { counters } = start();
    const stub = counters.getByName("waiting");
    await Promise.all([stub.slowAdd(40), stub.note("came in between")]);
    expect(events).toEqual(["slow started", "came in between", "slow finished"]);
  });

  it("forgets an idle object and builds it again from what it stored", async () => {
    const { counters } = start({ idleMs: 40 });
    const stub = counters.getByName("sleepy");
    await stub.add(5);
    expect(host!.awake).toBe(1);
    await settle(150);
    expect(host!.awake).toBe(0);
    expect(await stub.count()).toEqual({ stored: 5, memory: 0 });
    expect(built).toBe(2);
  });

  it("holds an object in memory while a call to it is under way", async () => {
    const { counters } = start({ idleMs: 30 });
    const stub = counters.getByName("held");
    const slow = stub.slowAdd(150);
    await settle(100);
    expect(host!.awake).toBe(1);
    await slow;
  });

  it("wakes an object for its alarm, once, with no alarm pending while it runs", async () => {
    const { counters } = start();
    const stub = counters.getByName("alarmed");
    const at = Date.now() + 30;
    expect(await stub.wakeAt(at)).toBe(at);
    await settle(120);
    expect(events).toEqual(["alarm 0 pending=null"]);
    expect(database.query("SELECT COUNT(*) AS n FROM object_alarms").get()).toEqual({ n: 0 });
  });

  it("keeps the alarm a handler sets for itself", async () => {
    const { counters } = start();
    const stub = counters.getByName("repeating");
    await stub.plan("again");
    await stub.wakeAt(Date.now() + 10);
    await settle(150);
    expect(events).toHaveLength(2);
  });

  it("runs an alarm again when its handler throws", async () => {
    const { counters } = start();
    const stub = counters.getByName("failing");
    await stub.plan("throw-once");
    await stub.wakeAt(Date.now() + 10);
    await settle(100);
    expect(events).toEqual(["alarm 0 pending=null"]);
    // Still stored, for two seconds later, as the first retry.
    const kept = database.query("SELECT at, attempt, firing FROM object_alarms").get() as { at: number; attempt: number; firing: number };
    expect(kept).toMatchObject({ attempt: 1, firing: 0 });
    expect(kept.at).toBeGreaterThan(Date.now() + 1_000);
  });

  it("fires the alarms that came due while the process was down", async () => {
    const shared = new Database(":memory:");
    const first = start({ database: shared });
    await first.counters.getByName("overnight").add(7);
    await first.counters.getByName("overnight").wakeAt(Date.now() + 40);
    await host!.close(200);
    await settle(80);
    expect(events).toEqual([]);

    const second = start({ database: shared });
    await settle(80);
    expect(events).toEqual(["alarm 0 pending=null"]);
    expect(await second.counters.getByName("overnight").count()).toEqual({ stored: 7, memory: 0 });
  });

  it("joins the socket an object accepts to the connection that asked for it", async () => {
    const { rooms } = start();
    const ada = await join(rooms, "lobby", "ada");
    const bob = await join(rooms, "lobby", "bob");
    // What the object sent before the connection existed is not lost.
    expect(ada.received).toEqual(["welcome ada"]);

    ada.joined.message("hello");
    await settle();
    expect(bob.received).toEqual(["welcome bob", "ada: hello"]);
    expect(await rooms.getByName("lobby").members()).toEqual(["ada", "bob"]);

    // The client leaves: the object hears it, and the socket is gone afterwards.
    bob.joined.closed(1001, "going away");
    await settle();
    expect(events).toEqual(["bob left 1001 going away state=2"]);
    expect(await rooms.getByName("lobby").members()).toEqual(["ada"]);

    // The object closes one itself: the connection is closed with what it said.
    await rooms.getByName("lobby").kick("ada");
    expect(ada.closed).toEqual({ code: 4000, reason: "kicked" });
    ada.joined.closed(4000, "kicked");
    await settle();
    expect(await rooms.getByName("lobby").members()).toEqual([]);
  });

  it("answers a keep-alive without waking the object, and keeps sockets while it sleeps", async () => {
    const { rooms } = start({ idleMs: 40 });
    const ada = await join(rooms, "quiet", "ada");
    await settle(150);
    expect(host!.awake).toBe(0);

    ada.joined.message("ping");
    await settle();
    expect(ada.received).toEqual(["welcome ada", "pong"]);
    expect(host!.awake).toBe(0);

    // A real message wakes it, and the socket still knows who it is.
    ada.joined.message("still here");
    await settle();
    expect(ada.received.at(-1)).toBe("ada: still here");
    expect(built).toBe(2);
  });

  it("closes the object's end when nothing takes the connection", async () => {
    const { rooms } = start();
    const response: Response = await rooms.getByName("nobody").fetch(
      new Request("http://room/?name=lost", { headers: { upgrade: "websocket" } }),
    );
    expect(response.status).toBe(101);
    await settle();
    expect(events).toEqual(["lost left 1011 No connection to upgrade state=2"]);
    expect(await (await rooms.getByName("nobody").fetch(new Request("http://room/"))).text()).toBe("plain");
  });

  it("does not keep a socket whose connection never came to be", async () => {
    const { rooms } = start();
    const room = rooms.getByName("flaky");
    expect(room.fetch(new Request("http://room/?name=unlucky", { headers: { upgrade: "websocket" } }))).rejects.toThrow("failed after accepting");
    await settle();
    expect(events).toEqual(["unlucky left 1006  state=2"]);
    expect(await room.members()).toEqual([]);
  });

  it("refuses what it does not provide instead of pretending", async () => {
    start();
    const { HostStorage, openObjectStore } = await import("../src/host/object-storage.js");
    const storage = new HostStorage(openObjectStore(new Database(":memory:")), "Counter", "x", null, () => undefined);
    expect(() => storage.sql).toThrow("not provided by the Bun object host");
    expect(() => storage.transaction()).toThrow("not provided by the Bun object host");
    expect(storage.put("key", undefined)).rejects.toThrow("undefined value");
  });
});
