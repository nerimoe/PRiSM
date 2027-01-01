import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { Database } from "bun:sqlite";
import { Hono } from "hono";
import type { Delivery, Recipe } from "@prism/gateway";
import { deviceEventSchema } from "@prism/storage-sql";
import type { AppBindings, Env } from "../src/bindings.js";
import { decryptSecret, encryptSecret } from "../src/crypto.js";
import { ShopHub } from "../src/durable-objects/shop-hub.js";
import { takeDelivery } from "../src/gateway/gateway-inbox.js";
import { checkLines, readLineHost, setLineHost } from "../src/gateway/line-host.js";
import { parseLineHeard } from "../src/gateway/line-wire.js";
import { readLine } from "../src/gateway/lines.js";
import { lineId, lineTag } from "../src/gateway/platform-gateway.js";
import { mijiaClimate, mijiaSwitches, newMijiaSignIn, readPastedAddress } from "../src/hardware/mijia.js";
import { createD1DatabaseFromSqlite } from "../src/local-server.js";
import { readDeviceState, readLiveState } from "../src/resources/capabilities/device-state.js";
import { getMijiaAccount, mijiaCommand, mijiaState, withoutMijiaTokens, type MijiaBinding, type StoredMijiaAccount } from "../src/resources/capabilities/mijia-accounts.js";
import { createRuntimeBus } from "../src/resources/capabilities/runtime.js";
import { loadResource } from "../src/resources/resource.js";
import { merchantMijiaRouter } from "../src/routes/platform/merchant-mijia.js";
import { merchantResourceRouter } from "../src/routes/platform/merchant-resources.js";

const KEY = "mijia-test-key";
const SHOP = "shop-1";
const OUTLET = "urn:miot-spec-v2:device:outlet:0000A002:test-plug:1";
const COOLER = "urn:miot-spec-v2:device:air-conditioner:0000A004:test-ac:1";
const property = (iid: number, kind: string, format: string, more: Record<string, unknown> = {}, access = ["read", "write", "notify"]) =>
  ({ iid, type: `urn:miot-spec-v2:property:${kind}:0:x:1`, format, access, ...more });
const specs: Record<string, any> = {
  [OUTLET]: { type: OUTLET, services: [
    { iid: 2, type: "urn:miot-spec-v2:service:switch:0:x:1", properties: [property(1, "on", "bool")] },
    { iid: 4, type: "urn:miot-spec-v2:service:power-consumption:0:x:1", properties: [property(2, "electric-power", "uint32", {}, ["read", "notify"])] },
  ] },
  [COOLER]: { type: COOLER, services: [
    { iid: 2, type: "urn:miot-spec-v2:service:air-conditioner:0:x:1", properties: [
      property(1, "on", "bool"),
      property(2, "mode", "uint8", { "value-list": [{ value: 2, description: "Cool" }, { value: 4, description: "Fan" }, { value: 9, description: "Laundry" }] }),
      property(4, "target-temperature", "float", { "value-range": [16, 31, 0.5] }),
    ] },
    { iid: 3, type: "urn:miot-spec-v2:service:fan-control:0:x:1", properties: [property(2, "fan-level", "uint8", { "value-list": [{ value: 0, description: "Auto" }, { value: 1, description: "Low" }] })] },
    { iid: 4, type: "urn:miot-spec-v2:service:environment:0:x:1", properties: [property(7, "temperature", "float", {}, ["read", "notify"])] },
  ] },
};
const cooler: MijiaBinding = { capability: "climate", entityId: "ac", climate: mijiaClimate(specs[COOLER])! };

/** Xiaomi's cloud: a token chain and a table of properties. */
function xiaomi() {
  const cloud = {
    access: "access-1", refresh: "refresh-1", refuseRenewal: false, down: false, renewals: 0,
    values: { "plug/2/1": false, "ac/2/1": true, "ac/2/2": 2, "ac/2/4": 26, "ac/3/2": 0, "ac/4/7": 28.5 } as Record<string, unknown>,
    offline: new Set<string>(), sets: [] as unknown[], reads: 0,
    codes: [] as string[],
  };
  const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
  const handle = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (cloud.down) throw new TypeError("network");
    if (url.hostname === "miot-spec.org") return json(specs[url.searchParams.get("type")!] ?? {}, specs[url.searchParams.get("type")!] ? 200 : 404);
    if (url.hostname === "open.account.xiaomi.com") return json({ code: 0, data: { miliaoNick: "店长" } });
    if (url.hostname !== "ha.api.io.mi.com") throw new Error(`unexpected request to ${url.hostname}`);
    if (url.pathname.endsWith("/get_token")) {
      const data = url.searchParams.get("data")!;
      // Longer than a number holds: it must arrive digit for digit.
      expect(data).toContain('"client_id":2882303761520251711,');
      const { code, refresh_token } = JSON.parse(data);
      if (code !== undefined ? code !== "good-code" : cloud.refuseRenewal || refresh_token !== cloud.refresh) return json({ code: -6, message: '{"error":96013}' });
      if (refresh_token) cloud.renewals += 1;
      const n = Number(cloud.access.split("-")[1]) + 1;
      cloud.access = `access-${n}`;
      cloud.refresh = `refresh-${n}`;
      return json({ code: 0, result: { access_token: cloud.access, refresh_token: cloud.refresh, expires_in: 259200, openId: "open-1" } });
    }
    if (new Headers(init?.headers).get("Authorization") !== `Bearer${cloud.access}`) return json({}, 401);
    const body = JSON.parse(String(init?.body));
    if (url.pathname.endsWith("/device_list_page")) return json({ code: 0, result: { list: [
      { did: "plug", name: "舞萌插座", spec_type: OUTLET, isOnline: true }, { did: "ac", name: "空调", spec_type: COOLER, isOnline: false },
      { did: "router", name: "路由器", spec_type: "urn:miot-spec-v2:device:router:0:x:1", isOnline: true },
    ].filter((one) => !body.dids.length || body.dids.includes(one.did)) } });
    if (url.pathname.endsWith("/prop/get")) {
      cloud.reads += 1;
      return json({ code: 0, result: body.params.map((at: any) => cloud.offline.has(at.did) ? { ...at, code: -704042011 } : { ...at, code: 0, value: cloud.values[`${at.did}/${at.siid}/${at.piid}`] }) });
    }
    cloud.sets.push(body.params);
    return json({ code: 0, result: body.params.map((at: any) => ({ ...at, code: cloud.offline.has(at.did) ? -704042011 : 0 })) });
  };
  return { cloud, handle };
}

