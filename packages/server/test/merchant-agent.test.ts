import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { Hono } from "hono";
import type { D1BoundStatementLike, D1DatabaseLike, SqlValue } from "@prism/adapter-d1";
import { deviceEventSchema } from "@prism/storage-sql";
import type { AppBindings, Env } from "../src/bindings.js";
import { MachineRelay } from "../src/durable-objects/machine-relay.js";
import { relayGateway } from "../src/gateway/machine-relay-gateway.js";
import { merchantAgentRouter } from "../src/routes/platform/merchant-agent.js";
import { merchantNodeRouter } from "../src/routes/platform/merchant-nodes.js";
import { merchantResourceRouter } from "../src/routes/platform/merchant-resources.js";

class SqliteD1 implements D1DatabaseLike {
  constructor(private readonly sqlite: Database) {}
  prepare(sql: string) {
    const db = this.sqlite;
    return {
      bind(...values: SqlValue[]) {
        return {
          async first<T = unknown>() { return (db.query(sql).get(...values) as T | null) ?? null; },
          async all<T = unknown>() { return { results: db.query(sql).all(...values) as T[] }; },
          async run() { return { meta: { changes: db.run(sql, values).changes } }; },
        };
      },
    };
  }
  async batch(statements: readonly D1BoundStatementLike[]) {
    const results = [];
    for (const statement of statements) results.push(await statement.run());
    return results;
  }
}

class FakeSocket {
  readyState = 1;
  readonly sent: string[] = [];
  private attachment: unknown = null;
  send(payload: string) { this.sent.push(payload); }
  close() { this.readyState = 3; }
  serializeAttachment(value: unknown) { this.attachment = value; }
  deserializeAttachment() { return this.attachment; }
}

function fixture() {
  const sqlite = new Database(":memory:");
  sqlite.exec(`
    CREATE TABLE machines(
      shop_id TEXT NOT NULL, id TEXT NOT NULL, public_id TEXT NOT NULL, name TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1, kind TEXT NOT NULL DEFAULT 'machine', aliases_json TEXT NOT NULL DEFAULT '[]',
      hinata_url_encrypted TEXT NOT NULL DEFAULT '', hinata_password_encrypted TEXT, ha_binding_encrypted TEXT, ttlock_lock_id INTEGER,
      coin_key INTEGER NOT NULL DEFAULT 32, coin_after_swipe INTEGER NOT NULL DEFAULT 0, mahjong_config_json TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      resource_group_id TEXT, pricing_config_override_id TEXT, capacity INTEGER NOT NULL DEFAULT 0,
      occupancy_minutes INTEGER NOT NULL DEFAULT 15, PRIMARY KEY(shop_id, id)
    );
    CREATE TABLE shops(id TEXT PRIMARY KEY, public_id TEXT, name TEXT);
    CREATE TABLE shop_members(shop_id TEXT, user_id TEXT, role TEXT, permissions_json TEXT NOT NULL DEFAULT '[]');
    CREATE TABLE shop_staff_accounts(shop_id TEXT, staff_id TEXT, user_id TEXT, PRIMARY KEY(shop_id, user_id));
    CREATE TABLE staff_users(shop_id TEXT, id TEXT, username TEXT, display_name TEXT, password_hash TEXT, password_salt TEXT, role TEXT, status TEXT, created_at TEXT, updated_at TEXT, PRIMARY KEY(shop_id, id));
    CREATE TABLE app_settings(shop_id TEXT, key TEXT, value_json TEXT, updated_at TEXT, PRIMARY KEY(shop_id,key));
    INSERT INTO shops VALUES ('shop-1','code','Shop');
    INSERT INTO machines(shop_id,id,public_id,name) VALUES ('shop-1','pc-1','pub-1','PC-1');
    INSERT INTO shop_members VALUES ('shop-1','owner-1','owner','[]'),('shop-1','mgr-1','staff','["resources.read","resources.manage"]');
  `);
  for (const statement of deviceEventSchema) sqlite.exec(statement);
  sqlite.run(
    `INSERT INTO device_capabilities(shop_id,device_id,capability,config_json,secret_json,credential_hash,created_at,updated_at)
     VALUES ('shop-1','pc-1','host','{"nodeId":"ln_pc-1","defaultProgram":null,"programs":[]}','{}',NULL,'2026-01-01','2026-01-01')`,
  );

  const offline = new Set<string>();
  const calls: Array<{ channel: string; method: string; params: Record<string, unknown>; timeoutMs?: number }> = [];
  const pushed: Array<{ channel: string; config: unknown }> = [];
  const db = new SqliteD1(sqlite);
  const env = {
    DB: db,
    APP_ORIGIN: "https://prism.test",
    MACHINE_RELAY: {
      getByName: (channel: string) => ({
        async nodeStatus() { return { online: !offline.has(channel), kind: "agent", version: "0.3.11", model: null, program: null, e2ee: false }; },
        async pushConfig(config: unknown) { pushed.push({ channel, config }); return { delivered: true }; },
        async callNode(method: string, params: Record<string, unknown>, options?: { timeoutMs?: number }) {
          calls.push({ channel, method, params, timeoutMs: options?.timeoutMs });
          return { ok: true, result: { stdout: "secret output" } };
        },
      }),
    },
  } as unknown as Env;
  let userId = "owner-1";
  const app = new Hono<AppBindings>();
  app.use("*", async (c, next) => {
    c.set("user", { id: userId, role: "user", username: userId, displayName: userId, bannedAt: null });
    await next();
  });
  app.route("/api/v1/merchant", merchantResourceRouter);
  app.route("/api/v1/merchant", merchantNodeRouter);
  app.route("/api/v1/merchant", merchantAgentRouter);
  const request = async (method: string, path: string, body?: unknown) => {
    const res = await app.fetch(new Request(`https://prism.test/api/v1/merchant${path}`, {
      method, headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }), env);
    return { status: res.status, body: await res.json().catch(() => null) as any };
  };
  return { sqlite, db, env, calls, offline, pushed, request, as: (id: string) => { userId = id; } };
}

