import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { MachineRelay } from "../src/durable-objects/machine-relay.js";
import { relayGateway } from "../src/gateway/machine-relay-gateway.js";
import { createD1DatabaseFromSqlite, initializeLocalDatabase } from "../src/local-server.js";
import { launchedIoToken } from "../src/resources/launched-io.js";
import { deriveNodeRuntimeConfig, getNode } from "../src/resources/nodes.js";

const SHOP = "shop-1", KEY = "platform-key", AT = "2026-01-01T00:00:00Z";

function fixture() {
  const sqlite = new Database(":memory:");
  initializeLocalDatabase(sqlite);
  sqlite.run("PRAGMA foreign_keys=OFF");
  for (const id of ["m1", "m2"]) {
    sqlite.run("INSERT INTO machines(shop_id,id,public_id,name,enabled) VALUES (?,?,?,?,1)", [SHOP, id, `pub-${id}`, id]);
    const bind = (capability: string, config: unknown) => sqlite.run(
      "INSERT INTO device_capabilities(shop_id,device_id,capability,config_json,secret_json,created_at,updated_at) VALUES (?,?,?,?,'{}',?,?)",
      [SHOP, id, capability, JSON.stringify(config), AT, AT]);
    bind("hinata_io", { transport: "embedded", nodeId: `io_${id}`, channel: `chan_${id}`, keys: [] });
    bind("host", { nodeId: `ln_${id}`, defaultProgram: null, programs: [{ name: "mai", path: "D:\\mai.bat" }, { name: "ong", path: "D:\\ong.bat" }] });
    sqlite.run("INSERT INTO shop_nodes(shop_id,id,kind,name,enabled,channel,credential_hash,config_json,created_at,updated_at) VALUES (?,?,'hinata_io',?,1,?,NULL,'{}',?,?)", [SHOP, `io_${id}`, id, `chan_${id}`, AT, AT]);
    sqlite.run("INSERT INTO shop_nodes(shop_id,id,kind,name,enabled,channel,credential_hash,config_json,created_at,updated_at) VALUES (?,?,'launcher',?,1,?,?,'{}',?,?)", [SHOP, `ln_${id}`, id, `lnc_${id}`, `hash-${id}`, AT, AT]);
  }
  const db = createD1DatabaseFromSqlite(sqlite);
  const env = { DB: db, URL_ENCRYPTION_KEY: KEY, MACHINE_RELAY: {} } as any;
  const connect = (token: string) => relayGateway(new Request("https://prism.test/node/ws?role=agent", {
    headers: { Upgrade: "websocket", Authorization: `Bearer ${token}` },
  }), env);
  const config = async (id = "m1") => deriveNodeRuntimeConfig(db, SHOP, (await getNode(db, SHOP, `ln_${id}`))!, KEY) as Promise<any>;
  return { sqlite, db, env, connect, config };
}

describe("the IO of a game the Launcher starts", () => {
  it("connects as the machine's own IO with what the Launcher was given", async () => {
    const f = fixture();
    const { io, programs } = await f.config();
    expect(programs).toHaveLength(2);
    expect(await f.connect(io.token)).toEqual({
      kind: "dispatch", channel: "chan_m1", shopId: SHOP, nodeId: "io_m1", nodeKind: "hinata_io", nodeName: "m1", machineId: "m1",
    });
    // The same one each time, so a push that changes nothing changes nothing.
    expect((await f.config()).io.token).toBe(io.token);
    expect((await f.config("m2")).io.token).not.toBe(io.token);
  });

  it("refuses a token made up, altered, or signed for another machine", async () => {
    const f = fixture();
    const token = (await f.config()).io.token as string;
    const other = (await f.config("m2")).io.token as string;
    const forged = (await launchedIoToken(f.db, "another key", SHOP, "m1"))!;
    for (const bad of [forged, `${token.split(".")[0]}.${other.split(".")[1]}`, token.slice(0, -2), "prism_iol_", "prism_iol_x.y", "prism_iol_W10.AA"])
      expect((await f.connect(bad)).kind).toBe("rejected");
  });

  it.each([
    ["the Launcher is installed again", "UPDATE shop_nodes SET credential_hash='new' WHERE id='ln_m1'"],
    ["the machine is turned off", "UPDATE machines SET enabled=0 WHERE id='m1'"],
    ["the Launcher is removed", "DELETE FROM device_capabilities WHERE device_id='m1' AND capability='host'"],
    ["the IO goes through an external relay", "UPDATE device_capabilities SET config_json='{\"transport\":\"external\"}' WHERE device_id='m1' AND capability='hinata_io'"],
  ])("ends when %s", async (_when, change) => {
    const f = fixture();
    const { token } = (await f.config()).io;
    f.sqlite.run(change);
    expect((await f.connect(token)).kind).toBe("rejected");
  });

  it("is given only where there is an IO that connects here, and never without the platform's key", async () => {
    const f = fixture();
    f.sqlite.run("DELETE FROM device_capabilities WHERE device_id='m1' AND capability='hinata_io'");
    expect(await f.config()).not.toHaveProperty("io");
    expect(await launchedIoToken(f.db, undefined, SHOP, "m2")).toBeNull();
  });
});

describe("the game an IO says it was started for", () => {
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

  it.each([["mai", "mai"], ["removed", null]])("keeps %s's books apart without asking the Launcher", async (said, kept) => {
    const f = fixture();
    const storage = new Map<string, unknown>(), sockets: FakeSocket[] = [];
    // The Launcher cannot be reached.
    f.env.MACHINE_RELAY = { getByName: () => ({ async nodeStatus() { throw new Error("offline"); } }) };
    const relay = new MachineRelay({
      storage: {
        async get(key: string) { return structuredClone(storage.get(key)); }, async put(key: string, value: unknown) { storage.set(key, structuredClone(value)); },
        async delete(key: string) { return storage.delete(key); }, async getAlarm() { return null; }, async setAlarm() {}, async deleteAlarm() {},
      },
      acceptWebSocket(ws: FakeSocket) { sockets.push(ws); }, getWebSockets() { return sockets; },
    } as any, f.env);
    await relay.fetch(new Request("https://prism.test/node/ws", { headers: {
      Upgrade: "websocket", "x-prism-relay-shop": SHOP, "x-prism-relay-node": "io_m1", "x-prism-relay-machine": "m1", "x-prism-relay-kind": "hinata_io", "x-prism-relay-channel": "chan_m1",
    } }));
    const say = (value: unknown) => relay.webSocketMessage(sockets[0] as any, JSON.stringify(value));
    await say({ action: "CLIENT_HELLO", body: { events: [], auth: "bearer", io: { version: "1.2.5", game: said } } });
    await say({ jsonrpc: "2.0", method: "event.cabinetSnapshot", params: {
      revision: 1, read_at_ms: 1, players: [{ credit: 2, remain: 0 }], credit_config: { cost: [1] },
      bookkeeping: { total_coin: 9, coin_credit: 9, service_credit: 0, emoney_credit: 0, total_credit: 9 },
    } });
    const row = f.sqlite.query<{ value_json: string }, []>("SELECT value_json FROM device_state WHERE key='cabinet'").get()!;
    expect(JSON.parse(row.value_json).game).toBe(kept);
  });
});
