import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { MachineRelay } from "../src/durable-objects/machine-relay.js";
import { createD1DatabaseFromSqlite, initializeLocalDatabase } from "../src/local-server.js";
import { coinGate, coinLimit } from "../src/resources/capabilities/cabinet.js";
import { createRuntimeBus } from "../src/resources/capabilities/runtime.js";
import { atPlay, playing, settledGameCoins } from "../src/resources/playing.js";
import { can, coinConfigOf, loadResource } from "../src/resources/resource.js";

const SHOP = "shop-1";
const io = { transport: "embedded", nodeId: "io_m1", channel: "m_io", keys: [] };
const keys = { buttons: [{ id: "f3", name: "投币", mode: "keyboard", key: 114 }, { id: "f1", name: "投币 F1", mode: "keyboard", key: 112 }] };
const program = (name: string, title: string, coin?: unknown) => ({ name, title, path: `D:\\${name}.bat`, ...(coin ? { coin } : {}) });
const games = [
  program("mai", "舞萌"),
  program("ong", "音击", { keyId: "f1", cap: 5, afterSwipe: false }),
  program("web", "网页", { keyId: null, cap: null, afterSwipe: false }),
];

class FakeSocket {
  readyState = 1;
  private attachment: unknown = null;
  send() {}
  close() { this.readyState = 3; }
  serializeAttachment(value: unknown) { this.attachment = structuredClone(value); }
  deserializeAttachment() { return structuredClone(this.attachment); }
}

beforeEach(() => { (globalThis as any).WebSocketPair = class { readonly 0 = new FakeSocket(); readonly 1 = new FakeSocket(); }; });
afterEach(() => { delete (globalThis as any).WebSocketPair; });

function fixture(programs: unknown[] = games) {
  const sqlite = new Database(":memory:");
  initializeLocalDatabase(sqlite);
  sqlite.run("PRAGMA foreign_keys=OFF");
  sqlite.run("INSERT INTO machines(shop_id,id,public_id,name,enabled) VALUES (?,'m1','pub','1 号机',1)", [SHOP]);
  const bind = (capability: string, config: unknown) => sqlite.run(
    "INSERT INTO device_capabilities(shop_id,device_id,capability,config_json,secret_json,created_at,updated_at) VALUES (?,'m1',?,?,'{}','2026-01-01','2026-01-01')",
    [SHOP, capability, JSON.stringify(config)]);
  bind("hinata_io", io);
  bind("keys", keys);
  bind("coin", { keyId: "f3", cap: 3, afterSwipe: false });
  bind("host", { nodeId: "ln_m1", defaultProgram: null, programs });
  for (const [id, kind, channel] of [["io_m1", "hinata_io", "m_io"], ["ln_m1", "launcher", "ln_chan"]]) sqlite.run(
    "INSERT INTO shop_nodes(shop_id,id,kind,name,enabled,channel,config_json,created_at,updated_at) VALUES (?,?,?,'1 号机',1,?,'{}','2026-01-01','2026-01-01')",
    [SHOP, id!, kind!, channel!]);
  // What the launcher's relay stored of it (`node_presence`): setting either writes the row, as the relay does.
  const stored = { online: true, program: "mai" as string | null };
  const store = () => sqlite.run(
    "INSERT OR REPLACE INTO node_presence(channel,shop_id,online,e2ee,program,updated_at) VALUES ('ln_chan',?,?,0,?,'2026-01-01')",
    [SHOP, stored.online ? 1 : 0, stored.program]);
  store();
  const launcher = {
    get online() { return stored.online; },
    set online(value: boolean) { stored.online = value; store(); },
    get program() { return stored.program; },
    set program(value: string | null) { stored.program = value; store(); },
  };
  const pressed: unknown[] = [];
  const env = {
    DB: createD1DatabaseFromSqlite(sqlite),
    MACHINE_RELAY: { getByName: (channel: string) => channel === "ln_chan" ? {
      async nodeStatus() { return { online: launcher.online, program: launcher.program, kind: "launcher", version: null, model: null, e2ee: false }; },
      async callNode(_method: string, params: { key: number }) { pressed.push(params.key); return { ok: true, result: {} }; },
    } : relay },
  } as any;
  const storage = new Map<string, unknown>();
  let sockets: FakeSocket[] = [];
  const relay: MachineRelay = new MachineRelay({
    storage: {
      async get(key: string) { return structuredClone(storage.get(key)); },
      async put(key: string, value: unknown) { storage.set(key, structuredClone(value)); },
      async delete(key: string) { return storage.delete(key); },
      async getAlarm() { return null; }, async setAlarm() {}, async deleteAlarm() {},
    },
    acceptWebSocket(ws: FakeSocket) { sockets.push(ws); },
    getWebSockets() { return sockets; },
  } as any, env);
  let revision = 0;
  return {
    env, launcher, pressed, device: async () => (await loadResource(env.DB, SHOP, "m1"))!,
    /** A game's process starts: its IO connects, and the one before is gone. */
    async start(game: string | null) {
      sockets = [];
      if (game) launcher.program = game;
      await relay.fetch(new Request("https://prism.test/node/ws", { headers: {
        Upgrade: "websocket", "x-prism-relay-shop": SHOP, "x-prism-relay-node": "io_m1", "x-prism-relay-machine": "m1",
        "x-prism-relay-kind": "hinata_io", "x-prism-relay-channel": "m_io",
      } }));
    },
    read: (credit: number, totalCoin: number) => relay.webSocketMessage(sockets.at(-1) as any, JSON.stringify({
      jsonrpc: "2.0", method: "event.cabinetSnapshot", params: {
        revision: ++revision, read_at_ms: revision, players: [{ credit, remain: 0 }], credit_config: { cost: [1] },
        bookkeeping: { total_coin: totalCoin, coin_credit: totalCoin, service_credit: 0, emoney_credit: 0, total_credit: totalCoin },
      },
    })),
    told: () => sqlite.query<{ name: string; payload_json: string }, []>(
      "SELECT name, payload_json FROM shop_events WHERE kind='signal' AND name LIKE 'cabinet.%' ORDER BY rowid",
    ).all().map(({ name, payload_json }) => { const p = JSON.parse(payload_json); return [name, p.coins ?? p.credits ?? null, p.game ?? null]; }),
  };
}