const agentOf = ({ body }: { body: any }) => ({ token: body.agentToken as string, wsUrl: body.wsUrl as string });

describe("installing a machine", () => {
  it("gives a machine new tokens in one answer every time", async () => {
    const f = fixture();
    const install = async (body: unknown) => (await f.request("POST", "/machines/pc-1/install", body)).body;
    const connect = async (token: string) => {
      const result = await relayGateway(new Request("https://prism.test/node/ws", {
        headers: { Upgrade: "websocket", Authorization: `Bearer ${token}` },
      }), f.env);
      return result.kind === "dispatch" ? result.nodeKind : result.kind;
    };
    const first = await install({ kiosk: true });
    expect([await connect(first.launcherToken), await connect(first.agentToken)]).toEqual(["launcher", "agent"]);

    // Installing again replaces both; an ordinary machine needs only the Launcher's.
    const again = await install({ kiosk: true });
    expect([await connect(first.launcherToken), await connect(first.agentToken)]).toEqual(["rejected", "rejected"]);
    expect([await connect(again.launcherToken), await connect(again.agentToken)]).toEqual(["launcher", "agent"]);
    expect((await install({ kiosk: false })).agentToken).toBeNull();

    f.as("mgr-1");
    expect((await f.request("POST", "/machines/pc-1/install", { kiosk: false })).status).toBe(201);
    expect((await f.request("POST", "/machines/pc-1/install", { kiosk: true })).status).toBe(403);
    f.as("stranger");
    expect((await f.request("POST", "/machines/pc-1/install", { kiosk: false })).status).toBe(403);
  });
});

