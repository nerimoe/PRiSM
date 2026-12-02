import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { createPrivateKey, sign as cryptoSign } from "node:crypto";
import { splitD1MigrationStatements } from "@prism/storage-sql";
import { createApp } from "../src/app.js";
import { createD1DatabaseFromSqlite } from "../src/local-server.js";
import { clearShopDependenciesCache } from "../src/middleware/tenant.js";
import { sha256 } from "../src/crypto.js";
import type { Env } from "../src/bindings.js";
import { groupsOf } from "./announce-groups.js";
import {
  PRISM_QQ_PANEL_REMARK,
  QqBotApiError,
  QqBotOpenApiClient,
  buildPrismQqPanelItems,
  clearQqSeenEvents,
  clearQqTokenCache,
  deliverQqOfficialAnnouncements,
  deriveQqEd25519Seed,
  parseQqCommandText,
  parseQqDestination,
  signQqValidation,
  syncQqBotCommandPanels,
  verifyQqWebhookSignature,
} from "../src/resources/qq-official-bot.js";

const NOW = new Date().toISOString();
const OWNER = "owner-token";

const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

function signTestWebhook(secret: string, timestamp: string, rawBody: string): string {
  const seed = deriveQqEd25519Seed(secret);
  const privateKey = createPrivateKey({
    key: Buffer.concat([ED25519_PKCS8_PREFIX, seed]),
    format: "der",
    type: "pkcs8",
  });
  return cryptoSign(null, Buffer.from(`${timestamp}${rawBody}`, "utf8"), privateKey).toString("hex");
}

function plan(sqlite: Database, id: string) {
  sqlite.run(
    `INSERT INTO pricing_configs(shop_id,id,kind,name,enabled,status,provider_json,created_at,updated_at)
     VALUES ('shop',?,'time.priority',?,1,'active',?,?,?)`,
    [id, id, JSON.stringify({
      id,
      timeZone: "UTC",
      rules: [{
        id: `${id}-rule`,
        label: "全天",
        priority: 0,
        timeRange: { start: "00:00", end: "00:00" },
        pricing: { unitMinutes: 60, unitPrice: 100, roundGraceMinutes: 0, priceCap: 100000 },
      }],
    }), NOW, NOW],
  );
}