const account = async (over: Partial<StoredMijiaAccount> = {}): Promise<StoredMijiaAccount> => ({
  id: "mi_1", name: "店长", uuid: "a".repeat(32), redirect: "http://homeassistant.local:8123/api/webhook/1",
  accessToken: await encryptSecret("access-1", KEY), refreshToken: await encryptSecret("refresh-1", KEY),
  expiresAt: new Date(Date.now() + 70 * 3600_000).toISOString(), signInNeeded: false, updatedAt: "2026-12-29T00:00:00.000Z", ...over,
});

let restore: () => void;
let cloud: ReturnType<typeof xiaomi>["cloud"];
beforeEach(() => {
  const fake = xiaomi();
  cloud = fake.cloud;
  const spy = spyOn(globalThis, "fetch").mockImplementation(fake.handle as never);
  restore = () => spy.mockRestore();
});
afterEach(() => restore());

async function fixture(options: { account?: Partial<StoredMijiaAccount>; bound?: boolean; host?: "clients" | "gateway"; ha?: boolean } = {}) {
  const sqlite = new Database(":memory:");
  sqlite.exec(`
    CREATE TABLE shops(id TEXT PRIMARY KEY, public_id TEXT NOT NULL, name TEXT NOT NULL, latitude REAL NOT NULL DEFAULT 0, longitude REAL NOT NULL DEFAULT 0,
      radius_meters INTEGER NOT NULL DEFAULT 80, hero_data TEXT, hero_hash TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE app_settings(shop_id TEXT,key TEXT,value_json TEXT,updated_at TEXT,PRIMARY KEY(shop_id,key));
    CREATE TABLE platform_settings(key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE machines(shop_id TEXT NOT NULL,id TEXT NOT NULL,public_id TEXT NOT NULL,name TEXT NOT NULL, hinata_url_encrypted TEXT NOT NULL DEFAULT '',
      enabled INTEGER NOT NULL DEFAULT 1,kind TEXT NOT NULL DEFAULT 'machine',aliases_json TEXT NOT NULL DEFAULT '[]',created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,resource_group_id TEXT,pricing_config_override_id TEXT,capacity INTEGER NOT NULL DEFAULT 0,occupancy_minutes INTEGER NOT NULL DEFAULT 15,PRIMARY KEY(shop_id,id));
    CREATE TABLE players(shop_id TEXT NOT NULL,id TEXT NOT NULL,status TEXT DEFAULT 'active',PRIMARY KEY(shop_id,id));
    CREATE TABLE shop_members(shop_id TEXT,user_id TEXT,role TEXT,permissions_json TEXT NOT NULL DEFAULT '[]');
    CREATE TABLE staff_users(shop_id TEXT, id TEXT, username TEXT, display_name TEXT, password_hash TEXT, password_salt TEXT, role TEXT, status TEXT, created_at TEXT, updated_at TEXT, PRIMARY KEY(shop_id, id));
    CREATE TABLE shop_staff_accounts(shop_id TEXT,staff_id TEXT,user_id TEXT, PRIMARY KEY(shop_id, user_id));
    CREATE TABLE sessions(shop_id TEXT, id TEXT, player_id TEXT, status TEXT);
    CREATE TABLE shop_bots(shop_id TEXT, id TEXT, public_id TEXT, name TEXT, adapter TEXT, enabled INTEGER, token_id TEXT, config_json TEXT, secret_json TEXT, created_at TEXT, updated_at TEXT);
    CREATE TABLE table_seats(shop_id TEXT, player_id TEXT, machine_id TEXT, session_id TEXT, entry_session_id TEXT, joined_at TEXT);
  `);
  for (const statement of deviceEventSchema) sqlite.run(statement);
  sqlite.run("INSERT INTO shops(id,public_id,name) VALUES (?,'code','Test')", [SHOP]);
  const save = (value: StoredMijiaAccount) => sqlite.run(
    "INSERT OR REPLACE INTO app_settings VALUES (?,?,?,'2026-12-29')", [SHOP, `devices.mijia_account:${value.id}`, JSON.stringify(value)]);
  const bind = (id: string, capability: string, config: unknown) => {
    sqlite.run("INSERT INTO machines(shop_id,id,public_id,name) VALUES (?,?,?,?)", [SHOP, id, `pub-${id}`, id]);
    sqlite.run("INSERT INTO device_capabilities(shop_id,device_id,capability,config_json,secret_json,created_at,updated_at) VALUES (?,?,?,?,'{}','2026-01-01','2026-01-01')",
      [SHOP, id, capability, JSON.stringify(config)]);
  };
  if (options.bound !== false) {
    save(await account(options.account));
    bind("m1", "power", { connectionId: "mi_1", entityId: "plug/2/1" });
    bind("m2", "climate", { connectionId: "mi_1", entityId: "ac", mijia: cooler.climate });
  }
  if (options.ha) {
    sqlite.run("INSERT INTO app_settings VALUES (?,'devices.ha_connection:ha_1',?,'2026-12-29')", [SHOP, JSON.stringify({
      id: "ha_1", url: "https://ha.example", internalUrl: "http://ha.local:8123", token: await encryptSecret("control", KEY), readToken: await encryptSecret("reader", KEY), readAccess: "ready", updatedAt: "",
    })]);
    bind("m3", "power", { connectionId: "ha_1", entityId: "switch.x" });
  }
  sqlite.run("INSERT INTO platform_settings VALUES ('lines.host', ?, '')", [JSON.stringify({ host: options.host ?? "gateway", drained: options.host === "clients" })]);
  const db = createD1DatabaseFromSqlite(sqlite);
  const opened: Array<{ id: string; recipe: Recipe; restart?: boolean }> = [];
  const closed: string[] = [];
  let lines: any[] = [];
  let calls = 0, broken = false;
  const called = () => { calls += 1; if (broken) throw new Error("no answer"); };
  const gateway = {
    async open(id: string, recipe: Recipe, how: { restart?: boolean } = {}) { called(); opened.push({ id, recipe, ...how }); return {}; },
    async close(id: string) { called(); closed.push(id); return true; },
    async send() { called(); return true; },
    async list(owner?: string) { called(); return lines.filter((line) => !owner || !line.owner || line.owner === owner); },
  };
  const env = {
    DB: db, URL_ENCRYPTION_KEY: KEY, SESSION_SECRET: "s", APP_ORIGIN: "https://prism.test",
    PLATFORM_GATEWAY: { getByName: () => gateway }, PLATFORM_GATEWAY_OWNER: "beta",
  } as unknown as Env;
  const state = new Map<string, unknown>();
  const sockets: any[] = [];
  let alarm: number | null = null;
  const pending: Promise<unknown>[] = [];
  const hub = new ShopHub({
    id: "hub",
    waitUntil(promise: Promise<unknown>) { pending.push(promise); },
    storage: {
      async get(key: string) { return structuredClone(state.get(key)); },
      async put(key: string, value: unknown) { state.set(key, structuredClone(value)); },
      async delete(key: string) { return state.delete(key); },
      async getAlarm() { return alarm; }, async setAlarm(at: number) { alarm = at; }, async deleteAlarm() { alarm = null; },
    },
    acceptWebSocket() {}, getWebSockets: (tag?: string) => (tag ? sockets.filter((ws) => ws.tags.includes(tag)) : sockets),
  } as any, env as any);
  (env as any).SHOP_HUB = { getByName: () => hub };
  const board = { tags: ["board"], sent: [] as any[], send(text: string) { this.sent.push(JSON.parse(text)); }, deserializeAttachment: () => ({ kind: "board" }) };
  sockets.push(board);
  const device = async (id: string) => (await loadResource(db, SHOP, id))!;
  let clock = Date.now();
  const deliver = (events: Array<Record<string, unknown>>, dropped = 0) => takeDelivery(env, {
    id: lineId("beta", SHOP, "mi_1"), tag: lineTag(SHOP, "mi_1"), dropped, events: events.map((event) => ({ at: (clock += 1000), ...event })),
  } as Delivery);
  const utf8 = new TextEncoder();
  const push = (topic: string, payload: unknown) => {
    const name = utf8.encode(topic), text = utf8.encode(JSON.stringify(payload)), length = 2 + name.length + 1 + text.length;
    return { type: "frame", frame: new Uint8Array([0x30, ...(length > 127 ? [(length & 127) | 128, length >> 7] : [length]), name.length >> 8, name.length & 255, ...name, 0, ...text]) };
  };
  const set = (did: string, siid: number, piid: number, value: unknown) => push(`device/${did}/up/properties_changed/${siid}/${piid}`, { params: { did, siid, piid, value } });
  const presence = (did: string, event: string) => push(`device/${did}/state/x`, { device_id: did, event });
  const changes = () => sqlite.query<{ name: string; payload_json: string; }, []>("SELECT name, payload_json FROM shop_events WHERE kind='change' ORDER BY occurred_at, id").all()
    .map((row) => ({ name: row.name, switched: JSON.parse(row.payload_json).switched }));
  const app = new Hono<AppBindings>();
  app.use("*", async (c, next) => {
    c.set("user", { id: "admin-1", role: "admin", username: "admin", displayName: "Admin", bannedAt: null });
    await next();
  });
  app.route("/", merchantMijiaRouter);
  app.route("/", merchantResourceRouter);
  const send = (method: string, path: string, body?: unknown) => app.fetch(new Request(`https://prism.test${path}${path.includes("?") ? "&" : "?"}shopId=${SHOP}`, {
    method, headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }), env);
  return {
    sqlite, db, env, hub, state, sockets, opened, closed, board, save, bind, deliver, set, presence, changes, send, device,
    setLines: (next: any[]) => { lines = next; }, calls: () => calls, breakGateway: (value: boolean) => { broken = value; }, alarm: () => alarm,
    live: async (id: string) => readLiveState(db, SHOP, await device(id)),
    stored: async () => (await getMijiaAccount(db, SHOP, "mi_1"))!,
  };
}