describe("PRiSM Agent", () => {
  it("is the owner's alone, including through the node and Launcher routes", async () => {
    const f = fixture();
    expect((await f.request("POST", "/machines/pc-1/install", { kiosk: true })).status).toBe(201);

    f.as("mgr-1");
    // The same person may use the Launcher's own PowerShell.
    expect((await f.request("GET", "/machines/pc-1/host")).status).toBe(200);
    expect((await f.request("GET", "/machines/pc-1/agent")).status).toBe(403);
    expect((await f.request("POST", "/machines/pc-1/install", { kiosk: true })).status).toBe(403);
    expect((await f.request("DELETE", "/machines/pc-1/agent")).status).toBe(403);
    expect((await f.request("POST", "/machines/pc-1/agent/commands", { action: "kiosk.get" })).status).toBe(403);
    expect((await f.request("POST", "/machines/pc-1/host/commands", { action: "agent.reboot" })).status).toBe(422);
    // A new token would let a stand-in Agent collect the maintenance passphrase.
    expect((await f.request("PATCH", "/nodes/ag_pc-1", { shopId: "shop-1", rotateToken: true })).status).toBe(404);
    expect((await f.request("DELETE", "/nodes/ag_pc-1?shopId=shop-1")).status).toBe(404);
    expect((await f.request("POST", "/nodes", { shopId: "shop-1", kind: "agent", name: "x" })).status).toBe(422);
    expect((await f.request("GET", "/nodes?shopId=shop-1")).body.nodes.map((node: any) => node.kind)).toEqual(["launcher"]);
    expect(f.calls).toEqual([]);
  });

  it("authenticates its own token until it is rotated, the machine is disabled or the Agent removed", async () => {
    const f = fixture();
    const connect = (token: string) => relayGateway(new Request("https://prism.test/node/ws", {
      headers: { Upgrade: "websocket", Authorization: `Bearer ${token}` },
    }), f.env);

    expect((await f.request("GET", "/machines/pc-1/agent")).body).toEqual({ provisioned: false, online: false, version: null });
    const first = agentOf(await f.request("POST", "/machines/pc-1/install", { kiosk: true }));
    expect(first.wsUrl).toBe("wss://prism.test/node/ws");
    const accepted = await connect(first.token);
    expect(accepted).toMatchObject({ kind: "dispatch", nodeId: "ag_pc-1", nodeKind: "agent" });
    expect(accepted).not.toHaveProperty("machineId");
    expect((await f.request("GET", "/machines/pc-1/agent")).body).toMatchObject({ provisioned: true, online: true });

    const second = agentOf(await f.request("POST", "/machines/pc-1/install", { kiosk: true }));
    expect((await connect(first.token)).kind).toBe("rejected");
    // The relay object is kept, so the machine's Agent stays one node.
    expect(await connect(second.token)).toMatchObject({ kind: "dispatch", channel: (accepted as { channel: string }).channel });

    f.sqlite.run("UPDATE machines SET enabled=0");
    expect((await connect(second.token)).kind).toBe("rejected");
    f.sqlite.run("UPDATE machines SET enabled=1");
    expect((await f.request("DELETE", "/machines/pc-1/agent")).status).toBe(200);
    expect((await connect(second.token)).kind).toBe("rejected");
  });

  it("sends commands to the Agent's channel, keeping the script but not the passphrase or output", async () => {
    const f = fixture();
    const send = (body: unknown) => f.request("POST", "/machines/pc-1/agent/commands", body);
    expect(await send({ action: "kiosk.get" })).toMatchObject({ status: 409, body: { error: "此机台尚未安装 kiosk 后台服务" } });
    await f.request("POST", "/machines/pc-1/install", { kiosk: true });
    const { channel } = f.sqlite.query<{ channel: string }, []>("SELECT channel FROM shop_nodes WHERE id='ag_pc-1'").get()!;

    const script = `Write-Output ${"x".repeat(1000)}`;
    expect((await send({ action: "exec", script, passphrase: "open sesame", timeoutMs: 120_000 })).body.result.stdout).toBe("secret output");
    expect(f.calls[0]).toMatchObject({ channel, method: "agent.exec", params: { script, passphrase: "open sesame", timeoutMs: 120_000 }, timeoutMs: 135_000 });
    expect((await send({ action: "exec", script })).status).toBe(422);

    const revision = "a".repeat(64);
    expect((await send({ action: "kiosk.edit", revision })).status).toBe(422);
    await send({ action: "kiosk.edit", revision, add: ["D:\\Games\\a.exe"] });
    await send({ action: "kiosk.replace", revision, xml: "<AssignedAccessConfiguration/>" });
    await send({ action: "kiosk.restore" });
    await send({ action: "kiosk.relocate", revision });
    await send({ action: "kiosk.create", revision, account: null });
    expect((await send({ action: "kiosk.create", revision })).status).toBe(422);
    await send({ action: "quiet.get" });
    await send({ action: "quiet.set", items: { crash: false } });
    await send({ action: "self.get" });
    await send({ action: "self.update" });
    for (const items of [{}, { "a b": true }, { crash: "no" }]) expect((await send({ action: "quiet.set", items })).status).toBe(422);
    expect(f.calls.slice(1).map((call) => [call.method, call.params])).toEqual([
      ["agent.kiosk.apply", { revision, add: ["D:\\Games\\a.exe"], remove: [] }],
      ["agent.kiosk.apply", { revision, xml: "<AssignedAccessConfiguration/>" }],
      ["agent.kiosk.restore", {}],
      ["agent.kiosk.apply", { revision, relocateLauncher: true }],
      ["agent.kiosk.create", { revision, account: null, apps: [], overwrite: false }],
      ["agent.quiet.get", {}],
      ["agent.quiet.set", { items: { crash: false } }],
      ["agent.self.get", {}],
      ["agent.self.update", {}],
    ]);

    const stored = JSON.stringify([
      f.sqlite.query("SELECT * FROM shop_events").all(),
      f.sqlite.query("SELECT * FROM device_operations").all(),
    ]);
    expect(stored).toContain(script);
    expect(stored).toContain('crash');
    expect(stored).not.toContain("open sesame");
    expect(stored).not.toContain("secret output");
  });
});

