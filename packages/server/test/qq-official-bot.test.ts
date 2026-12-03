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
  PRISM_QQ_PANEL_REMARKS,
  QqBotApiError,
  QqBotOpenApiClient,
  buildPrismQqPanelItems,
  buildQqQuickActionsKeyboard,
  clearQqSeenEvents,
  clearQqTokenCache,
  deliverQqOfficialAnnouncements,
  deliverQqOfficialIdleReminders,
  deliverQqOfficialMaintenance,
  deriveQqEd25519Seed,
  formatQqStaffEnrichedMarkdown,
  parseQqCommandText,
  parseQqDestination,
  renderQqBotMessage,
  shortQqOpenIdLabel,
  signQqValidation,
  syncQqBotCommandPanels,
  verifyQqWebhookSignature,
} from "../src/resources/qq-bot/index.js";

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
      { id: "user-2", member_openid: "OPENID_TARGET", username: "小红全局", member_nickname: "小红" },
    ])).toEqual({
      name: "add",
      args: ["10", "20"],
      target: { provider: "qqbot", subject: "OPENID_TARGET", name: "小红全局", nickname: "小红全局", groupCard: "小红" },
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
    // Stateless QQ Official Bots must NOT mint an unused Koishi integration token.
    expect(machine.hasBotToken).toBe(false);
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
      if (url.includes("/v2/groups/") && url.endsWith("/info")) {
        return new Response(JSON.stringify({ code: 11253, message: "应用无接口访问权限" }), { status: 403 });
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
    expect(announceMsgs[0]!.body.markdown.content).toContain("QQ小明 (小明)");

    // 5. Non-staff C2C side-effect commands (e.g. /bind) are refused, and non-command C2C gets auto-reply.
    const beforeC2cGuard = sent.length;
    const c2cBindRes = await sendSigned({
      op: 0,
      id: "evt-c2c-bind",
      t: "C2C_MESSAGE_CREATE",
      d: {
        id: "MSG_C2C_BIND",
        content: "/bind 123456",
        author: { id: "USER_OPENID_1", user_openid: "USER_OPENID_1" },
      },
    });
    expect(c2cBindRes.status).toBe(200);
    const c2cBindReplies = sent.slice(beforeC2cGuard).filter((m) => m.body?.msg_type !== 6);
    expect(c2cBindReplies.length).toBe(1);
    expect(c2cBindReplies[0]!.body.markdown.content).toContain("仅支持在店铺 QQ 群内使用");

    const beforeC2cChat = sent.length;
    const c2cChatRes = await sendSigned({
      op: 0,
      id: "evt-c2c-chat",
      t: "C2C_MESSAGE_CREATE",
      d: {
        id: "MSG_C2C_CHAT",
        content: "老板在吗，机台卡币了",
        author: { id: "USER_OPENID_1", user_openid: "USER_OPENID_1" },
      },
    });
    expect(c2cChatRes.status).toBe(200);
    const c2cChatReplies = sent.slice(beforeC2cChat);
    expect(c2cChatReplies.length).toBe(1);
    expect(c2cChatReplies[0]!.body.content).toContain("自动服务机器人");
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

  it("syncs fine-grained QQ /v2/panels for groups (player/admin) and c2c (unbound/player/staff) without only_admin", async () => {
    // Player panel in readonly mode hides effect commands and never emits only_admin.
    const readonlyItems = buildPrismQqPanelItems({
      audience: "player",
      playerCommands: "readonly",
      powerOffStaffOnly: true,
      commandAliases: {
        login: { label: "上机", aliases: ["开玩"] },
        wallet: { label: "猫粮" },
      },
    });
    expect(readonlyItems.length).toBeLessThanOrEqual(20);
    expect(readonlyItems.every((i) => i.only_admin === undefined)).toBe(true);
    expect(readonlyItems.some((i) => i.name === "/上机")).toBe(false);
    expect(readonlyItems.some((i) => i.name === "/logout")).toBe(false);
    expect(readonlyItems.some((i) => i.name === "/猫粮")).toBe(true);
    expect(readonlyItems.some((i) => i.name === "/show")).toBe(true);

    // Unbound C2C panel shows public read-only queries (no /bind); group_init shows only /group.name;
    // c2c_player shows strictly read-only queries; admin includes staff commands + /events <= 20 items.
    const groupInitItems = buildPrismQqPanelItems({ audience: "group_init" });
    expect(groupInitItems.map((i) => i.name)).toEqual(["/group.name"]);

    const unboundItems = buildPrismQqPanelItems({
      audience: "unbound",
      linkItem: { name: "打开店铺网页", desc: "网页自助入场", url: "https://prism.test/t/shop1" },
    });
    expect(unboundItems.map((i) => i.name)).toEqual(["/list", "/show", "/table.list", "打开店铺网页"]);
    expect(unboundItems.at(-1)).toMatchObject({ type: "link", link: "https://prism.test/t/shop1" });

    const c2cPlayerItems = buildPrismQqPanelItems({ audience: "c2c_player" });
    expect(c2cPlayerItems.map((i) => i.name)).toEqual([
      "/billing",
      "/wallet",
      "/items",
      "/history",
      "/list",
      "/show",
      "/table.list",
    ]);

    const adminItems = buildPrismQqPanelItems({
      audience: "admin",
      includeBind: false,
      linkItem: { name: "打开商家后台", desc: "管理玩家与账单", url: "https://prism.test/merchant/shop1/players" },
    });
    expect(adminItems.length).toBeLessThanOrEqual(20);
    expect(adminItems.every((i) => i.only_admin === undefined)).toBe(true);
    expect(adminItems.some((i) => i.name === "/add")).toBe(true);
    expect(adminItems.some((i) => i.name === "/addx")).toBe(true);
    expect(adminItems.some((i) => i.name === "/del")).toBe(true);
    expect(adminItems.some((i) => i.name === "/overwrite")).toBe(true);
    expect(adminItems.some((i) => i.name === "/events")).toBe(true);
    expect(adminItems.some((i) => i.name === "/bind")).toBe(false);
    expect(adminItems.at(-1)).toMatchObject({ type: "link", name: "打开商家后台" });

    // QQ identity rendering resolves flat scoped names (`default`, `group:<id>`, etc.)
    // and always keeps PRiSM ID appended at the end.
    const groupIdentityMsg = [
      {
        player: {
          playerId: "p_1",
          displayName: "alice",
          identities: [
            {
              provider: "qqbot",
              subject: "OPENID_1234",
              name: "QQ昵称B",
              names: {
                default: "QQ昵称B",
                "group:GRP_A": "群A名片",
                "group:GRP_B": "群B名片",
              },
            },
          ],
        },
      },
      { text: " 已退场" },
    ];
    expect(renderQqBotMessage(groupIdentityMsg, { nameDisplayMode: "group_card", groupOpenId: "GRP_A" })).toBe("群A名片 (alice) 已退场");
    expect(renderQqBotMessage(groupIdentityMsg, { nameDisplayMode: "group_card", groupOpenId: "GRP_B" })).toBe("群B名片 (alice) 已退场");
    expect(renderQqBotMessage(groupIdentityMsg, { nameDisplayMode: "group_card", groupOpenId: "GRP_OTHER" })).toBe("QQ昵称B (alice) 已退场");
    expect(renderQqBotMessage(groupIdentityMsg, { nameDisplayMode: "nickname", groupOpenId: "GRP_A" })).toBe("QQ昵称B (alice) 已退场");
    expect(shortQqOpenIdLabel("A1B2C3D4E5F6")).toBe("未绑定QQ用户 (…E5F6)");

    // Option B staff Markdown enrichment: C2C uses <qqbot-cmd-enter>, group uses <qqbot-cmd-input>, both carry [后台] link.
    const c2cStaffMd = formatQqStaffEnrichedMarkdown({
      baseMarkdown: "",
      commandName: "list",
      shopName: "测试店",
      shopCode: "shop1",
      appOrigin: "https://prism.test",
      isPrivate: true,
      staffPlayers: [{ playerId: "p_1", displayName: "alice", detail: "1h20m" }],
    });
    expect(c2cStaffMd).toContain("<qqbot-cmd-enter");
    expect(c2cStaffMd).toContain("[后台](https://prism.test/merchant/shop1/players?player=p_1)");

    const groupStaffMd = formatQqStaffEnrichedMarkdown({
      baseMarkdown: "",
      commandName: "events",
      shopName: "测试店",
      shopCode: "shop1",
      appOrigin: "https://prism.test",
      isPrivate: false,
      staffPlayers: [{ playerId: "p_1", displayName: "alice", detail: "14:22 退场" }],
    });
    expect(groupStaffMd).toContain("<qqbot-cmd-input");
    expect(groupStaffMd).toContain("[后台](https://prism.test/merchant/shop1/players?player=p_1)");

    // Custom aliases and default Chinese names both resolve to the canonical runtime command
    expect(parseQqCommandText("/上机", undefined, { login: { label: "上机", aliases: ["开玩"] } })?.name).toBe("login");
    expect(parseQqCommandText("/开玩", undefined, { login: { label: "上机", aliases: ["开玩"] } })?.name).toBe("login");
    expect(parseQqCommandText("/账单")?.name).toBe("billing");
    expect(parseQqCommandText("/设备")?.name).toBe("show");
    expect(parseQqCommandText("/桌游")?.name).toBe("麻将列表");

    let createdSeq = 0;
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
        if (method === "GET" && url.includes("/v2/groups/GRP_WL/info")) {
          return new Response(JSON.stringify({ group_openid: "GRP_WL", group_name: "白名单测试群" }), { status: 200 });
        }
        if (method === "GET" && url.includes("/v2/groups/GRP_NO_WL/info")) {
          return new Response(JSON.stringify({ code: 11253, message: "应用无接口访问权限" }), { status: 403 });
        }
        if (method === "GET" && url.includes("scope=c2c")) {
          return new Response(JSON.stringify({
            records: [
              {
                panel_id: "p_c2c_player_old",
                scope: "c2c",
                target_type: "specific",
                panel: { items: [], remark: PRISM_QQ_PANEL_REMARKS.c2c_player },
              },
            ],
            is_end: true,
          }), { status: 200 });
        }
        if (method === "GET" && url.includes("scope=group")) {
          return new Response(JSON.stringify({
            records: [
              { panel_id: "p_group_all", scope: "group", target_type: "all", panel: { items: [], remark: PRISM_QQ_PANEL_REMARK } },
              { panel_id: "p_group_admin", scope: "group", target_type: "specific", panel: { items: [], remark: PRISM_QQ_PANEL_REMARKS.group_admin } },
            ],
            is_end: true,
          }), { status: 200 });
        }
        if (method === "GET" && url.endsWith("/v2/panels/p_c2c_player_old")) {
          return new Response(JSON.stringify({
            panel_id: "p_c2c_player_old",
            scope: "c2c",
            target_type: "specific",
            user_openids: ["U_OLD", "U_KEEP"],
            panel: { items: [], remark: PRISM_QQ_PANEL_REMARKS.c2c_player },
          }), { status: 200 });
        }
        if (method === "POST" && url.endsWith("/v2/panels")) {
          createdSeq += 1;
          return new Response(JSON.stringify({ panel_id: `p_created_${createdSeq}` }), { status: 200 });
        }
        if (method === "PUT" && url.includes("/v2/panels/")) {
          return new Response(JSON.stringify({ version: 2 }), { status: 200 });
        }
        if (method === "DELETE" && url.endsWith("/v2/panels/p_group_admin")) {
          return new Response(JSON.stringify({}), { status: 200 });
        }
        return new Response("not found", { status: 404 });
      }) as unknown as typeof fetch,
    });

    // getGroupInfo returns group_name when whitelisted, and null silently on 11253.
    expect((await client.getGroupInfo("GRP_WL"))?.group_name).toBe("白名单测试群");
    expect(await client.getGroupInfo("GRP_NO_WL")).toBeNull();

    const synced = await syncQqBotCommandPanels(client, {
      playerCommands: "all",
      staffCommands: true,
      playerGroupOpenIds: ["GRP_NAMED_1"],
      adminGroupOpenIds: [], // triggers deletion of stale p_group_admin
      c2cPlayerOpenIds: ["U_KEEP", "U_NEW", "U_STAFF"], // U_STAFF should be deduplicated into staff panel only
      c2cStaffOpenIds: ["U_STAFF"],
      shopWebUrl: "https://prism.test/t/shop1",
      merchantWebUrl: "https://prism.test/merchant/shop1/players",
    });
    expect(synced).toEqual([
      { scope: "c2c", targetType: "all", tier: "c2c_unbound", panelId: "p_created_1", action: "created" },
      { scope: "c2c", targetType: "specific", tier: "c2c_player", panelId: "p_c2c_player_old", action: "updated", targetCount: 2 },
      { scope: "c2c", targetType: "specific", tier: "c2c_staff", panelId: "p_created_2", action: "created", targetCount: 1 },
      { scope: "group", targetType: "all", tier: "group_uninitialized", panelId: "p_group_all", action: "updated" },
      { scope: "group", targetType: "specific", tier: "group_player", panelId: "p_created_3", action: "created", targetCount: 1 },
      { scope: "group", targetType: "specific", tier: "group_admin", panelId: "p_group_admin", action: "deleted", targetCount: 0 },
    ]);

    // Verify target diffing on existing c2c_player panel: adds U_NEW, removes U_OLD.
    expect(calls.some((c) =>
      c.method === "PUT" &&
      c.url.endsWith("/v2/panels/p_c2c_player_old/target") &&
      c.body.op === "add" &&
      JSON.stringify(c.body.user_openids) === JSON.stringify(["U_NEW"]),
    )).toBe(true);
    expect(calls.some((c) =>
      c.method === "PUT" &&
      c.url.endsWith("/v2/panels/p_c2c_player_old/target") &&
      c.body.op === "del" &&
      JSON.stringify(c.body.user_openids) === JSON.stringify(["U_OLD"]),
    )).toBe(true);
    // Verify staff panel was created with U_STAFF and without only_admin.
    const staffCreate = calls.find((c) => c.method === "POST" && c.url.endsWith("/v2/panels") && c.body.target_type === "specific");
    expect(staffCreate?.body.user_openids).toEqual(["U_STAFF"]);
    expect(staffCreate?.body.panel.items.every((item: any) => item.only_admin === undefined)).toBe(true);
    expect(calls.some((c) => c.method === "DELETE" && c.url.endsWith("/v2/panels/p_group_admin"))).toBe(true);
  });

  it("buildQqQuickActionsKeyboard respects defaults, custom ordering, empty disable, and role/mode filters", () => {
    // Default preset: 6 buttons packed 3 per row (2 rows).
    const def = buildQqQuickActionsKeyboard({ isPrivate: false, playerCommands: "all" });
    expect(def && "content" in def).toBe(true);
    if (def && "content" in def) {
      expect(def.content.rows.map((r) => r.buttons.map((b) => b.id))).toEqual([
        ["list", "show", "table.list"],
        ["login", "logout", "billing"],
      ]);
    }

    // Custom selection & ordering + staff-only filtering.
    const customPlayer = buildQqQuickActionsKeyboard({
      quickActions: ["billing", "events", "wallet", "login"],
      isPrivate: true,
      isStaff: false,
      playerCommands: "all",
    });
    if (customPlayer && "content" in customPlayer) {
      // Non-staff C2C hides both `events` (staffOnly) and `login` (requiresEffect).
      expect(customPlayer.content.rows.map((r) => r.buttons.map((b) => b.id))).toEqual([
        ["billing", "wallet"],
      ]);
    }

    const customStaff = buildQqQuickActionsKeyboard({
      quickActions: ["billing", "events", "wallet", "login"],
      isPrivate: true,
      isStaff: true,
      playerCommands: "readonly",
    });
    if (customStaff && "content" in customStaff) {
      // Staff DM keeps both `events` and `login` in exact configured order.
      expect(customStaff.content.rows.map((r) => r.buttons.map((b) => b.id))).toEqual([
        ["billing", "events", "wallet"],
        ["login"],
      ]);
    }

    // Empty array disables quick action buttons completely.
    expect(buildQqQuickActionsKeyboard({ quickActions: [], isPrivate: false })).toBeUndefined();
  });

  it("deduplicates across isolates via D1, separates device_state from config, audits /group.name, respects privacy mode, delivers idle/maintenance, and refuses ambiguous staff targets", async () => {
    const { sqlite, app, env, call } = await fixture();
    const appId = "33333333";
    const clientSecret = "DG5g3B4j9X2KOErG";

    // Bind owner-user as shop staff (with QQ identity) and create two players with the same display_name.
    sqlite.run("INSERT INTO players(shop_id,id,status,privacy_mode,created_at) VALUES ('shop','p-staff','active',0,?)", [NOW]);
    sqlite.run("INSERT INTO player_identities(shop_id,player_id,provider,subject,created_at) VALUES ('shop','p-staff','web-account','owner-user',?)", [NOW]);
    sqlite.run("INSERT INTO player_identities(shop_id,player_id,provider,subject,names_json,created_at) VALUES ('shop','p-staff','qqbot','STAFF_OPENID',?,?)", [JSON.stringify({ default: "店长QQ" }), NOW]);
    sqlite.run("INSERT INTO players(shop_id,id,status,privacy_mode,created_at) VALUES ('shop','p-dup-1','active',1,?)", [NOW]);
    sqlite.run("INSERT INTO players(shop_id,id,status,privacy_mode,created_at) VALUES ('shop','p-dup-2','active',0,?)", [NOW]);
    sqlite.run("INSERT INTO player_identities(shop_id,player_id,provider,subject,names_json,created_at) VALUES ('shop','p-dup-1','qqbot','DUP_1',?,?), ('shop','p-dup-2','qqbot','DUP_2',?,?)", [JSON.stringify({ default: "同名玩家" }), NOW, JSON.stringify({ default: "同名玩家" }), NOW]);
    // Enable shop-wide privacy mode under the real `player.privacy` setting key.
    sqlite.run(
      "INSERT INTO app_settings(shop_id,key,value_json,updated_at) VALUES ('shop','player.privacy',?,?)",
      [JSON.stringify({ enabled: true }), NOW],
    );

    const created = await call("POST", "/api/v1/merchant/machines", OWNER, {
      shopId: "shop",
      name: "审计测试机器人",
      bot: {
        qqOfficial: { appId, sandbox: false },
        announceGroups: [
          {
            id: "group-privacy",
            name: "玩家播报群",
            to: ["qqbot:GROUP_PRIVACY"],
            events: {
              "session.started": { on: true, sources: ["page", "system"] },
              "idle.reminder": { on: true, sources: ["page", "system"] },
              "platform.maintenance": { on: true, sources: ["page", "system"] },
            },
            templates: {},
            ignorePrivacyMode: false,
          },
          {
            id: "group-staff",
            name: "店员播报群",
            to: ["qqbot:GROUP_STAFF_UNMASKED"],
            events: {
              "session.started": { on: true, sources: ["page"] },
            },
            templates: {},
            ignorePrivacyMode: true,
          },
        ],
      },
      qqOfficialSecret: clientSecret,
    });
    expect(created.status).toBe(201);
    const machine = created.body.machine;
    const webhookPath = `/integration/qq-bot/${machine.publicId}`;

    const sent: Array<{ url: string; body: any }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "https://api.bot.qq.com/app/getAppAccessToken") {
        return new Response(JSON.stringify({ access_token: "audit-tok", expires_in: "7200" }), { status: 200 });
      }
      if (url.includes("/v2/groups/") && url.endsWith("/info")) {
        return new Response(JSON.stringify({ code: 11253, message: "no perm" }), { status: 403 });
      }
      if (url.includes("/v2/panels")) {
        return new Response(JSON.stringify({ records: [], is_end: true, panel_id: "p_1" }), { status: 200 });
      }
      sent.push({ url, body: init?.body ? JSON.parse(String(init.body)) : null });
      return new Response(JSON.stringify({ id: "msg-ok", timestamp: NOW }), { status: 200 });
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

    // 1. Cross-isolate deduplication: clear in-memory cache between retries — D1 still blocks the duplicate.
    const pingEvent = {
      op: 0,
      id: "evt-dedup-1",
      t: "GROUP_AT_MESSAGE_CREATE",
      d: {
        id: "MSG_DEDUP_1",
        group_openid: "GROUP_OBSERVED_1",
        content: "/list",
        author: { id: "STAFF_OPENID", member_openid: "STAFF_OPENID" },
      },
    };
    expect((await sendSigned(pingEvent)).status).toBe(200);
    const countAfterFirst = sent.length;
    expect(countAfterFirst).toBe(1);
    clearQqSeenEvents(); // simulate a different Worker isolate
    expect((await sendSigned(pingEvent)).status).toBe(200);
    expect(sent.length).toBe(countAfterFirst);

    // 2. Runtime observed group lives in `device_state` (bot/qq_groups), NOT in `device_capabilities.config_json`,
    //    yet is merged into GET /api/v1/merchant/machines.
    const capRowBefore = sqlite
      .query("SELECT config_json FROM device_capabilities WHERE shop_id = 'shop' AND device_id = ? AND capability = 'bot'")
      .get(machine.id) as { config_json: string };
    expect(JSON.parse(capRowBefore.config_json).qqOfficial.knownGroups ?? []).toEqual([]);
    const stateRow = sqlite
      .query("SELECT value_json FROM device_state WHERE shop_id = 'shop' AND device_id = ? AND capability = 'bot' AND key = 'qq_groups'")
      .get(machine.id) as { value_json: string } | null;
    expect(stateRow).not.toBeNull();
    expect(JSON.parse(stateRow!.value_json).groups.some((g: { groupOpenId: string }) => g.groupOpenId === "GROUP_OBSERVED_1")).toBe(true);

    const listed = await call("GET", "/api/v1/merchant/machines?shopId=shop", OWNER);
    const presented = listed.body.machines.find((m: { id: string }) => m.id === machine.id);
    expect(presented.bot.qqOfficial.knownGroups.some((g: { groupOpenId: string }) => g.groupOpenId === "GROUP_OBSERVED_1")).toBe(true);
    expect(presented.botLastUsedAt).toBeTruthy();

    // 3. `/group.name` commits merchant config through `commitConfig`, writing an audited `resource.updated` event.
    const beforeRenameEvents = (
      sqlite.query("SELECT COUNT(*) AS n FROM shop_events WHERE shop_id = 'shop' AND name = 'resource.updated'").get() as { n: number }
    ).n;
    const renameRes = await sendSigned({
      op: 0,
      id: "evt-group-name-1",
      t: "GROUP_AT_MESSAGE_CREATE",
      d: {
        id: "MSG_GROUP_NAME_1",
        group_openid: "GROUP_OBSERVED_1",
        content: "/group.name 一号店大群",
        author: { id: "STAFF_OPENID", member_openid: "STAFF_OPENID" },
      },
    });
    expect(renameRes.status).toBe(200);
    const afterRenameEvents = (
      sqlite.query("SELECT COUNT(*) AS n FROM shop_events WHERE shop_id = 'shop' AND name = 'resource.updated'").get() as { n: number }
    ).n;
    expect(afterRenameEvents).toBe(beforeRenameEvents + 1);
    const capRowAfter = sqlite
      .query("SELECT config_json FROM device_capabilities WHERE shop_id = 'shop' AND device_id = ? AND capability = 'bot'")
      .get(machine.id) as { config_json: string };
    expect(JSON.parse(capRowAfter.config_json).qqOfficial.knownGroups).toEqual([
      { groupOpenId: "GROUP_OBSERVED_1", name: "一号店大群", showAdminCommands: false },
    ]);

    // 4. Privacy mode (`player.privacy`) masks player names unless `ignorePrivacyMode` is true.
    const beforePrivacy = sent.length;
    await deliverQqOfficialAnnouncements(env, "shop", {
      key: "session.started",
      resourceId: "res-1",
      resourceName: "门口二维码",
      player: {
        playerId: "p-dup-1",
        displayName: "同名玩家",
        identities: [{ provider: "qqbot", subject: "SECRET_USER", name: "隐私昵称" }],
        privacyMode: true,
      },
      via: "page",
      values: { plan: "基础方案" },
    });
    const privacyMsgs = sent.slice(beforePrivacy);
    const maskedMsg = privacyMsgs.find((m) => m.url.includes("/GROUP_PRIVACY/"));
    const unmaskedMsg = privacyMsgs.find((m) => m.url.includes("/GROUP_STAFF_UNMASKED/"));
    expect(maskedMsg?.body.markdown.content).not.toContain("同名玩家");
    expect(maskedMsg?.body.markdown.content).not.toContain("隐私昵称");
    expect(maskedMsg?.body.markdown.content).toContain("玩家");
    expect(unmaskedMsg?.body.markdown.content).toContain("隐私昵称 (同名玩家)");

    // 5. Idle reminder & platform maintenance delivery.
    const beforeSys = sent.length;
    await deliverQqOfficialIdleReminders(env, "shop", [
      { reason: "device_idle", at: Date.now() + 5 * 60_000, devices: [{ name: "舞萌1号" }] },
    ]);
    await deliverQqOfficialMaintenance(env, "shop", {
      stage: "ahead",
      minutes: 5,
      expectedMinutes: 10,
    });
    const sysMsgs = sent.slice(beforeSys);
    expect(sysMsgs.some((m) => m.body.markdown.content.includes("舞萌1号"))).toBe(true);
    expect(sysMsgs.some((m) => m.body.markdown.content.includes("维护"))).toBe(true);

    // 6. Staff command targeting an ambiguous display_name refuses with clear guidance instead of picking an arbitrary player.
    const beforeAmbig = sent.length;
    const ambigRes = await sendSigned({
      op: 0,
      id: "evt-ambig-1",
      t: "C2C_MESSAGE_CREATE",
      d: {
        id: "MSG_AMBIG_1",
        content: "/add 同名玩家 10",
        author: { id: "STAFF_OPENID", user_openid: "STAFF_OPENID" },
      },
    });
    expect(ambigRes.status).toBe(200);
    const ambigReplies = sent.slice(beforeAmbig).filter((m) => m.body?.msg_type !== 6);
    expect(ambigReplies.length).toBe(1);
    expect(ambigReplies[0]!.body.markdown.content).toContain("存在多位同名玩家");
    expect(ambigReplies[0]!.body.markdown.content).toContain("p-dup-1");
    expect(ambigReplies[0]!.body.markdown.content).toContain("p-dup-2");
  });
});