describe("what a Mijia device has", () => {
  it("finds switches and an air conditioner's properties in the specification", () => {
    expect(mijiaSwitches(specs[OUTLET])).toEqual([{ siid: 2, piid: 1 }]);
    expect(mijiaClimate(specs[OUTLET])).toBeNull();
    expect(mijiaSwitches(specs[COOLER])).toEqual([]);
    expect(cooler.climate).toEqual({
      on: { siid: 2, piid: 1 }, mode: { siid: 2, piid: 2, values: [[2, "cool"], [4, "fan_only"]] },
      target: { siid: 2, piid: 4, min: 16, max: 31, step: 0.5 }, fan: { siid: 3, piid: 2, values: [[0, "auto"], [1, "low"]] }, room: { siid: 4, piid: 7 },
    });
  });

  it("says what a device shows and which properties an action sets", () => {
    const values = { "ac/2/1": true, "ac/2/2": 4, "ac/2/4": 26, "ac/3/2": 1, "ac/4/7": 28.5 };
    expect(mijiaState(cooler, values, false)).toEqual({ state: "fan_only", attributes: {
      hvac_modes: ["off", "cool", "fan_only"], temperature: 26, min_temp: 16, max_temp: 31, target_temp_step: 0.5, current_temperature: 28.5, fan_modes: ["auto", "low"], fan_mode: "low",
    } });
    expect(mijiaState(cooler, { ...values, "ac/2/1": false }, false).state).toBe("off");
    expect(mijiaState(cooler, values, true).state).toBe("unavailable");
    expect(mijiaState({ capability: "power", entityId: "plug/2/1" }, {}, false).state).toBe("unknown");
    // Choosing a mode also switches it on, as a remote control does.
    expect(mijiaCommand(cooler, "set_hvac_mode", { hvac_mode: "cool" })).toEqual([{ did: "ac", siid: 2, piid: 1, value: true }, { did: "ac", siid: 2, piid: 2, value: 2 }]);
    expect(mijiaCommand(cooler, "set_hvac_mode", { hvac_mode: "heat" })).toBeNull();
    expect(mijiaCommand(cooler, "set_temperature", { temperature: 40 })).toBeNull();
  });

  it("tells the ways a pasted address can be wrong apart", async () => {
    const { signIn, url } = await newMijiaSignIn();
    expect(readPastedAddress(url, signIn)).toEqual({ ok: false, reason: "unconfirmed" });
    expect(readPastedAddress("hello", signIn)).toEqual({ ok: false, reason: "unreadable" });
    expect(readPastedAddress(`${signIn.redirect}?state=${signIn.state}`, signIn)).toEqual({ ok: false, reason: "unreadable" });
    expect(readPastedAddress(`${signIn.redirect}?code=c&state=other`, signIn)).toEqual({ ok: false, reason: "other_sign_in" });
    // A browser may have turned it into https.
    expect(readPastedAddress(` ${signIn.redirect.replace("http:", "https:")}?code=c&state=${signIn.state}\n`, signIn)).toEqual({ ok: true, code: "c" });
  });
});