describe("a Launcher with a background service", () => {
  it("restarts and updates through the service while it is connected", async () => {
    const f = fixture();
    f.sqlite.run(
      `INSERT INTO shop_nodes(shop_id,id,kind,name,enabled,channel,credential_hash,config_json,created_at,updated_at)
       VALUES ('shop-1','ln_pc-1','launcher','PC-1',1,'ln_chan','h','{}','2026-01-01','2026-01-01')`,
    );
    const send = async (body: unknown) => {
      expect((await f.request("POST", "/machines/pc-1/host/commands", body)).status).toBe(200);
      const { channel, method, params } = f.calls.at(-1)!;
      return [channel.slice(0, 2), method, params];
    };
    expect((await f.request("GET", "/machines/pc-1/host")).body.service).toBeNull();
    expect(await send({ action: "reboot" })).toEqual(["ln", "host.reboot", {}]);
    await f.request("POST", "/machines/pc-1/install", { kiosk: true });

    // Whoever manages devices could already do these through the Launcher.
    f.as("mgr-1");
    expect(await send({ action: "reboot" })).toEqual(["ag", "agent.reboot", {}]);
    expect(await send({ action: "update.check" })).toEqual(["ag", "agent.update.check", {}]);
    expect(await send({ action: "update.apply", url: "https://x.test/l.exe" }))
      .toEqual(["ag", "agent.update.apply", expect.objectContaining({ url: "https://x.test/l.exe" })]);
    // Their scripts still run as the kiosk account.
    expect((await send({ action: "powershell", script: "whoami" })).slice(0, 2)).toEqual(["ln", "host.powershell"]);

    const { channel } = f.sqlite.query<{ channel: string }, []>("SELECT channel FROM shop_nodes WHERE id='ag_pc-1'").get()!;
    expect((await f.request("GET", "/machines/pc-1/host")).body).toMatchObject({ online: true, service: { online: true } });
    f.offline.add(channel);
    // Two connections, two states.
    expect((await f.request("GET", "/machines/pc-1/host")).body).toMatchObject({ online: true, service: { online: false } });
    expect(await send({ action: "reboot" })).toEqual(["ln", "host.reboot", {}]);
  });

  it("gives the service the Launcher's update source and file roots", async () => {
    const f = fixture();
    f.sqlite.run(
      `INSERT INTO shop_nodes(shop_id,id,kind,name,enabled,channel,credential_hash,config_json,created_at,updated_at)
       VALUES ('shop-1','ln_pc-1','launcher','PC-1',1,'ln_chan','h','{}','2026-01-01','2026-01-01')`,
    );
    await f.request("POST", "/machines/pc-1/install", { kiosk: true });
    const saved = await f.request("PUT", "/machines/pc-1/host/config", {
      programs: [{ name: "g", path: "D:\\g.exe" }], allowedRoots: ["D:\\"], updateSource: { mode: "github" },
    });
    expect(saved.status).toBe(200);
    expect(f.pushed.find((push) => push.channel.startsWith("ag_"))?.config).toEqual({ allowedRoots: ["D:\\"], updateSource: { mode: "github" } });
  });
});