async function fixture() {
  const sqlite = new Database(":memory:");
  sqlite.run("PRAGMA foreign_keys=OFF");
  const migrations = resolve(import.meta.dir, "../../../migrations");
  for (const name of readdirSync(migrations).filter((file) => file.endsWith(".sql")).sort()) {
    for (const sql of splitD1MigrationStatements(readFileSync(resolve(migrations, name), "utf8"))) {
      sqlite.run(sql);
    }
  }
  sqlite.run("INSERT INTO users(id,role,created_at,updated_at) VALUES ('owner-user','user',?,?)", [NOW, NOW]);
  sqlite.run(
    "INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES ('auth','owner-user',?,?)",
    [await sha256(OWNER), new Date(Date.now() + 86_400_000).toISOString()],
  );
  sqlite.run("INSERT INTO shops(id,public_id,name,latitude,longitude,radius_meters,created_by) VALUES ('shop','shop-code','Arcade',0,0,80,'owner-user')");
  sqlite.run("INSERT INTO shop_members(id,shop_id,user_id,role) VALUES ('m1','shop','owner-user','owner')");
  sqlite.run("INSERT INTO shop_billing_settings(shop_id,billing_enabled,auto_register,identity_binding_required) VALUES ('shop',1,1,0)");
  sqlite.run("INSERT INTO resource_groups(shop_id,id,name,enabled,default_pricing_config_id,created_at,updated_at) VALUES ('shop','default','默认资源组',1,'base',?,?)", [NOW, NOW]);
  sqlite.run("INSERT INTO asset_definitions(shop_id,type,code,name,stackable,status) VALUES ('shop','currency','paid','猫粮',1,'active')");
  plan(sqlite, "base");

  const env = {
    DB: createD1DatabaseFromSqlite(sqlite),
    SESSION_SECRET: "session-secret",
    URL_ENCRYPTION_KEY: "unit-test-key",
    APP_ORIGIN: "https://prism.test",
  } as unknown as Env;
  const app = createApp();

  const call = async (method: string, path: string, token: string, body?: unknown) => {
    const response = await app.fetch(
      new Request(`https://prism.test${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
      env,
    );
    const json = (await response.json()) as any;
    return { status: response.status, body: json?.data ?? json };
  };

  return { sqlite, env, app, call };
}

describe("QQ Official Bot Webhook adapter", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    clearShopDependenciesCache();
    clearQqTokenCache();
    clearQqSeenEvents();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    clearShopDependenciesCache();
    clearQqTokenCache();
    clearQqSeenEvents();
  });

  it("matches Tencent official Ed25519 callback validation test vector (op=13)", () => {
    // Official test vector from https://bot.q.qq.com/wiki/develop/api-v2/dev-prepare/event-emit/webhook.html
    const result = signQqValidation("DG5g3B4j9X2KOErG", "1725442341", "Arq0D5A61EgUu4OxUvOp");
    expect(result).toEqual({
      plain_token: "Arq0D5A61EgUu4OxUvOp",
      signature: "87befc99c42c651b3aac0278e71ada338433ae26fcb24307bdc5ad38c1adc2d01bcfcadc0842edac85e85205028a1132afe09280305f13aa6909ffc2d652c706",
    });
  });

  it("verifies Ed25519 request signatures and derives Tencent official public key", () => {
    // Official key-derivation vector from https://bot.q.qq.com/wiki/develop/api-v2/dev-prepare/interface-framework/sign.html
    const secret = "naOC0ocQE3shWLAfffVLB1rhYPG7";
    const seed = deriveQqEd25519Seed(secret);
    expect(new TextDecoder().decode(seed)).toBe("naOC0ocQE3shWLAfffVLB1rhYPG7naOC");

    const body = '{"op":0,"d":{},"t":"GATEWAY_EVENT_NAME"}';
    const ts = "1725442341";
    const sig = signTestWebhook(secret, ts, body);

    expect(verifyQqWebhookSignature(secret, ts, body, sig)).toBe(true);
    expect(verifyQqWebhookSignature(secret, "1725442342", body, sig)).toBe(false);
    expect(verifyQqWebhookSignature(secret, ts, `${body} `, sig)).toBe(false);
    expect(verifyQqWebhookSignature("wrong-secret", ts, body, sig)).toBe(false);
    expect(verifyQqWebhookSignature(secret, ts, body, "not-hex")).toBe(false);
  });

  it("parses QQ commands, mentions, and destinations", () => {
    expect(parseQqCommandText(" /login ")).toEqual({ name: "login", args: [] });
    expect(parseQqCommandText("<@!9999> /入场")).toEqual({ name: "login", args: [] });
    expect(parseQqCommandText("/ADD 10 20", [
      { id: "bot-id", is_you: true },
      { id: "user-2", member_openid: "OPENID_TARGET", member_nickname: "小红" },
    ])).toEqual({
      name: "add",
      args: ["10", "20"],
      target: { provider: "qqbot", subject: "OPENID_TARGET", name: "小红" },
    });
    expect(parseQqCommandText("普通聊天内容")).toBeNull();

    expect(parseQqDestination("qqbot:GROUP_ABC")).toEqual({ kind: "group", openId: "GROUP_ABC" });
    expect(parseQqDestination("qqbot:group:GROUP_ABC")).toEqual({ kind: "group", openId: "GROUP_ABC" });
    expect(parseQqDestination("qqbot:private:USER_XYZ")).toEqual({ kind: "private", openId: "USER_XYZ" });
    expect(parseQqDestination("onebot:12345")).toBeNull();
  });

  it("caches access_token and detects HTTP 200 business errors", async () => {
    let tokenCalls = 0;
    let now = 1_000_000;
    const client = new QqBotOpenApiClient({
      appId: "11111111",
      clientSecret: "secret-abc",
      now: () => now,
      fetch: (async () => {
        tokenCalls++;
        return new Response(JSON.stringify({ access_token: `tok-${tokenCalls}`, expires_in: "120" }), { status: 200 });
      }) as unknown as typeof fetch,
    });

    expect(await client.getAccessToken()).toBe("tok-1");
    expect(await client.getAccessToken()).toBe("tok-1");
    expect(tokenCalls).toBe(1);

    // Advance into the 60s refresh window.
    now += 61_000;
    expect(await client.getAccessToken()).toBe("tok-2");
    expect(tokenCalls).toBe(2);

    // Business error returned with HTTP 200.
    const failing = new QqBotOpenApiClient({
      appId: "bad-app",
      clientSecret: "bad-secret",
      fetch: (async () =>
        new Response(JSON.stringify({ code: 100007, message: "appid invalid" }), { status: 200 })) as unknown as typeof fetch,
    });
    await expect(failing.getAccessToken()).rejects.toBeInstanceOf(QqBotApiError);
  });

  it("handles op=13 validation, op=0 group/C2C commands, deduplication, and proactive announcements without DO", async () => {
    const { app, env, call } = await fixture();
    const appId = "11111111";
    const clientSecret = "DG5g3B4j9X2KOErG";

    const created = await call("POST", "/api/v1/merchant/machines", OWNER, {
      shopId: "shop",
      name: "QQ 官方机器人",
      bot: {
        qqOfficial: { appId, sandbox: false },
        announceGroups: groupsOf([
          {
            events: ["session.started"],
            sources: ["page"],
            to: ["qqbot:GROUP_ANNOUNCE", "qqbot:private:STAFF_OPENID"],
          },
        ]),
      },
      qqOfficialSecret: clientSecret,
    });
    expect(created.status).toBe(201);
    const machine = created.body.machine;
    expect(machine.hasQqOfficialSecret).toBe(true);
    expect(machine.qqOfficialWebhookUrl).toBe(`https://prism.test/integration/qq-bot/${machine.publicId}`);

    const webhookPath = `/integration/qq-bot/${machine.publicId}`;

    // 1. op=13 callback URL validation returns exact raw JSON without { data } wrapper.
    const validationRes = await app.fetch(
      new Request(`https://prism.test${webhookPath}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-bot-appid": appId,
        },
        body: JSON.stringify({
          op: 13,
          d: { plain_token: "Arq0D5A61EgUu4OxUvOp", event_ts: "1725442341" },
        }),
      }),
      env,
    );
    expect(validationRes.status).toBe(200);
    expect((await validationRes.json()) as unknown).toEqual({
      plain_token: "Arq0D5A61EgUu4OxUvOp",
      signature: "87befc99c42c651b3aac0278e71ada338433ae26fcb24307bdc5ad38c1adc2d01bcfcadc0842edac85e85205028a1132afe09280305f13aa6909ffc2d652c706",
    });

    // 2. Reject invalid signature and mismatched AppID on op=0.
    const badSigRes = await app.fetch(
      new Request(`https://prism.test${webhookPath}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-bot-appid": appId,
          "x-signature-timestamp": "1725442341",
          "x-signature-ed25519": "00".repeat(64),
        },
        body: JSON.stringify({ op: 0, t: "GROUP_AT_MESSAGE_CREATE", d: {} }),
      }),
      env,
    );
    expect(badSigRes.status).toBe(401);

    const badAppRes = await app.fetch(
      new Request(`https://prism.test${webhookPath}`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-bot-appid": "99999999" },
        body: JSON.stringify({ op: 0 }),
      }),
      env,
    );
    expect(badAppRes.status).toBe(403);

    // 3. Intercept OpenAPI calls for op=0 group & C2C commands.
    const sent: Array<{ url: string; auth: string | null; body: any }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "https://api.bot.qq.com/app/getAppAccessToken") {
        return new Response(JSON.stringify({ access_token: "qq-test-token", expires_in: "7200" }), { status: 200 });
      }
      const headers = new Headers(init?.headers);
      sent.push({
        url,
        auth: headers.get("authorization"),
        body: init?.body ? JSON.parse(String(init.body)) : null,
      });
      return new Response(JSON.stringify({ id: "ROBOT1.0_reply", timestamp: NOW }), { status: 200 });
    }) as unknown as typeof fetch;

    const sendSigned = async (payload: Record<string, unknown>) => {
      const raw = JSON.stringify(payload);
      const ts = "1725442341";
      const sig = signTestWebhook(clientSecret, ts, raw);
      return app.fetch(
        new Request(`https://prism.test${webhookPath}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-bot-appid": appId,
            "x-signature-timestamp": ts,
            "x-signature-ed25519": sig,
          },
          body: raw,
        }),
        env,
      );
    };

    // Group /login command (rich Markdown + contextual keyboard buttons)
    const loginPayload = {
      op: 0,
      id: "evt-1",
      t: "GROUP_AT_MESSAGE_CREATE",
      d: {
        id: "MSG_GROUP_1",
        group_openid: "GROUP_OPENID_1",
        content: " /login",
        author: { id: "USER_OPENID_1", member_openid: "USER_OPENID_1", username: "小明" },
      },
    };
    const loginRes = await sendSigned(loginPayload);
    expect(loginRes.status).toBe(200);
    expect((await loginRes.json()) as unknown).toEqual({ op: 12 });
    expect(sent.length).toBe(1);
    expect(sent[0]!.url).toBe("https://api.bot.qq.com/v2/groups/GROUP_OPENID_1/messages");
    expect(sent[0]!.auth).toBe("QQBot qq-test-token");
    expect(sent[0]!.body).toMatchObject({
      msg_type: 2,
      msg_id: "MSG_GROUP_1",
      msg_seq: 1,
    });
    expect(sent[0]!.body.content).toBeUndefined();
    expect(sent[0]!.body.markdown.content).toContain("入场成功");
    expect(sent[0]!.body.keyboard.content.rows.length).toBeGreaterThan(0);

    // Duplicate delivery of same msg_id is ignored
    const dupRes = await sendSigned(loginPayload);
    expect(dupRes.status).toBe(200);
    expect(sent.length).toBe(1);

    // C2C /wallet command triggers typing indicator (msg_type=6) + rich Markdown reply (msg_type=2)
    const walletRes = await sendSigned({
      op: 0,
      id: "evt-2",
      t: "C2C_MESSAGE_CREATE",
      d: {
        id: "MSG_C2C_1",
        content: "/wallet",
        author: { id: "USER_OPENID_1", user_openid: "USER_OPENID_1", username: "小明" },
      },
    });
    expect(walletRes.status).toBe(200);
    const c2cMsgs = sent.slice(1);
    const typingMsg = c2cMsgs.find((m) => m.body.msg_type === 6);
    const walletMsg = c2cMsgs.find((m) => m.body.msg_type === 2);
    expect(typingMsg?.url).toBe("https://api.bot.qq.com/v2/users/USER_OPENID_1/messages");
    expect(typingMsg?.body.input_notify).toEqual({ input_type: 1, input_second: 15 });
    expect(walletMsg?.url).toBe("https://api.bot.qq.com/v2/users/USER_OPENID_1/messages");
    expect(walletMsg?.body.msg_id).toBe("MSG_C2C_1");
    expect(walletMsg?.body.markdown.content).toContain("钱包余额");

    // 3b. INTERACTION_CREATE callback button click -> PUT /interactions/{id} + passive event_id reply
    const beforeInteractionCount = sent.length;
    const interactionRes = await sendSigned({
      op: 0,
      id: "INTERACTION_CREATE:evt-inter-1",
      t: "INTERACTION_CREATE",
      d: {
        id: "inter-uuid-1",
        type: 11,
        scene: "group",
        group_openid: "GROUP_OPENID_1",
        group_member_openid: "USER_OPENID_1",
        data: {
          resolved: {
            button_id: "billing",
            button_data: "cmd:/billing",
          },
        },
      },
    });
    expect(interactionRes.status).toBe(200);
    const afterInteraction = sent.slice(beforeInteractionCount);
    expect(afterInteraction.some((m) => m.url === "https://api.bot.qq.com/interactions/inter-uuid-1" && m.body.code === 0)).toBe(true);
    const billingReply = afterInteraction.find((m) => m.url === "https://api.bot.qq.com/v2/groups/GROUP_OPENID_1/messages");
    expect(billingReply?.body.event_id).toBe("INTERACTION_CREATE:evt-inter-1");
    expect(billingReply?.body.msg_type).toBe(2);

    // 3c. GROUP_ADD_ROBOT + GROUP_MSG_REJECT + FRIEND_ADD lifecycle events
    const beforeLifecycleCount = sent.length;
    await sendSigned({
      op: 0,
      id: "GROUP_ADD_ROBOT:evt-join-1",
      t: "GROUP_ADD_ROBOT",
      d: { group_openid: "GROUP_NEW_1", op_member_openid: "USER_OPENID_1" },
    });
    await sendSigned({
      op: 0,
      id: "FRIEND_ADD:evt-friend-1",
      t: "FRIEND_ADD",
      d: { openid: "USER_FRIEND_1" },
    });
    await sendSigned({
      op: 0,
      id: "GROUP_MSG_REJECT:evt-rej-1",
      t: "GROUP_MSG_REJECT",
      d: { group_openid: "GROUP_ANNOUNCE" },
    });
    const lifecycleMsgs = sent.slice(beforeLifecycleCount);
    expect(lifecycleMsgs.some((m) => m.url.includes("/v2/groups/GROUP_NEW_1/messages") && m.body.event_id === "GROUP_ADD_ROBOT:evt-join-1")).toBe(true);
    expect(lifecycleMsgs.some((m) => m.url.includes("/v2/users/USER_FRIEND_1/messages") && m.body.event_id === "FRIEND_ADD:evt-friend-1")).toBe(true);

    // 4. Proactive announcement delivery without ShopHub DO (skips GROUP_ANNOUNCE marked rejectProactive)
    const beforeAnnounceCount = sent.length;
    await deliverQqOfficialAnnouncements(env, "shop", {
      key: "session.started",
      resourceId: "res-1",
      resourceName: "门口二维码",
      player: {
        playerId: "p-1",
        displayName: "小明",
        identities: [{ provider: "qqbot", subject: "USER_OPENID_1", name: "QQ小明" }],
      },
      via: "page",
      values: { plan: "基础方案" },
    });

    const announceMsgs = sent.slice(beforeAnnounceCount);
    expect(announceMsgs.length).toBe(1);
    expect(announceMsgs[0]!.url).toBe("https://api.bot.qq.com/v2/users/STAFF_OPENID/messages");
    expect(announceMsgs[0]!.body.msg_id).toBeUndefined();
    expect(announceMsgs[0]!.body.markdown.content).toContain("QQ小明");
  });

  it("gracefully degrades keyboard -> markdown -> plain text and supports rich media & wakeup", async () => {
    const calls: Array<{ url: string; body: any }> = [];
    const client = new QqBotOpenApiClient({
      appId: "22222222",
      clientSecret: "secret-fallback",
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const body = init?.body ? JSON.parse(String(init.body)) : null;
        if (url === "https://api.bot.qq.com/app/getAppAccessToken") {
          return new Response(JSON.stringify({ access_token: "fb-tok", expires_in: 7200 }), { status: 200 });
        }
        calls.push({ url, body });
        if (url.endsWith("/files")) {
          return new Response(JSON.stringify({ file_info: "MEDIA_INFO_123", ttl: 3600 }), { status: 200 });
        }
        // Reject keyboard payload, reject markdown payload, accept plain text.
        if (body?.keyboard) {
          return new Response(JSON.stringify({ code: 40034127, message: "no keyboard permission" }), { status: 400 });
        }
        if (body?.msg_type === 2) {
          return new Response(JSON.stringify({ code: 40034011, message: "markdown rejected" }), { status: 400 });
        }
        return new Response(JSON.stringify({ id: "msg-ok" }), { status: 200 });
      }) as unknown as typeof fetch,
    });

    let seq = 1;
    const res = await client.sendRichGroupMessage("GRP_FB", {
      text: "纯文本回退内容",
      markdown: "### 卡片内容",
      keyboard: { content: { rows: [] } },
      msgId: "MSG_FB_1",
      nextSeq: () => seq++,
    });
    expect(res.id).toBe("msg-ok");
    expect(calls.length).toBe(3);
    expect(calls[0]!.body.keyboard).toBeDefined();
    expect(calls[1]!.body.msg_type).toBe(2);
    expect(calls[1]!.body.keyboard).toBeUndefined();
    expect(calls[2]!.body.msg_type).toBe(0);
    expect(calls[2]!.body.content).toBe("纯文本回退内容");
    expect(calls[2]!.body.msg_seq).toBe(3);

    const uploaded = await client.uploadGroupFile("GRP_FB", { fileType: 1, url: "https://example.com/qr.png" });
    expect(uploaded.file_info).toBe("MEDIA_INFO_123");
    await client.sendPrivateMessage("USR_1", { content: "余额提醒", isWakeup: true });
    expect(calls.at(-1)!.body).toMatchObject({ msg_type: 0, content: "余额提醒", is_wakeup: true });
  });

  it("syncs PRiSM command panels to QQ /v2/panels with Chinese primary labels and shop aliases", async () => {
    const items = buildPrismQqPanelItems({
      playerCommands: "readonly",
      powerOffStaffOnly: true,
      commandAliases: {
        login: { label: "上机", aliases: ["开玩"] },
        wallet: { label: "猫粮" },
      },
    });
    expect(items.length).toBeLessThanOrEqual(20);
    expect(items.find((i) => i.name === "/上机")?.only_admin).toBe(true);
    expect(items.find((i) => i.name === "/猫粮")?.only_admin).toBe(false);
    expect(items.find((i) => i.name === "/logout")?.only_admin).toBe(true);
    expect(items.find((i) => i.name === "/show")?.only_admin).toBe(false);

    // Custom aliases and default Chinese names both resolve to the canonical runtime command
    expect(parseQqCommandText("/上机", undefined, { login: { label: "上机", aliases: ["开玩"] } })?.name).toBe("login");
    expect(parseQqCommandText("/开玩", undefined, { login: { label: "上机", aliases: ["开玩"] } })?.name).toBe("login");
    expect(parseQqCommandText("/账单")?.name).toBe("billing");
    expect(parseQqCommandText("/设备")?.name).toBe("show");
    expect(parseQqCommandText("/桌游")?.name).toBe("麻将列表");

    const calls: Array<{ method: string; url: string; body: any }> = [];
    const client = new QqBotOpenApiClient({
      appId: "11111111",
      clientSecret: "secret-panel",
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        const body = init?.body ? JSON.parse(String(init.body)) : null;
        if (url === "https://api.bot.qq.com/app/getAppAccessToken") {
          return new Response(JSON.stringify({ access_token: "panel-tok", expires_in: 7200 }), { status: 200 });
        }
        calls.push({ method, url, body });
        if (method === "GET" && url.includes("scope=c2c")) {
          return new Response(JSON.stringify({ records: [], is_end: true }), { status: 200 });
        }
        if (method === "GET" && url.includes("scope=group")) {
          return new Response(JSON.stringify({
            records: [{ panel_id: "p_existing", scope: "group", target_type: "all", panel: { items: [], remark: PRISM_QQ_PANEL_REMARK } }],
            is_end: true,
          }), { status: 200 });
        }
        if (method === "POST" && url.endsWith("/v2/panels")) {
          return new Response(JSON.stringify({ panel_id: "p_created" }), { status: 200 });
        }
        if (method === "PUT" && url.endsWith("/v2/panels/p_existing")) {
          return new Response(JSON.stringify({ version: 2 }), { status: 200 });
        }
        return new Response("not found", { status: 404 });
      }) as unknown as typeof fetch,
    });

    const synced = await syncQqBotCommandPanels(client, { playerCommands: "all" });
    expect(synced).toEqual([
      { scope: "c2c", panelId: "p_created", action: "created" },
      { scope: "group", panelId: "p_existing", action: "updated" },
    ]);
    expect(calls.some((c) => c.method === "POST" && c.url.endsWith("/v2/panels") && c.body.scope === "c2c")).toBe(true);
    expect(calls.some((c) => c.method === "PUT" && c.url.endsWith("/v2/panels/p_existing"))).toBe(true);
  });
});