describe("a Mijia account in the shop hub", () => {
  it("is subscribed to only what is shown, and live once connected and read", async () => {
    const f = await fixture();
    await f.hub.refresh(SHOP);
    expect(f.opened).toHaveLength(1);
    expect(f.opened[0]).toMatchObject({ id: "beta/shop-1/mi_1", restart: true, recipe: { owner: "beta" } });
    const subscribe = new TextDecoder().decode((f.opened[0]!.recipe.opening[1] as { send: Uint8Array }).send);
    for (const topic of ["device/plug/up/properties_changed/2/1", "device/ac/up/properties_changed/3/2", "device/plug/state/#"]) expect(subscribe).toContain(topic);
    expect(subscribe).not.toContain("properties_changed/4/2");
    expect(await f.live("m1")).toMatchObject({ watching: false });

    await f.deliver([{ type: "open" }]);
    expect(await f.live("m1")).toEqual({ watching: true, power: "off", climate: null });
    expect((await f.live("m2")).climate).toMatchObject({ mode: "cool", temperature: 26, currentTemperature: 28.5, fanMode: "auto" });
    // The first state is not news.
    expect(f.changes().filter((change) => change.switched)).toEqual([]);
  });

  it("stores and announces a push without asking Xiaomi", async () => {
    const f = await fixture();
    await f.hub.refresh(SHOP);
    await f.deliver([{ type: "open" }]);
    const reads = cloud.reads;
    f.board.sent.length = 0;
    await f.deliver([f.set("plug", 2, 1, true)]);
    expect((await f.live("m1")).power).toBe("on");
    expect(f.changes().at(-1)).toMatchObject({ switched: { from: "off", to: "on" } });
    expect(f.board.sent).toContainEqual({ type: "state", power: "on", deviceId: "m1" });
    // One property of an air conditioner changes; the rest of what it shows stays.
    await f.deliver([f.set("ac", 2, 4, 20)]);
    expect((await f.live("m2")).climate).toMatchObject({ mode: "cool", temperature: 20, currentTemperature: 28.5 });
    expect(cloud.reads).toBe(reads);
  });

  it("stops being live when the connection ends, and reads again when it is back", async () => {
    const f = await fixture();
    await f.hub.refresh(SHOP);
    await f.deliver([{ type: "open" }]);
    await f.deliver([{ type: "closed", reason: "gone" }]);
    expect((await f.live("m1")).watching).toBe(false);
    cloud.values["plug/2/1"] = true;
    await f.deliver([{ type: "open" }]);
    expect(await f.live("m1")).toMatchObject({ watching: true, power: "on" });
  });

  it("shows an offline device as unknown and reads it when it returns", async () => {
    const f = await fixture();
    await f.hub.refresh(SHOP);
    await f.deliver([{ type: "open" }]);
    await f.deliver([f.presence("plug", "offline")]);
    expect(await f.live("m1")).toMatchObject({ watching: true, power: null });
    cloud.values["plug/2/1"] = true;
    await f.deliver([f.presence("plug", "online")]);
    expect((await f.live("m1")).power).toBe("on");
  });

  it("is not believed when it cannot be read, and tries again by itself", async () => {
    const f = await fixture();
    await f.hub.refresh(SHOP);
    cloud.down = true;
    await f.deliver([{ type: "open" }]);
    expect((await f.live("m1")).watching).toBe(false);
    expect(f.alarm()).toBeGreaterThan(Date.now());
    cloud.down = false;
    const now = spyOn(Date, "now").mockReturnValue(Date.now() + 61_000);
    try { await f.hub.alarm(); } finally { now.mockRestore(); }
    expect(await f.live("m1")).toMatchObject({ watching: true, power: "off" });
  });

  it("connects with a new token when the broker refuses the old, and gives up when Xiaomi renews no more", async () => {
    const f = await fixture();
    await f.hub.refresh(SHOP);
    const refused = { type: "refused", step: 1, reason: "", frame: new Uint8Array([0x20, 3, 0, 0x87, 0]) };
    await f.deliver([refused]);
    expect(f.opened.at(-1)).toMatchObject({ restart: true });
    expect(new TextDecoder().decode((f.opened.at(-1)!.recipe.opening[0] as { send: Uint8Array }).send)).toContain("access-2");
    cloud.refuseRenewal = true;
    await f.deliver([refused]);
    expect(f.closed).toEqual(["beta/shop-1/mi_1"]);
    expect((await f.stored()).signInNeeded).toBe(true);
  });

  it("closes the connection with its last device, and leaves it alone when nothing about it changed", async () => {
    const f = await fixture();
    await f.hub.refresh(SHOP);
    await f.deliver([{ type: "open" }]);
    await f.hub.refresh(SHOP);
    expect(f.opened.map((one) => one.restart)).toEqual([true, false]);
    expect((await f.live("m1")).watching).toBe(true);
    f.sqlite.run("DELETE FROM device_capabilities");
    await f.hub.refresh(SHOP);
    expect(f.closed).toEqual(["beta/shop-1/mi_1"]);
    expect(f.sqlite.query("SELECT * FROM ha_event_connections").all()).toEqual([]);
  });

  it("renews before the token ends and opens again what the gateway lost, once an hour", async () => {
    const f = await fixture({ account: { expiresAt: new Date(Date.now() + 3600_000).toISOString() } });
    const line = { id: lineId("beta", SHOP, "mi_1"), tag: lineTag(SHOP, "mi_1"), state: "open" };
    // Nothing told the hub about the account yet: the gateway was deployed after it was signed in to.
    await checkLines(f.env);
    expect(cloud.renewals).toBe(1);
    expect(f.opened.at(-1)).toMatchObject({ restart: true });
    await f.deliver([{ type: "open" }]);
    f.setLines([line, { ...line, id: "beta/gone/mi_9", tag: lineTag("gone", "mi_9") }]);
    const opened = f.opened.length;
    await checkLines(f.env);
    expect(f.opened).toHaveLength(opened);
    expect(f.closed).toEqual(["beta/gone/mi_9"]);
    f.setLines([]);
    await checkLines(f.env);
    expect((await f.live("m1")).watching).toBe(false);
    expect(f.opened.at(-1)).toMatchObject({ id: line.id, restart: true });
    expect(cloud.renewals).toBe(1);
  });
});