describe("the Agent's relay object", () => {
  beforeEach(() => {
    (globalThis as any).WebSocketPair = class {
      readonly 0 = new FakeSocket();
      readonly 1 = new FakeSocket();
    };
  });
  afterEach(() => { delete (globalThis as any).WebSocketPair; });

  it("reports itself without touching the machine's Launcher state", async () => {
    const f = fixture();
    const state = new Map<string, unknown>();
    const sockets: FakeSocket[] = [];
    const relay = new MachineRelay({
      storage: {
        async get(key: string) { return state.get(key); },
        async put(key: string, value: unknown) { state.set(key, value); },
        async delete(key: string) { return state.delete(key); },
        async getAlarm() { return null; },
        async setAlarm() {},
        async deleteAlarm() {},
      },
      acceptWebSocket(ws: FakeSocket) { sockets.push(ws); },
      getWebSockets() { return sockets; },
    } as any, f.env as any);
    await f.request("POST", "/machines/pc-1/install", { kiosk: true });
    f.sqlite.run("DELETE FROM shop_events");
    await relay.fetch(new Request("https://prism.test/node/ws", { headers: {
      Upgrade: "websocket", "x-prism-relay-shop": "shop-1", "x-prism-relay-node": "ag_pc-1",
      "x-prism-relay-kind": "agent", "x-prism-relay-channel": "ag_chan",
    } }));
    const ws = sockets[0]!;
    expect(ws.sent.map((frame) => JSON.parse(frame))).toEqual([{ jsonrpc: "2.0", method: "node.setConfig", params: {} }]);
    await relay.webSocketMessage(ws as any, JSON.stringify({ jsonrpc: "2.0", method: "node.hello", params: { version: "0.3.11", model: "PRiSM Agent" } }));
    await relay.webSocketMessage(ws as any, JSON.stringify({ jsonrpc: "2.0", method: "node.heartbeat", params: { program: null, uptime_s: 1, maintenance: null } }));
    expect(await relay.nodeStatus()).toMatchObject({ online: true, kind: "agent", version: "0.3.11" });

    const reply = relay.callNode("agent.reboot", {}, { id: "op-1" });
    await Bun.sleep(0);
    expect(JSON.parse(ws.sent[1]!)).toMatchObject({ id: "op-1", method: "agent.reboot" });
    await relay.webSocketMessage(ws as any, JSON.stringify({ jsonrpc: "2.0", id: "op-1", result: {} }));
    expect((await reply).ok).toBe(true);
    expect(f.sqlite.query("SELECT 1 FROM shop_events UNION ALL SELECT 1 FROM device_state").all()).toEqual([]);
  });
});