describe("each game's books", () => {
  it("takes going to another game for neither coins nor a reset, and counts each game's own", async () => {
    const f = fixture();
    await f.start("mai");
    await f.read(0, 10);
    // More coins in its lifetime than the other game, then fewer.
    await f.start("ong");
    await f.read(0, 500);
    expect(f.told()).toEqual([]);
    await f.read(1, 501);
    await f.start("mai");
    // Two went in by hand before the books were read again.
    await f.read(2, 12);
    expect(f.told()).toEqual([["cabinet.coin", 1, "音击"], ["cabinet.coin", 2, "舞萌"]]);
  });

  it("waits to learn whose books they are, and tells nothing twice", async () => {
    const f = fixture();
    await f.start("mai");
    await f.read(0, 10);
    f.launcher.online = false;
    await f.start(null);
    await f.read(0, 10);
    await f.read(1, 11);
    expect(f.told()).toEqual([["cabinet.coin", 1, null]]);
    f.launcher.online = true;
    await f.read(2, 12);
    expect(f.told().slice(1)).toEqual([["cabinet.coin", 1, "舞萌"]]);
    // And a connection that never learned it does not compare with another's.
    f.launcher.online = false;
    await f.start(null);
    await f.read(0, 900);
    expect(f.told()).toHaveLength(2);
  });

  it("keeps the books of a machine with one game as they were", async () => {
    const f = fixture([program("mai", "舞萌")]);
    f.launcher.online = false;
    await f.start(null);
    await f.read(0, 10);
    await f.start(null);
    await f.read(1, 11);
    expect(f.told()).toEqual([["cabinet.coin", 1, null]]);
  });
});

describe("each game's coin", () => {
  it("holds a coin to the running game's limit and never to another game's credits", async () => {
    const f = fixture();
    const limit = async () => coinLimit(f.env.DB, SHOP, await atPlay(f.env.DB, f.env, await f.device()));
    await f.start("mai");
    await f.read(3, 10);
    expect(await limit()).toBe("full");
    await f.start("ong");
    // Its books are not read yet: the three credits are the other game's.
    expect(await limit()).toBe("unknown");
    await f.read(3, 500);
    expect(await limit()).toBe("room");
    await f.read(5, 502);
    expect(await limit()).toBe("full");
    // Without the launcher, the game whose IO is connected decides.
    f.launcher.online = false;
    expect(await limit()).toBe("full");
    expect(await coinGate(f.env.DB, SHOP, playing(await f.device(), "mai"), "op")).toBe("unknown");
  });

  it("presses the running game's key, and none for a game that takes no coin", async () => {
    const f = fixture();
    const coin = async () => createRuntimeBus({ db: f.env.DB, env: f.env, shopId: SHOP, via: { channel: "merchant", resourceId: null } })
      .perform({ device: await f.device(), action: "coin", actor: { type: "staff", staffId: "s" } });
    await coin();
    f.launcher.program = "ong";
    await coin();
    expect(f.pressed).toEqual([114, 112]);
    f.launcher.program = "web";
    expect(can(await atPlay(f.env.DB, f.env, await f.device()), "coin")).toBe(false);
    expect((await coin()).operation.status).toBe("failed");
    expect(f.pressed).toHaveLength(2);
  });

  it("saves only a coin the machine can carry out", async () => {
    const host = { nodeId: "ln_m1", defaultProgram: null, programs: [
      program("a", "A", { keyId: "gone", cap: 3, afterSwipe: true }), program("b", "B", { keyId: "f1", cap: 3, afterSwipe: true }), program("c", "C"),
    ] } as any;
    const coins = (transport: string) => settledGameCoins(host, keys as any, { ...io, transport } as any).programs.map((one) => one.coin);
    expect(coins("embedded")).toEqual([{ keyId: null, cap: 3, afterSwipe: false }, { keyId: "f1", cap: 3, afterSwipe: true }, undefined]);
    expect(coins("external")).toEqual([{ keyId: null, cap: null, afterSwipe: false }, { keyId: "f1", cap: null, afterSwipe: false }, undefined]);
    const f = fixture();
    expect(coinConfigOf(playing(await f.device(), "mai"))).toMatchObject({ keyId: "f3", cap: 3 });
  });
});