describe("a Mijia device without the gateway", () => {
  it("is asked and switched through Xiaomi, with a renewed token when the old is no good", async () => {
    const f = await fixture({ account: { accessToken: await encryptSecret("spent", KEY) } });
    const runtime = { db: f.db, env: f.env, shopId: SHOP };
    expect(await readDeviceState(runtime, await f.device("m1"))).toEqual({ watching: false, power: "off", climate: null });
    expect(cloud.renewals).toBe(1);
    const bus = createRuntimeBus({ ...runtime, hub: f.hub });
    const act = async (id: string, action: string, payload = {}) => (await bus.perform({ device: await f.device(id), action: action as never, actor: { type: "system" }, payload })).operation;
    expect((await act("m1", "power.on")).status).toBe("succeeded");
    expect(cloud.sets).toEqual([[{ did: "plug", siid: 2, piid: 1, value: true }]]);
    cloud.offline.add("ac");
    expect((await act("m2", "climate.set_temperature", { temperature: 20 })).status).toBe("failed");
  });
});

describe("the shop's Mijia accounts", () => {
  it("signs in with a pasted address, and signing in again keeps the account", async () => {
    const f = await fixture({ bound: false });
    const start = async () => (await (await f.send("POST", "/mijia-accounts/sign-in", {})).json()) as { url: string; ticket: string };
    const finish = async (link: { url: string; ticket: string }, address?: string) => {
      const query = new URL(link.url).searchParams;
      return f.send("POST", "/mijia-accounts", { ticket: link.ticket, address: address ?? `${query.get("redirect_uri")}?code=good-code&state=${query.get("state")}` });
    };
    const link = await start();
    expect((await finish(link, link.url)).status).toBe(400);
    expect((await finish({ ...link, ticket: "forged:ticket" })).status).toBe(409);
    const first = await finish(link);
    expect(first.status).toBe(200);
    const text = await first.text();
    expect(text).not.toContain("access-");
    const { account: made } = JSON.parse(text);
    expect(made).toMatchObject({ name: "店长", signInNeeded: false, devices: 0 });
    expect(((await (await finish(await start())).json()) as any).account.id).toBe(made.id);
    expect(((await (await f.send("GET", "/mijia-accounts")).json()) as any).accounts).toHaveLength(1);
    const stored = (await getMijiaAccount(f.db, SHOP, made.id))!;
    expect(await decryptSecret(stored.accessToken, KEY)).toBe(cloud.access);
    const logged = JSON.stringify(f.sqlite.query("SELECT payload_json FROM shop_events").all());
    expect(logged).not.toContain(stored.refreshToken);

    const devices = await (await f.send("GET", `/mijia-accounts/${made.id}/devices`)).json();
    expect(devices).toEqual({ unread: 0, power: [{ entityId: "plug/2/1", name: "舞萌插座", online: true }], climate: [{ entityId: "ac", name: "空调", online: false }] });

    const created = await f.send("POST", "/machines", { shopId: SHOP, name: "包间", homeAssistant: { connectionId: made.id, entityId: "plug/2/1" }, climate: { connectionId: made.id, entityId: "ac" } });
    expect(created.status).toBe(201);
    const configs = f.sqlite.query<{ config_json: string }, []>("SELECT config_json FROM device_capabilities ORDER BY capability").all().map((row) => JSON.parse(row.config_json));
    expect(configs).toEqual([{ connectionId: made.id, entityId: "ac", mijia: cooler.climate }, { connectionId: made.id, entityId: "plug/2/1" }]);
    expect((await f.send("DELETE", `/mijia-accounts/${made.id}`)).status).toBe(409);
    f.sqlite.run("DELETE FROM device_capabilities");
    expect((await f.send("DELETE", `/mijia-accounts/${made.id}`)).status).toBe(200);
    expect(await getMijiaAccount(f.db, SHOP, made.id)).toBeNull();
  });

  it("refuses an entity of the other kind", async () => {
    const f = await fixture();
    expect((await f.send("POST", "/machines", { shopId: SHOP, name: "x", homeAssistant: { connectionId: "mi_1", entityId: "switch.a" } })).status).not.toBe(201);
    expect((await f.send("POST", "/machines", { shopId: SHOP, name: "x", homeAssistant: { connectionId: "ha_1", entityId: "plug/2/1" } })).status).not.toBe(201);
  });

  it("leaves a backup without its tokens, to be signed in to again", async () => {
    const saved = withoutMijiaTokens({ ...(await account()) });
    expect(saved).toMatchObject({ id: "mi_1", accessToken: "", refreshToken: "", signInNeeded: true });
  });
});

/** The same shop with the clients keeping its lines: a relay that takes whatever it is handed. */
async function clients(options: Parameters<typeof fixture>[0] = {}) {
  const f = await fixture({ host: "clients", ...options });
  const handed: Array<{ channel: string; kind: "lines" | "watch"; body: any }> = [];
  (f.env as any).MACHINE_RELAY = { getByName: (channel: string) => ({
    async keepLines(body: unknown) { handed.push({ channel, kind: "lines", body }); return { ok: true }; },
    async watchHa(body: unknown) { handed.push({ channel, kind: "watch", body }); return { ok: true }; },
  }) };
  const online = (id: string, how: Record<string, unknown> = { lines: true }) => f.hub.relayOnline(SHOP, id, `chan-${id}`, { session: `s-${id}`, ...how } as any);
  const held = (channel: string) => handed.filter((one) => one.channel === `chan-${channel}`).at(-1)?.body;
  let clock = Date.now();
  /** As the relay does with `line.heard`. */
  const hear = async (id: string, line: string, events: Array<Record<string, unknown>>, term = held(id)?.term) => {
    const heard = readLine(line, { id: line, dropped: 0, events: events.map((event) => ({ at: (clock += 1000), ...event })) } as Delivery);
    if (heard) await f.hub.lineHeard(SHOP, line, heard, { machineId: id, term });
  };
  const entities = (event: Record<string, unknown>) => ({ type: "frame", frame: JSON.stringify({ id: 1, type: "event", event }) });
  /** A Koishi bot that says `hello` on a connection of its own. */
  const bot = async (id: string, hello: Record<string, unknown>) => {
    const ws = {
      tags: ["bot"], sent: [] as any[], attachment: { kind: "bot", token: "t", shopCode: "code", reminderLeadMs: null, id } as unknown,
      send(text: string) { this.sent.push(JSON.parse(text)); }, serializeAttachment(value: unknown) { this.attachment = value; }, deserializeAttachment() { return this.attachment; },
    };
    f.sockets.push(ws);
    const says = (frame: unknown) => f.hub.webSocketMessage(ws as any, JSON.stringify(frame));
    await says({ type: "hello", ...hello });
    const task = () => ws.sent.filter((frame) => /^(line|ha)\./.test(frame.type)).at(-1);
    const heard = (line: string, events: unknown[]) => {
      const now = (clock += 1000);
      return says({ type: "line", method: "line.heard", params: { term: task().assignment.term, line, now, dropped: 0, events: events.map((event: any) => ({ at: now, ...event })) } });
    };
    return { ws, says, task, heard };
  };
  return { ...f, handed, online, held, hear, entities, bot };
}

describe("lines kept by the clients in a shop", () => {
  it("gives a Mijia account to one client only, and never touches the gateway", async () => {
    const f = await clients();
    await f.hub.refresh(SHOP);
    await f.online("m1");
    await f.online("node:launcher", { lines: true, kind: "launcher", deviceId: "m2" });
    expect(f.handed.map((one) => [one.channel, one.kind])).toEqual([["chan-m1", "lines"]]);
    const [line] = f.held("m1").lines;
    expect(line).toMatchObject({ id: "mi_1", recipe: { transport: { kind: "tcp", host: "cn-ha.mqtt.io.mi.com", framing: "mqtt" } } });
    expect(atob(line.recipe.opening[0].send.b64.replaceAll("-", "+").replaceAll("_", "/"))).toContain("access-1");
    expect(line.recipe.owner).toBeUndefined();

    await f.hear("m1", "mi_1", [{ type: "open" }]);
    expect(await f.live("m1")).toMatchObject({ watching: true, power: "off" });
    await f.hear("m1", "mi_1", [f.set("plug", 2, 1, true)]);
    expect((await f.live("m1")).power).toBe("on");
    expect(f.changes().at(-1)).toMatchObject({ switched: { from: "off", to: "on" } });
    // Somebody else's word, or word of an assignment that is over, is not taken.
    await f.hear("node:launcher", "mi_1", [f.set("plug", 2, 1, false)], 1);
    await f.hear("m1", "mi_1", [f.set("plug", 2, 1, false)], 99);
    expect((await f.live("m1")).power).toBe("on");
    expect(f.opened).toEqual([]);
    expect(f.closed).toEqual([]);
    expect(f.calls()).toBe(0);
  });

  it("moves the account to another client when the first leaves", async () => {
    const f = await clients();
    await f.hub.refresh(SHOP);
    await f.online("m1");
    await f.hear("m1", "mi_1", [{ type: "open" }]);
    await f.online("node:launcher", { lines: true, kind: "launcher", deviceId: "m2" });
    await f.hub.relayOffline(SHOP, "m1", { session: "s-m1" });
    expect((await f.live("m1")).watching).toBe(false);
    expect(f.held("node:launcher").lines.map((one: any) => one.id)).toEqual(["mi_1"]);
    await f.hear("node:launcher", "mi_1", [{ type: "open" }]);
    expect((await f.live("m1")).watching).toBe(true);
  });

  it("lets a bot keep every line, taking the account from the machine that had it", async () => {
    const f = await clients({ ha: true });
    await f.hub.refresh(SHOP);
    await f.online("m1");
    await f.hear("m1", "mi_1", [{ type: "open" }]);
    const bot = await f.bot("b1", { lines: true, name: "前台" });
    // The machine is told to let go before the bot is told to take it up.
    expect(f.held("m1").lines.map((one: any) => one.id)).toEqual(["ha_1"]);
    expect(bot.task()).toMatchObject({ type: "line.keep", assignment: { lines: [{ id: "ha_1" }, { id: "mi_1" }] } });
    await bot.heard("mi_1", [{ type: "open" }]);
    await bot.heard("ha_1", [{ type: "open" }, f.entities({ a: { "switch.x": { s: "on", a: {}, lc: 1_800_000_000 } } })]);
    expect(await f.live("m1")).toMatchObject({ watching: true, power: "off" });
    expect(await f.live("m3")).toMatchObject({ watching: true, power: "on" });
    // The machine going dark is heard by the bot, which did not go with it.
    await f.hub.relayOffline(SHOP, "m1", { session: "s-m1" });
    expect((await f.live("m1")).watching).toBe(true);
  });

  it("gives the account back to a machine when the bot cannot reach it, and does not try that bot again", async () => {
    const f = await clients();
    await f.hub.refresh(SHOP);
    await f.online("m1");
    const bot = await f.bot("b1", { lines: true });
    expect(bot.task().type).toBe("line.keep");
    await bot.says({ type: "ha", method: "ha.status", params: { term: bot.task().assignment.term, connection: "mi_1", connected: false, error: "no answer in time" } });
    expect(bot.task()).toEqual({ type: "line.drop" });
    expect(f.held("m1").lines.map((one: any) => one.id)).toEqual(["mi_1"]);
    await f.online("m2");
    expect(bot.task()).toEqual({ type: "line.drop" });
  });

  it("has a bot that speaks the node protocol keep the lines, one beat renewing them all", async () => {
    const f = await clients({ ha: true });
    await f.hub.refresh(SHOP);
    const ws = {
      tags: ["bot"], sent: [] as any[], attachment: { kind: "bot", token: "t", shopCode: "code", reminderLeadMs: null, id: "b1", rpc: true } as unknown,
      send(text: string) { this.sent.push(JSON.parse(text)); }, serializeAttachment(value: unknown) { this.attachment = value; }, deserializeAttachment() { return this.attachment; },
    };
    f.sockets.push(ws);
    const says = (method: string, params: unknown) => f.hub.webSocketMessage(ws as any, JSON.stringify({ jsonrpc: "2.0", method, params }));
    const tasks = () => ws.sent.filter((one) => one.method.startsWith("line."));
    await says("node.hello", { version: "0.10.0", features: ["line.keep"] });
    expect(tasks().at(-1)).toMatchObject({ jsonrpc: "2.0", method: "line.keep", params: { lines: [{ id: "ha_1" }, { id: "mi_1" }] } });
    const { term } = tasks().at(-1).params;
    const open = (line: string) => says("line.heard", { term, line, now: Date.now(), dropped: 0, events: [{ type: "open", at: Date.now() }] });
    await open("mi_1");
    expect((await f.live("m1")).watching).toBe(true);
    const lease = async () => (await f.hub.watching())[0]!.leaseUntil;
    const before = await lease();
    await new Promise((resolve) => setTimeout(resolve, 5));
    await says("node.heartbeat", { ha: [{ term, connection: "ha_1", connected: true, error: null }, { term, connection: "mi_1", connected: true, error: null }] });
    expect(await lease()).toBeGreaterThan(before);
  });

  it("hands lines to a node that first connected as one that only watches", async () => {
    const f = await clients({ ha: true });
    await f.hub.refresh(SHOP);
    // An IoT controller is a candidate as it connects, before its hello says what it can do.
    await f.online("node:iot1", { kind: "iot" });
    expect(f.handed.at(-1)).toMatchObject({ kind: "watch" });
    await f.online("node:iot1", { kind: "iot", lines: true });
    expect(f.handed.at(-1)).toMatchObject({ kind: "lines", body: { lines: [{ id: "ha_1" }, { id: "mi_1" }] } });
  });

  it("asks a bot that only watches Home Assistant for no more than that", async () => {
    const f = await clients({ ha: true });
    await f.hub.refresh(SHOP);
    await f.online("m1");
    const bot = await f.bot("b1", { ha: true });
    expect(bot.task()).toMatchObject({ type: "ha.watch", watch: { connections: [{ id: "ha_1", entities: ["switch.x"] }] } });
    expect(f.held("m1").lines.map((one: any) => one.id)).toEqual(["ha_1", "mi_1"]);
  });

  it("hands out a new token when the broker refuses the old", async () => {
    const f = await clients();
    await f.hub.refresh(SHOP);
    await f.online("m1");
    const before = f.held("m1").term;
    await f.hear("m1", "mi_1", [{ type: "refused", step: 1, reason: "", frame: new Uint8Array([0x20, 3, 0, 0x87, 0]) }]);
    expect(f.held("m1").term).toBeGreaterThan(before);
    expect(atob(f.held("m1").lines[0].recipe.opening[0].send.b64.replaceAll("-", "+").replaceAll("_", "/"))).toContain("access-2");
  });

  it("gives a client that knows no recipes only the Home Assistant, in the words it knows", async () => {
    const f = await clients({ ha: true });
    await f.hub.refresh(SHOP);
    await f.online("old", {});
    expect(f.handed.at(-1)).toMatchObject({ channel: "chan-old", kind: "watch", body: { connections: [{ id: "ha_1", token: "reader", entities: ["switch.x"] }] } });
    await f.online("node:launcher", { lines: true, kind: "launcher", deviceId: "m2" });
    expect(f.held("node:launcher").lines.map((one: any) => one.id)).toEqual(["ha_1", "mi_1"]);
    expect(f.held("node:launcher").lines[0].recipe.transport).toEqual({ kind: "websocket", urls: ["ws://ha.local:8123/api/websocket", "wss://ha.example/api/websocket"] });
  });

  it("adds a client for the account when the shop's slots are taken by ones that cannot", async () => {
    const f = await clients({ ha: true });
    await f.hub.refresh(SHOP);
    await f.online("old-1", {});
    await f.online("old-2", {});
    await f.online("new", { lines: true });
    expect(f.held("new").lines.map((one: any) => one.id)).toContain("mi_1");
    expect(f.held("old-1")).not.toBeNull();
  });

  it("follows Home Assistant's states and differences, and leaves out what nobody is shown", async () => {
    const f = await clients({ ha: true });
    await f.hub.refresh(SHOP);
    await f.online("m1");
    await f.online("m2");
    await f.hear("m1", "ha_1", [{ type: "open" }]);
    expect((await f.live("m3")).watching).toBe(false);
    await f.hear("m1", "ha_1", [f.entities({ a: { "switch.x": { s: "off", a: { friendly_name: "X" }, lc: 1_800_000_000 } } })]);
    expect(await f.live("m3")).toMatchObject({ watching: true, power: "off" });
    expect(readLine("ha_1", { id: "ha_1", dropped: 0, events: [{ at: 1, ...f.entities({ c: { "switch.x": { "+": { a: { current_power: 5 }, lu: 1_800_000_050 } } } }) }] } as Delivery)).toBeNull();
    const on = f.entities({ c: { "switch.x": { "+": { s: "on", lc: 1_800_000_100 } } } });
    await f.hear("m1", "ha_1", [on]);
    expect((await f.live("m3")).power).toBe("on");
    await f.hear("m1", "ha_1", [f.entities({ c: { "switch.x": { "+": { s: "off", lc: 1_800_000_200 } } } })]);
    // The second client is slower: the old news it brings changes nothing.
    await f.hear("m2", "ha_1", [{ type: "open" }]);
    await f.hear("m2", "ha_1", [f.entities({ a: { "switch.x": { s: "on", a: {}, lc: 1_800_000_100 } } })]);
    expect((await f.live("m3")).power).toBe("off");
    expect(f.changes().filter((change) => change.switched)).toHaveLength(2);
  });

  it("treats a Launcher as going dark with its machine", async () => {
    const f = await clients({ ha: true });
    await f.hub.refresh(SHOP);
    await f.online("node:launcher", { lines: true, kind: "launcher", deviceId: "m3" });
    await f.online("spare", { lines: true });
    await f.hub.poweredOff(SHOP, "m3");
    expect((f.state.get("watchers") as any)["node:launcher"].held).toBeGreaterThan(0);
  });
});

describe("changing who keeps the lines", () => {
  it("empties the gateway before the clients take over, and does not call it again", async () => {
    const f = await clients({ ha: true, host: "gateway" });
    await f.hub.refresh(SHOP);
    await f.online("m1");
    expect(f.opened.map((one) => one.id).sort()).toEqual(["beta/shop-1/ha_1", "beta/shop-1/mi_1"]);
    expect(f.handed).toEqual([]);
    f.setLines([{ id: "prod/other/mi_9", owner: "prod", tag: "", state: "open" }]);
    const { setting, failed } = await setLineHost(f.env, "clients");
    expect(failed).toBe(0);
    expect(setting).toMatchObject({ host: "clients", drained: true, others: 1 });
    expect(f.closed.sort()).toEqual(["beta/shop-1/ha_1", "beta/shop-1/mi_1"]);
    expect(f.held("m1").lines.map((one: any) => one.id)).toEqual(["ha_1", "mi_1"]);

    const calls = f.calls();
    await checkLines(f.env);
    await f.hub.refresh(SHOP);
    await f.hub.mijiaRenew(SHOP, "mi_1", "access-1");
    await readLineHost(f.db);
    expect(f.calls()).toBe(calls);

    await setLineHost(f.env, "gateway");
    expect(f.held("m1")).toBeNull();
    expect(f.opened.slice(2).map((one) => [one.id, one.restart]).sort()).toEqual([["beta/shop-1/ha_1", true], ["beta/shop-1/mi_1", true]]);
  });

  it("goes on trying to empty a gateway that did not answer", async () => {
    const f = await clients({ host: "gateway" });
    await f.hub.refresh(SHOP);
    f.breakGateway(true);
    expect((await setLineHost(f.env, "clients")).setting.drained).toBe(false);
    f.breakGateway(false);
    f.setLines([{ id: "beta/shop-1/mi_1", owner: "beta", tag: lineTag(SHOP, "mi_1"), state: "open" }]);
    await checkLines(f.env);
    expect(f.closed).toContain("beta/shop-1/mi_1");
    // Still listed by this stand-in, so it is asked once more; then it is empty and left alone.
    f.setLines([]);
    await checkLines(f.env);
    expect((await readLineHost(f.db)).drained).toBe(true);
    const calls = f.calls();
    await checkLines(f.env);
    expect(f.calls()).toBe(calls);
  });

  it("tells a shop that missed the change at the hourly check", async () => {
    const f = await clients({ host: "gateway" });
    await f.hub.refresh(SHOP);
    await f.online("m1");
    f.sqlite.run("UPDATE platform_settings SET value_json = '{\"host\":\"clients\",\"drained\":true}'");
    await checkLines(f.env);
    expect(f.held("m1").lines.map((one: any) => one.id)).toEqual(["mi_1"]);
  });

  it("follows a Home Assistant on the gateway from its first states", async () => {
    const f = await clients({ ha: true, host: "gateway" });
    await f.hub.refresh(SHOP);
    const deliver = (events: unknown[], dropped = 0) => takeDelivery(f.env, { id: "beta/shop-1/ha_1", tag: lineTag(SHOP, "ha_1"), dropped, events } as Delivery);
    await deliver([{ type: "open", at: 1 }, { at: 2, ...f.entities({ a: { "switch.x": { s: "on", a: {}, lc: 1_800_000_000 } } }) }]);
    expect(await f.live("m3")).toMatchObject({ watching: true, power: "on" });
    // A save elsewhere forgets what was applied; the state is still known.
    await f.hub.refresh(SHOP);
    expect(await f.live("m3")).toMatchObject({ watching: true, power: "on" });
    // Some of what was heard was lost: connect again.
    await deliver([{ at: 3, ...f.entities({ c: {} }) }], 4);
    expect((await f.live("m3")).watching).toBe(false);
    expect(f.opened.at(-1)).toMatchObject({ id: "beta/shop-1/ha_1", restart: true });
  });
});

describe("what a client sends", () => {
  it("is moved to the platform's clock and read back into bytes", () => {
    const heard = parseLineHeard({ jsonrpc: "2.0", method: "line.heard", params: { term: 3, line: "mi_1", now: 1_000_000, dropped: 0, events: [
      { type: "open", at: 995_000 }, { type: "frame", at: 999_000, frame: { b64: "kAMAAQA" } }, { type: "frame", at: 999_500, frame: "text" }, { type: "nonsense", at: 1 },
    ] } }, 5_000_000);
    expect(heard).toEqual({ term: 3, delivery: { id: "mi_1", dropped: 0, events: [
      { type: "open", at: 4_995_000 }, { type: "frame", at: 4_999_000, frame: new Uint8Array([0x90, 3, 0, 1, 0]) }, { type: "frame", at: 4_999_500, frame: "text" },
    ] } });
    expect(parseLineHeard({ method: "line.heard", params: { term: 3 } })).toBeNull();
  });
});
