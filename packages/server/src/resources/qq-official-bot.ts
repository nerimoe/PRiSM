/**
 * QQ Official Bot Webhook adapter (HTTP callback + OpenAPI v2, zero WebSocket / DO).
 *
 * Implements Tencent QQ Bot Open Platform Webhook v2:
 * - Ed25519 callback URL validation (op=13) and incoming request signature verification
 *   (`X-Signature-Ed25519`, `X-Signature-Timestamp`).
 * - Access token acquisition & in-isolate caching (`POST https://api.bot.qq.com/app/getAppAccessToken`).
 * - Group (`GROUP_AT_MESSAGE_CREATE` / `GROUP_MESSAGE_CREATE`) and C2C (`C2C_MESSAGE_CREATE`)
 *   event parsing, deduplication, PRiSM command execution (`judgeBotCommand`), and passive replies.
 * - Proactive announcement delivery directly over HTTPS OpenAPI without touching `ShopHub` DO.
 */
import { createPrivateKey, createPublicKey, sign as cryptoSign, verify as cryptoVerify, type KeyObject } from "node:crypto";
import type { D1DatabaseLike } from "@prism/adapter-d1";
import {
  BOT_COMMAND_CATALOG,
  DEFAULT_IDENTITY_NAME_KEY,
  DEFAULT_QQ_QUICK_ACTIONS,
  QQ_QUICK_ACTION_CATALOG,
  announcementDeliveries,
  botCommandDisplayLabel,
  botCommandPanelDesc,
  botMessage,
  groupIdentityNameKey,
  maskBotMessagePlayers,
  resolveBotCommand,
  resolveIdentityDisplayName,
  type BotCommandAliasMap,
  type BotMessage,
  type BotReplyAction,
  type IdentityDisplayNameEntry,
  type QqQuickActionId,
} from "@prism/core";
import type { Env } from "../bindings.js";
import { decryptSecret } from "../crypto.js";
import type { ChatIdentity } from "../durable-objects/shop-hub-bot.js";
import { fromOrigin } from "../events/event-origin.js";
import { withOrigin, type FactOrigin } from "../events/shop-facts.js";
import { logger } from "../log.js";
import { getOrCreateShopDependencies, readTenantShop, tenantShop } from "../middleware/tenant.js";
import { botConfigView, type BotResource } from "./bot.js";
import { botCommandRecord, botCommands, judgeBotCommand, type BotCommandOutcome, type StaffPlayerRef } from "./bot-commands.js";
import { capabilities, type QqOfficialBotConfig } from "./capabilities/catalog.js";
import { createRuntimeBus } from "./capabilities/runtime.js";
import { recordChatNames } from "./player-names.js";
import { announcementMessage, type Announcement } from "./shop-events.js";

const log = logger("qq-bot");

export const QQ_BOT_PROVIDER = "qqbot";
export const QQ_BOT_API_ORIGIN = "https://api.bot.qq.com";
export const QQ_BOT_SANDBOX_API_ORIGIN = "https://sandbox.api.sgroup.qq.com";
export const QQ_BOT_TOKEN_URL = "https://api.bot.qq.com/app/getAppAccessToken";

/** ASN.1 DER prefix for a 32-byte raw Ed25519 PKCS#8 private key (RFC 8410). */
const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

/** Refresh access_token when remaining TTL is at or below 60 seconds (per official QQ Bot docs). */
const TOKEN_REFRESH_BUFFER_MS = 60_000;

/** Event deduplication window for webhook retries (5 minutes). */
const EVENT_DEDUP_TTL_MS = 5 * 60_000;
const EVENT_DEDUP_MAX_ENTRIES = 1000;

/* ----------------------------- Ed25519 crypto ----------------------------- */

/** Derive the 32-byte Ed25519 seed from a QQ Bot secret by repeating until >= 32 bytes. */
export function deriveQqEd25519Seed(botSecret: string): Uint8Array {
  if (!botSecret) throw new Error("QQ Bot secret must not be empty");
  let seed = botSecret;
  while (Buffer.byteLength(seed, "utf8") < 32) {
    seed = seed.repeat(2);
  }
  return new Uint8Array(Buffer.from(seed, "utf8").subarray(0, 32));
}

function ed25519KeyPair(botSecret: string): { privateKey: KeyObject; publicKey: KeyObject } {
  const seed = deriveQqEd25519Seed(botSecret);
  const pkcs8 = Buffer.concat([ED25519_PKCS8_PREFIX, seed]);
  const privateKey = createPrivateKey({ key: pkcs8, format: "der", type: "pkcs8" });
  const publicKey = createPublicKey(privateKey);
  return { privateKey, publicKey };
}

/**
 * Sign a QQ Bot webhook callback validation challenge (`op = 13`).
 * Message signed is UTF-8 `event_ts + plain_token`, returned as lowercase hex.
 */
export function signQqValidation(
  botSecret: string,
  eventTs: string,
  plainToken: string,
): { plain_token: string; signature: string } {
  const { privateKey } = ed25519KeyPair(botSecret);
  const message = Buffer.from(`${eventTs}${plainToken}`, "utf8");
  const signature = cryptoSign(null, message, privateKey).toString("hex");
  return { plain_token: plainToken, signature };
}

function decodeHexBytes(hex: string): Buffer | null {
  const clean = hex.trim();
  if (!clean || clean.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(clean)) return null;
  return Buffer.from(clean, "hex");
}

/**
 * Verify an incoming QQ Bot webhook request's `X-Signature-Ed25519` header against
 * `X-Signature-Timestamp` + raw HTTP request body bytes.
 */
export function verifyQqWebhookSignature(
  botSecret: string,
  timestamp: string | null | undefined,
  rawBody: Uint8Array | string,
  signatureHex: string | null | undefined,
): boolean {
  if (!botSecret || !timestamp || !signatureHex) return false;
  const sig = decodeHexBytes(signatureHex);
  // Tencent's official reference checks 64-byte signature length and top 3 bits of byte 63 == 0.
  if (!sig || sig.length !== 64 || (sig[63]! & 224) !== 0) return false;
  try {
    const { publicKey } = ed25519KeyPair(botSecret);
    const bodyBytes = typeof rawBody === "string" ? Buffer.from(rawBody, "utf8") : Buffer.from(rawBody);
    const message = Buffer.concat([Buffer.from(timestamp, "utf8"), bodyBytes]);
    return cryptoVerify(null, message, publicKey, sig);
  } catch {
    return false;
  }
}

/* ----------------------------- OpenAPI client ----------------------------- */

type CachedToken = { accessToken: string; expiresAt: number };
const tokenCache = new Map<string, CachedToken>();

/** Clear in-isolate access_token cache (for tests). */
export function clearQqTokenCache(): void {
  tokenCache.clear();
}

export class QqBotApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly code?: number,
    public readonly traceId?: string,
  ) {
    super(message);
    this.name = "QqBotApiError";
  }
}

export type QqMarkdownPayload = {
  content: string;
  force_verify_image_resource?: boolean;
};

export type QqKeyboardButton = {
  id?: string;
  render_data: {
    label: string;
    visited_label: string;
    /** 0: grey outline, 1: blue outline, 3: white bg + red text, 4: blue bg + white text. */
    style: 0 | 1 | 3 | 4;
  };
  action: {
    /** 0: link/scheme, 1: callback (INTERACTION_CREATE), 2: command insert/send. */
    type: 0 | 1 | 2;
    permission: {
      /** 0: specify users, 1: admins only, 2: everyone, 3: specify roles (guild only). */
      type: 0 | 1 | 2 | 3;
      specify_user_ids?: string[];
      specify_role_ids?: string[];
    };
    data: string;
    unsupport_tips?: string;
    enter?: boolean;
    reply?: boolean;
    anchor?: number;
    modal?: {
      content: string;
      confirm_text?: string;
      cancel_text?: string;
    };
  };
  group_id?: string;
};

export type QqKeyboardRow = {
  buttons: QqKeyboardButton[];
};

export type QqKeyboardPayload =
  | { id: string }
  | { content: { rows: QqKeyboardRow[] } };

export type QqMediaPayload = {
  file_info: string;
};

export type QqInputNotifyPayload = {
  input_type: 1;
  input_second?: number;
};

export type QqCardPayload = {
  type: "tuwen";
  content: {
    title: string;
    description: string;
    url: string;
    pic_url: string;
  };
};

export type QqSendMessageInput = {
  msgType?: 0 | 2 | 6 | 7 | 8;
  content?: string;
  markdown?: QqMarkdownPayload;
  keyboard?: QqKeyboardPayload;
  media?: QqMediaPayload;
  inputNotify?: QqInputNotifyPayload;
  card?: QqCardPayload;
  msgId?: string;
  msgSeq?: number;
  eventId?: string;
  /** C2C wakeup message flag (mutually exclusive with msgId / eventId). */
  isWakeup?: boolean;
};

export type QqRichMessageInput = {
  text: string;
  markdown: string;
  keyboard?: QqKeyboardPayload;
  msgId?: string;
  eventId?: string;
  nextSeq?: () => number;
  isWakeup?: boolean;
};

export type QqUploadFileInput = {
  /** 1: image (png/jpg), 2: video (mp4), 3: voice (silk), 4: file. */
  fileType: 1 | 2 | 3 | 4;
  url?: string;
  fileData?: string;
  fileName?: string;
  srvSendMsg?: boolean;
};

export type QqUploadFileResult = {
  file_uuid?: string;
  file_info: string;
  ttl?: number;
  id?: string;
};

export type QqSendMessageResult = {
  id?: string;
  timestamp?: string;
};

export type QqPanelScope = "c2c" | "group" | "channel" | "dm";

export type QqPanelItem = {
  type: "command" | "link";
  name: string;
  desc?: string;
  only_admin?: boolean;
  link?: string;
};

export type QqPanelConfig = {
  items: QqPanelItem[];
  remark?: string;
  version?: number;
};

export type QqPanelRecord = {
  panel_id: string;
  scope: QqPanelScope;
  target_type: "all" | "specific";
  panel: QqPanelConfig;
  version?: number;
  user_openids?: string[];
  group_openids?: string[];
};

export type QqGroupInfo = {
  group_openid?: string;
  group_name?: string;
  group_member_num?: number;
};

export type QqPanelTier =
  | "group_uninitialized"
  | "group_player"
  | "group_admin"
  | "c2c_unbound"
  | "c2c_player"
  | "c2c_staff";

export type QqPanelSyncEntry = {
  scope: QqPanelScope;
  targetType: "all" | "specific";
  tier: QqPanelTier;
  panelId: string;
  action: "created" | "updated" | "deleted";
  targetCount?: number;
};

export const PRISM_QQ_PANEL_REMARK = "PRiSM 指令面板";

export const PRISM_QQ_PANEL_REMARKS: Record<QqPanelTier, string> = {
  group_uninitialized: "PRiSM 群聊指令（待初始化）",
  group_player: "PRiSM 群聊指令（玩家）",
  group_admin: "PRiSM 群聊指令（含管理）",
  c2c_unbound: "PRiSM 私聊指令（未绑定）",
  c2c_player: "PRiSM 私聊指令（玩家）",
  c2c_staff: "PRiSM 私聊指令（店员）",
};

type QqFetchFn = (
  input: Parameters<typeof globalThis.fetch>[0],
  init?: Parameters<typeof globalThis.fetch>[1],
) => Promise<Response>;

export type QqOpenApiOptions = {
  appId: string;
  clientSecret: string;
  sandbox?: boolean;
  fetch?: QqFetchFn;
  now?: () => number;
};

export class QqBotOpenApiClient {
  private readonly apiOrigin: string;
  private readonly fetchImpl: QqFetchFn;
  private readonly now: () => number;

  constructor(private readonly options: QqOpenApiOptions) {
    this.apiOrigin = options.sandbox ? QQ_BOT_SANDBOX_API_ORIGIN : QQ_BOT_API_ORIGIN;
    // Wrap `globalThis.fetch` so calling `this.fetchImpl(...)` in Cloudflare Workers
    // does not bind `this` to the client instance (which throws `Illegal invocation`).
    this.fetchImpl = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
    this.now = options.now ?? (() => Date.now());
  }

  /** Fetch or reuse a cached `access_token` for this `appId`. */
  async getAccessToken(): Promise<string> {
    const cacheKey = `${this.options.appId}:${this.options.clientSecret.slice(0, 8)}`;
    const now = this.now();
    const cached = tokenCache.get(cacheKey);
    if (cached && cached.expiresAt - now > TOKEN_REFRESH_BUFFER_MS) {
      return cached.accessToken;
    }

    const response = await this.fetchImpl(QQ_BOT_TOKEN_URL, {
      method: "POST",
      headers: { "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify({
        appId: this.options.appId,
        clientSecret: this.options.clientSecret,
      }),
    });
    const data = (await response.json().catch(() => null)) as
      | { access_token?: string; expires_in?: number | string; code?: number; message?: string }
      | null;

    // Official QQ Bot docs: business errors may still return HTTP 200 with a non-zero `code`.
    if (!response.ok || (data?.code !== undefined && data.code !== 0) || !data?.access_token) {
      throw new QqBotApiError(
        data?.message || `Failed to obtain QQ Bot access_token (HTTP ${response.status})`,
        response.status,
        data?.code,
      );
    }

    const expiresInSec = Math.max(60, Number(data.expires_in) || 7200);
    tokenCache.set(cacheKey, {
      accessToken: data.access_token,
      expiresAt: now + expiresInSec * 1000,
    });
    return data.access_token;
  }

  private async postMessage(path: string, input: QqSendMessageInput): Promise<QqSendMessageResult> {
    const token = await this.getAccessToken();
    const msgType =
      input.msgType ??
      (input.inputNotify ? 6 : input.media ? 7 : input.card ? 8 : input.markdown ? 2 : 0);

    const body: Record<string, unknown> = {
      msg_type: msgType,
    };

    if (msgType === 2) {
      // Official QQ Bot docs: when `markdown` is set, `content` must be omitted/empty.
      body.markdown = input.markdown;
      if (input.keyboard) body.keyboard = input.keyboard;
    } else if (msgType === 6) {
      body.input_notify = input.inputNotify ?? { input_type: 1, input_second: 15 };
    } else if (msgType === 7) {
      body.media = input.media;
    } else if (msgType === 8) {
      body.card = input.card;
    } else {
      body.content = input.content ?? "";
      if (input.keyboard) body.keyboard = input.keyboard;
    }

    if (input.isWakeup) {
      body.is_wakeup = true;
    } else if (input.msgId) {
      body.msg_id = input.msgId;
      body.msg_seq = input.msgSeq ?? 1;
    } else if (input.eventId) {
      body.event_id = input.eventId;
      body.msg_seq = input.msgSeq ?? 1;
    }

    const response = await this.fetchImpl(`${this.apiOrigin}${path}`, {
      method: "POST",
      headers: {
        authorization: `QQBot ${token}`,
        "content-type": "application/json; charset=utf-8",
      },
      body: JSON.stringify(body),
    });

    const data = (await response.json().catch(() => null)) as
      | { id?: string; timestamp?: string; err_code?: number; code?: number; message?: string; trace_id?: string }
      | null;
    const errCode = data?.err_code ?? data?.code;
    if (!response.ok || (errCode !== undefined && errCode !== 0)) {
      throw new QqBotApiError(
        data?.message || `QQ Bot OpenAPI request failed (HTTP ${response.status})`,
        response.status,
        errCode,
        data?.trace_id ?? response.headers.get("x-tps-trace-id") ?? undefined,
      );
    }
    return { id: data?.id, timestamp: data?.timestamp };
  }

  /**
   * Send a rich Markdown + optional Keyboard message with automatic graceful degradation:
   * 1. Custom Markdown + Keyboard (if keyboard provided)
   * 2. Custom Markdown only (if custom keyboard is rejected e.g. missing beta permission)
   * 3. Plain text `msg_type = 0` (if Markdown is rejected)
   */
  private async sendRichMessage(path: string, input: QqRichMessageInput): Promise<QqSendMessageResult> {
    const seq = () => (input.nextSeq ? input.nextSeq() : 1);
    const passive = input.isWakeup
      ? { isWakeup: true as const }
      : input.msgId
        ? { msgId: input.msgId }
        : input.eventId
          ? { eventId: input.eventId }
          : {};

    if (input.keyboard) {
      try {
        return await this.postMessage(path, {
          msgType: 2,
          markdown: { content: input.markdown },
          keyboard: input.keyboard,
          ...passive,
          ...(input.msgId || input.eventId ? { msgSeq: seq() } : {}),
        });
      } catch (error) {
        if (!(error instanceof QqBotApiError)) throw error;
        log.warn("QQ Bot markdown+keyboard send failed; falling back to markdown without keyboard", {
          event: "qq_bot_keyboard_fallback",
          path,
          status: error.status,
          code: error.code,
          reason: error.message,
        });
      }
    }

    try {
      return await this.postMessage(path, {
        msgType: 2,
        markdown: { content: input.markdown },
        ...passive,
        ...(input.msgId || input.eventId ? { msgSeq: seq() } : {}),
      });
    } catch (error) {
      if (!(error instanceof QqBotApiError)) throw error;
      // If Markdown contains external links and QQ rejects (e.g. URL_NOT_ALLOWED before domain whitelisting),
      // strip external links and retry Markdown once before degrading to plain text.
      const stripped = stripQqExternalMarkdownLinks(input.markdown);
      if (stripped !== input.markdown) {
        try {
          return await this.postMessage(path, {
            msgType: 2,
            markdown: { content: stripped },
            ...passive,
            ...(input.msgId || input.eventId ? { msgSeq: seq() } : {}),
          });
        } catch (retryError) {
          if (!(retryError instanceof QqBotApiError)) throw retryError;
        }
      }
      log.warn("QQ Bot markdown send failed; falling back to plain text", {
        event: "qq_bot_markdown_fallback",
        path,
        status: error.status,
        code: error.code,
        reason: error.message,
      });
    }

    return this.postMessage(path, {
      msgType: 0,
      content: input.text,
      ...passive,
      ...(input.msgId || input.eventId ? { msgSeq: seq() } : {}),
    });
  }

  /** Send a group message (`POST /v2/groups/{group_openid}/messages`). */
  async sendGroupMessage(groupOpenId: string, input: QqSendMessageInput): Promise<QqSendMessageResult> {
    return this.postMessage(`/v2/groups/${encodeURIComponent(groupOpenId)}/messages`, input);
  }

  /** Send a C2C private message (`POST /v2/users/{user_openid}/messages`). */
  async sendPrivateMessage(userOpenId: string, input: QqSendMessageInput): Promise<QqSendMessageResult> {
    return this.postMessage(`/v2/users/${encodeURIComponent(userOpenId)}/messages`, input);
  }

  /** Send a rich group message (Markdown + optional Keyboard) with automatic fallback. */
  async sendRichGroupMessage(groupOpenId: string, input: QqRichMessageInput): Promise<QqSendMessageResult> {
    return this.sendRichMessage(`/v2/groups/${encodeURIComponent(groupOpenId)}/messages`, input);
  }

  /** Send a rich C2C private message (Markdown + optional Keyboard) with automatic fallback. */
  async sendRichPrivateMessage(userOpenId: string, input: QqRichMessageInput): Promise<QqSendMessageResult> {
    return this.sendRichMessage(`/v2/users/${encodeURIComponent(userOpenId)}/messages`, input);
  }

  /** Send C2C "typing" indicator (`msg_type = 6`, `input_notify`). */
  async sendPrivateInputNotify(
    userOpenId: string,
    input: { msgId?: string; eventId?: string; msgSeq?: number; inputSecond?: number } = {},
  ): Promise<QqSendMessageResult> {
    return this.postMessage(`/v2/users/${encodeURIComponent(userOpenId)}/messages`, {
      msgType: 6,
      inputNotify: { input_type: 1, input_second: Math.min(60, Math.max(1, input.inputSecond ?? 15)) },
      msgId: input.msgId,
      eventId: input.eventId,
      msgSeq: input.msgSeq,
    });
  }

  /**
   * Acknowledge an `INTERACTION_CREATE` callback button event (`PUT /interactions/{interaction_id}`).
   * Must be called within 3 seconds so the client button stops spinning.
   * Code: 0=ok, 1=failed, 2=rate limited, 3=duplicate, 4=no permission, 5=admin only.
   */
  async respondInteraction(
    interactionId: string,
    code: 0 | 1 | 2 | 3 | 4 | 5 = 0,
  ): Promise<void> {
    const cleanId = interactionId.replace(/^INTERACTION_CREATE:/, "").trim();
    if (!cleanId) return;
    await this.requestJson<Record<string, unknown>>(
      "PUT",
      `/interactions/${encodeURIComponent(cleanId)}`,
      { code },
    );
  }

  /** Upload rich media to a group (`POST /v2/groups/{group_openid}/files`). */
  async uploadGroupFile(groupOpenId: string, input: QqUploadFileInput): Promise<QqUploadFileResult> {
    return this.requestJson<QqUploadFileResult>(
      "POST",
      `/v2/groups/${encodeURIComponent(groupOpenId)}/files`,
      {
        file_type: input.fileType,
        srv_send_msg: input.srvSendMsg ?? false,
        ...(input.url ? { url: input.url } : {}),
        ...(input.fileData ? { file_data: input.fileData } : {}),
        ...(input.fileName ? { file_name: input.fileName } : {}),
      },
    );
  }

  /** Upload rich media to a C2C user (`POST /v2/users/{user_openid}/files`). */
  async uploadPrivateFile(userOpenId: string, input: QqUploadFileInput): Promise<QqUploadFileResult> {
    return this.requestJson<QqUploadFileResult>(
      "POST",
      `/v2/users/${encodeURIComponent(userOpenId)}/files`,
      {
        file_type: input.fileType,
        srv_send_msg: input.srvSendMsg ?? false,
        ...(input.url ? { url: input.url } : {}),
        ...(input.fileData ? { file_data: input.fileData } : {}),
        ...(input.fileName ? { file_name: input.fileName } : {}),
      },
    );
  }

  /**
   * Send to a PRiSM bot destination string:
   * - `qqbot:private:<user_openid>` -> C2C message
   * - `qqbot:group:<group_openid>` or `qqbot:<group_openid>` -> Group message
   */
  async sendToDestination(
    destination: string,
    input: QqSendMessageInput,
  ): Promise<QqSendMessageResult | null> {
    const parsed = parseQqDestination(destination);
    if (!parsed) return null;
    if (parsed.kind === "private") {
      return this.sendPrivateMessage(parsed.openId, input);
    }
    return this.sendGroupMessage(parsed.openId, input);
  }

  /** Send a rich Markdown + optional Keyboard message to a PRiSM bot destination with fallback. */
  async sendRichToDestination(
    destination: string,
    input: QqRichMessageInput,
  ): Promise<QqSendMessageResult | null> {
    const parsed = parseQqDestination(destination);
    if (!parsed) return null;
    if (parsed.kind === "private") {
      return this.sendRichPrivateMessage(parsed.openId, input);
    }
    return this.sendRichGroupMessage(parsed.openId, input);
  }

  private async requestJson<T>(method: "GET" | "POST" | "PUT" | "DELETE", path: string, body?: unknown): Promise<T> {
    const token = await this.getAccessToken();
    const response = await this.fetchImpl(`${this.apiOrigin}${path}`, {
      method,
      headers: {
        authorization: `QQBot ${token}`,
        ...(body !== undefined ? { "content-type": "application/json; charset=utf-8" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const data = (await response.json().catch(() => null)) as
      | (Record<string, unknown> & { err_code?: number; code?: number; message?: string; trace_id?: string })
      | null;
    const errCode = data?.err_code ?? data?.code;
    if (!response.ok || (errCode !== undefined && errCode !== 0)) {
      throw new QqBotApiError(
        data?.message || `QQ Bot OpenAPI ${method} ${path} failed (HTTP ${response.status})`,
        response.status,
        errCode,
        data?.trace_id ?? response.headers.get("x-tps-trace-id") ?? undefined,
      );
    }
    return (data ?? {}) as T;
  }

  /**
   * Fetch basic group info (`GET /v2/groups/{group_openid}/info`).
   * Note: QQ Open Platform restricts this endpoint to whitelisted bots (returns error code `11253`
   * otherwise), so permission/API failures return `null` silently.
   */
  async getGroupInfo(groupOpenId: string): Promise<QqGroupInfo | null> {
    try {
      return await this.requestJson<QqGroupInfo>(
        "GET",
        `/v2/groups/${encodeURIComponent(groupOpenId)}/info`,
      );
    } catch {
      return null;
    }
  }

  /** List command panels for a scope (`GET /v2/panels?scope=...`). */
  async listCommandPanels(scope: QqPanelScope, limit = 50): Promise<QqPanelRecord[]> {
    const data = await this.requestJson<{ records?: QqPanelRecord[] }>(
      "GET",
      `/v2/panels?scope=${encodeURIComponent(scope)}&limit=${limit}`,
    );
    return Array.isArray(data.records) ? data.records : [];
  }

  /** Fetch a single command panel including its `user_openids` / `group_openids` (`GET /v2/panels/{panel_id}`). */
  async getCommandPanel(panelId: string): Promise<QqPanelRecord> {
    return this.requestJson<QqPanelRecord>("GET", `/v2/panels/${encodeURIComponent(panelId)}`);
  }

  /** Create a command panel (`POST /v2/panels`). */
  async createCommandPanel(input: {
    scope: QqPanelScope;
    target_type?: "all" | "specific";
    user_openids?: string[];
    group_openids?: string[];
    panel: QqPanelConfig;
  }): Promise<{ panel_id: string }> {
    const body: Record<string, unknown> = {
      scope: input.scope,
      target_type: input.target_type ?? "all",
      panel: input.panel,
    };
    if (input.user_openids?.length) body.user_openids = input.user_openids;
    if (input.group_openids?.length) body.group_openids = input.group_openids;
    return this.requestJson<{ panel_id: string }>("POST", "/v2/panels", body);
  }

  /** Update an existing command panel (`PUT /v2/panels/{panel_id}`). */
  async updateCommandPanel(panelId: string, panel: QqPanelConfig): Promise<{ version?: number }> {
    return this.requestJson<{ version?: number }>("PUT", `/v2/panels/${encodeURIComponent(panelId)}`, { panel });
  }

  /** Add or remove target users/groups for a `specific` panel (`PUT /v2/panels/{panel_id}/target`). */
  async updateCommandPanelTargets(
    panelId: string,
    input: { op: "add" | "del"; user_openids?: string[]; group_openids?: string[] },
  ): Promise<void> {
    const body: Record<string, unknown> = { op: input.op };
    if (input.user_openids?.length) body.user_openids = input.user_openids;
    if (input.group_openids?.length) body.group_openids = input.group_openids;
    await this.requestJson<Record<string, unknown>>(
      "PUT",
      `/v2/panels/${encodeURIComponent(panelId)}/target`,
      body,
    );
  }

  /** Delete an existing command panel (`DELETE /v2/panels/{panel_id}`). */
  async deleteCommandPanel(panelId: string): Promise<void> {
    await this.requestJson<Record<string, unknown>>("DELETE", `/v2/panels/${encodeURIComponent(panelId)}`);
  }
}

/** Commands allowed for non-staff users in QQ C2C private chat (strictly read-only queries; `/bind` & write ops require group chat). */
export const QQ_C2C_QUERY_ONLY_COMMANDS = new Set([
  "billing",
  "wallet",
  "items",
  "history",
  "list",
  "show",
  "table.list",
  "麻将列表",
  "桌游列表",
]);

const C2C_UNBOUND_PANEL_COMMAND_IDS = new Set(["list", "show", "table.list"]);
const C2C_PLAYER_QUERY_PANEL_COMMAND_IDS = new Set([
  "billing",
  "wallet",
  "items",
  "history",
  "list",
  "show",
  "table.list",
]);
const ADMIN_PANEL_PRIORITY_ORDER: readonly string[] = [
  "add",
  "addx",
  "del",
  "overwrite",
  "events",
  "login",
  "logout",
  "billing",
  "wallet",
  "list",
  "show",
  "on",
  "off",
  "keep",
  "coin",
  "scan",
  "lock",
  "items",
  "history",
  "table.list",
  "bind",
  "table.join",
  "table.leave",
  "redeem",
];

function stripQqExternalMarkdownLinks(markdown: string): string {
  return markdown
    .replace(/\s*·?\s*\[(?:后台|打开后台|打开店铺网页|打开商家后台)\]\(https?:\/\/[^)]+\)/g, "")
    .replace(/\[([^\]]+)\]\(https?:\/\/[^)]+\)/g, "$1")
    .trim();
}

function isHttpsUrl(url?: string | null): url is string {
  return typeof url === "string" && /^https:\/\/\S+/i.test(url.trim());
}

/**
 * Build PRiSM command panel items (<= 20 items) for a target audience.
 * Never sets `only_admin` on QQ panel items; authorization is enforced by PRiSM backend.
 */
export function buildPrismQqPanelItems(
  options: {
    audience?: "group_init" | "unbound" | "c2c_player" | "player" | "admin";
    includeBind?: boolean;
    playerCommands?: "all" | "readonly";
    powerOffStaffOnly?: boolean;
    commandAliases?: BotCommandAliasMap | null;
    linkItem?: { name: string; desc: string; url: string } | null;
  } = {},
): QqPanelItem[] {
  const audience = options.audience ?? "player";
  const includeBind = options.includeBind ?? true;
  const readonly = options.playerCommands === "readonly";
  const offStaffOnly = readonly || !!options.powerOffStaffOnly;
  const hasLink = !!options.linkItem && isHttpsUrl(options.linkItem.url);
  const maxCmdItems = hasLink ? 19 : 20;

  let entries = [...BOT_COMMAND_CATALOG];
  if (audience === "group_init") {
    entries = entries.filter((entry) => entry.id === "group.name");
  } else if (audience === "unbound") {
    entries = entries.filter((entry) => C2C_UNBOUND_PANEL_COMMAND_IDS.has(entry.id));
  } else if (audience === "c2c_player") {
    entries = entries.filter((entry) => C2C_PLAYER_QUERY_PANEL_COMMAND_IDS.has(entry.id));
  } else if (audience === "player") {
    entries = entries.filter((entry) => {
      if (!entry.panel) return false;
      if (!includeBind && entry.id === "bind") return false;
      if (readonly && entry.requiresEffect) return false;
      if (offStaffOnly && entry.powerOff) return false;
      return true;
    });
  } else {
    // Admin / staff panel: prioritize staff commands + `/events` + core operational commands within QQ's 20-item limit.
    const byId = new Map(entries.map((entry) => [entry.id as string, entry]));
    entries = ADMIN_PANEL_PRIORITY_ORDER
      .filter((id) => includeBind || id !== "bind")
      .map((id) => byId.get(id))
      .filter((entry): entry is (typeof BOT_COMMAND_CATALOG)[number] => !!entry);
  }

  const items: QqPanelItem[] = entries.slice(0, maxCmdItems).map((entry) => {
    const label = botCommandDisplayLabel(entry.id, options.commandAliases).slice(0, 12);
    return {
      type: "command" as const,
      name: `/${label}`,
      desc: botCommandPanelDesc(entry),
    };
  });

  if (hasLink && options.linkItem) {
    items.push({
      type: "link",
      name: options.linkItem.name.slice(0, 14),
      desc: options.linkItem.desc.slice(0, 30),
      link: options.linkItem.url.trim(),
    });
  }
  return items;
}

const QQ_PANEL_TARGET_BATCH_SIZE = 20;
const QQ_PANEL_MAX_TARGETS = 1000;

function uniqueOpenIds(ids?: readonly string[]): string[] {
  if (!ids?.length) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of ids) {
    const id = raw.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    if (out.length >= QQ_PANEL_MAX_TARGETS) break;
  }
  return out;
}

function chunkList<T>(items: readonly T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

async function syncSpecificQqPanel(
  client: QqBotOpenApiClient,
  existingPanels: readonly QqPanelRecord[],
  options: {
    scope: "c2c" | "group";
    tier: QqPanelTier;
    remark: string;
    items: QqPanelItem[];
    targetIds: readonly string[];
  },
): Promise<QqPanelSyncEntry | null> {
  const { scope, tier, remark, items } = options;
  const desired = uniqueOpenIds(options.targetIds);
  const existing = existingPanels.find(
    (record) => record.target_type === "specific" && record.panel?.remark === remark,
  );

  if (desired.length === 0) {
    if (existing?.panel_id) {
      await client.deleteCommandPanel(existing.panel_id);
      return { scope, targetType: "specific", tier, panelId: existing.panel_id, action: "deleted", targetCount: 0 };
    }
    return null;
  }

  const targetField = scope === "c2c" ? "user_openids" : "group_openids";
  const panel: QqPanelConfig = { items, remark };

  if (existing?.panel_id) {
    await client.updateCommandPanel(existing.panel_id, panel);
    const detail = await client.getCommandPanel(existing.panel_id);
    const current = uniqueOpenIds(scope === "c2c" ? detail.user_openids : detail.group_openids);
    const currentSet = new Set(current);
    const desiredSet = new Set(desired);
    const toAdd = desired.filter((id) => !currentSet.has(id));
    const toDel = current.filter((id) => !desiredSet.has(id));
    for (const batch of chunkList(toAdd, QQ_PANEL_TARGET_BATCH_SIZE)) {
      await client.updateCommandPanelTargets(existing.panel_id, { op: "add", [targetField]: batch });
    }
    for (const batch of chunkList(toDel, QQ_PANEL_TARGET_BATCH_SIZE)) {
      await client.updateCommandPanelTargets(existing.panel_id, { op: "del", [targetField]: batch });
    }
    return {
      scope,
      targetType: "specific",
      tier,
      panelId: existing.panel_id,
      action: "updated",
      targetCount: desired.length,
    };
  }

  const firstBatch = desired.slice(0, QQ_PANEL_TARGET_BATCH_SIZE);
  const created = await client.createCommandPanel({
    scope,
    target_type: "specific",
    [targetField]: firstBatch,
    panel,
  });
  for (const batch of chunkList(desired.slice(QQ_PANEL_TARGET_BATCH_SIZE), QQ_PANEL_TARGET_BATCH_SIZE)) {
    await client.updateCommandPanelTargets(created.panel_id, { op: "add", [targetField]: batch });
  }
  return {
    scope,
    targetType: "specific",
    tier,
    panelId: created.panel_id,
    action: "created",
    targetCount: desired.length,
  };
}

/**
 * Sync PRiSM commands to QQ Official Bot command panels (`/v2/panels`) with 6-tier granularity:
 * - `group`:
 *   - global (`all`): unnamed/uninitialized groups -> only `/group.name`
 *   - specific (`playerGroupOpenIds`): named non-admin groups -> player commands (hides writes in readonly) + shop web link
 *   - specific (`adminGroupOpenIds`): named admin groups -> staff + core commands + merchant dashboard link
 * - `c2c`:
 *   - global (`all`): unbound users -> public read-only queries (`list`, `show`, `table.list`) + shop web link (no `/bind`)
 *   - specific (`c2cPlayerOpenIds`): bound non-staff players -> strictly read-only query commands + shop web link
 *   - specific (`c2cStaffOpenIds`): bound shop staff/owners -> full staff + core commands + merchant dashboard link
 */
export async function syncQqBotCommandPanels(
  client: QqBotOpenApiClient,
  options: {
    playerCommands?: "all" | "readonly";
    staffCommands?: boolean;
    powerOffStaffOnly?: boolean;
    commandAliases?: BotCommandAliasMap | null;
    scopes?: readonly QqPanelScope[];
    playerGroupOpenIds?: readonly string[];
    adminGroupOpenIds?: readonly string[];
    c2cPlayerOpenIds?: readonly string[];
    c2cStaffOpenIds?: readonly string[];
    shopWebUrl?: string | null;
    merchantWebUrl?: string | null;
  } = {},
): Promise<QqPanelSyncEntry[]> {
  const scopes = options.scopes ?? (["c2c", "group"] as const);
  const staffEnabled = options.staffCommands !== false;
  const shopLink = isHttpsUrl(options.shopWebUrl)
    ? { name: "打开店铺网页", desc: "在网页自助入场、控机与查账", url: options.shopWebUrl.trim() }
    : null;
  const merchantLink = isHttpsUrl(options.merchantWebUrl)
    ? { name: "打开商家后台", desc: "前往 PRiSM 网页管理玩家与账单", url: options.merchantWebUrl.trim() }
    : null;
  const results: QqPanelSyncEntry[] = [];

  for (const scope of scopes) {
    const existing = await client.listCommandPanels(scope);

    if (scope === "group") {
      const initPanel: QqPanelConfig = {
        items: buildPrismQqPanelItems({
          audience: "group_init",
          commandAliases: options.commandAliases,
        }),
        remark: PRISM_QQ_PANEL_REMARKS.group_uninitialized,
      };
      const globalTarget =
        existing.find(
          (record) =>
            record.target_type === "all" &&
            (record.panel?.remark === PRISM_QQ_PANEL_REMARKS.group_uninitialized ||
              record.panel?.remark === PRISM_QQ_PANEL_REMARKS.group_player ||
              record.panel?.remark === PRISM_QQ_PANEL_REMARK),
        ) ?? existing.find((record) => record.target_type === "all");

      if (globalTarget?.panel_id) {
        await client.updateCommandPanel(globalTarget.panel_id, initPanel);
        results.push({
          scope: "group",
          targetType: "all",
          tier: "group_uninitialized",
          panelId: globalTarget.panel_id,
          action: "updated",
        });
      } else {
        const created = await client.createCommandPanel({ scope: "group", target_type: "all", panel: initPanel });
        results.push({
          scope: "group",
          targetType: "all",
          tier: "group_uninitialized",
          panelId: created.panel_id,
          action: "created",
        });
      }

      const adminGroupIds = staffEnabled ? uniqueOpenIds(options.adminGroupOpenIds) : [];
      const adminGroupSet = new Set(adminGroupIds);
      const rawPlayerGroupIds = staffEnabled
        ? (options.playerGroupOpenIds ?? [])
        : [...(options.playerGroupOpenIds ?? []), ...(options.adminGroupOpenIds ?? [])];
      const playerGroupIds = uniqueOpenIds(rawPlayerGroupIds).filter((id) => !adminGroupSet.has(id));

      const playerGroupEntry = await syncSpecificQqPanel(client, existing, {
        scope: "group",
        tier: "group_player",
        remark: PRISM_QQ_PANEL_REMARKS.group_player,
        items: buildPrismQqPanelItems({
          audience: "player",
          includeBind: true,
          playerCommands: options.playerCommands,
          powerOffStaffOnly: options.powerOffStaffOnly,
          commandAliases: options.commandAliases,
          linkItem: shopLink,
        }),
        targetIds: playerGroupIds,
      });
      if (playerGroupEntry) results.push(playerGroupEntry);

      const adminGroupEntry = await syncSpecificQqPanel(client, existing, {
        scope: "group",
        tier: "group_admin",
        remark: PRISM_QQ_PANEL_REMARKS.group_admin,
        items: buildPrismQqPanelItems({
          audience: "admin",
          includeBind: true,
          playerCommands: options.playerCommands,
          powerOffStaffOnly: options.powerOffStaffOnly,
          commandAliases: options.commandAliases,
          linkItem: merchantLink,
        }),
        targetIds: adminGroupIds,
      });
      if (adminGroupEntry) results.push(adminGroupEntry);
      continue;
    }

    if (scope === "c2c") {
      const unboundPanel: QqPanelConfig = {
        items: buildPrismQqPanelItems({
          audience: "unbound",
          includeBind: false,
          playerCommands: options.playerCommands,
          powerOffStaffOnly: options.powerOffStaffOnly,
          commandAliases: options.commandAliases,
          linkItem: shopLink,
        }),
        remark: PRISM_QQ_PANEL_REMARKS.c2c_unbound,
      };
      const globalTarget =
        existing.find(
          (record) =>
            record.target_type === "all" &&
            (record.panel?.remark === PRISM_QQ_PANEL_REMARKS.c2c_unbound ||
              record.panel?.remark === PRISM_QQ_PANEL_REMARK),
        ) ?? existing.find((record) => record.target_type === "all");

      if (globalTarget?.panel_id) {
        await client.updateCommandPanel(globalTarget.panel_id, unboundPanel);
        results.push({
          scope: "c2c",
          targetType: "all",
          tier: "c2c_unbound",
          panelId: globalTarget.panel_id,
          action: "updated",
        });
      } else {
        const created = await client.createCommandPanel({ scope: "c2c", target_type: "all", panel: unboundPanel });
        results.push({
          scope: "c2c",
          targetType: "all",
          tier: "c2c_unbound",
          panelId: created.panel_id,
          action: "created",
        });
      }

      const staffIds = staffEnabled ? uniqueOpenIds(options.c2cStaffOpenIds) : [];
      const staffSet = new Set(staffIds);
      const rawPlayerIds = staffEnabled
        ? (options.c2cPlayerOpenIds ?? [])
        : [...(options.c2cPlayerOpenIds ?? []), ...(options.c2cStaffOpenIds ?? [])];
      const playerIds = uniqueOpenIds(rawPlayerIds).filter((id) => !staffSet.has(id));

      const c2cPlayerEntry = await syncSpecificQqPanel(client, existing, {
        scope: "c2c",
        tier: "c2c_player",
        remark: PRISM_QQ_PANEL_REMARKS.c2c_player,
        items: buildPrismQqPanelItems({
          audience: "c2c_player",
          includeBind: false,
          playerCommands: options.playerCommands,
          powerOffStaffOnly: options.powerOffStaffOnly,
          commandAliases: options.commandAliases,
          linkItem: shopLink,
        }),
        targetIds: playerIds,
      });
      if (c2cPlayerEntry) results.push(c2cPlayerEntry);

      const c2cStaffEntry = await syncSpecificQqPanel(client, existing, {
        scope: "c2c",
        tier: "c2c_staff",
        remark: PRISM_QQ_PANEL_REMARKS.c2c_staff,
        items: buildPrismQqPanelItems({
          audience: "admin",
          includeBind: false,
          playerCommands: options.playerCommands,
          powerOffStaffOnly: options.powerOffStaffOnly,
          commandAliases: options.commandAliases,
          linkItem: merchantLink,
        }),
        targetIds: staffIds,
      });
      if (c2cStaffEntry) results.push(c2cStaffEntry);
      continue;
    }

    // Fallback for channel / dm (QQ only supports target_type = "all").
    const fallbackPanel: QqPanelConfig = {
      items: buildPrismQqPanelItems({
        audience: "player",
        includeBind: true,
        playerCommands: options.playerCommands,
        powerOffStaffOnly: options.powerOffStaffOnly,
        commandAliases: options.commandAliases,
        linkItem: shopLink,
      }),
      remark: PRISM_QQ_PANEL_REMARK,
    };
    const globalTarget = existing.find((record) => record.target_type === "all");
    if (globalTarget?.panel_id) {
      await client.updateCommandPanel(globalTarget.panel_id, fallbackPanel);
      results.push({
        scope,
        targetType: "all",
        tier: "group_player",
        panelId: globalTarget.panel_id,
        action: "updated",
      });
    } else {
      const created = await client.createCommandPanel({ scope, target_type: "all", panel: fallbackPanel });
      results.push({
        scope,
        targetType: "all",
        tier: "group_player",
        panelId: created.panel_id,
        action: "created",
      });
    }
  }
  return results;
}

/**
 * Resolve all current shop targets (named player/admin groups, bound C2C players/staff, web links)
 * from D1 and sync the requested QQ `/v2/panels` scopes.
 */
export async function syncQqBotPanelsForShop(
  env: Env,
  loaded: LoadedQqOfficialBot,
  client: QqBotOpenApiClient,
  options: {
    scopes?: readonly QqPanelScope[];
    knownGroupsOverride?: QqOfficialBotConfig["knownGroups"];
    appOriginOverride?: string;
  } = {},
): Promise<QqPanelSyncEntry[]> {
  const scopes = options.scopes ?? (["c2c", "group"] as const);
  const needsC2c = scopes.includes("c2c");
  const [view, boundPlayers, shopRow] = await Promise.all([
    needsC2c ? botConfigView(env.DB, loaded.shopId, loaded.bot) : Promise.resolve(null),
    needsC2c
      ? env.DB.prepare(
          "SELECT DISTINCT subject FROM player_identities WHERE shop_id=? AND provider=? ORDER BY subject",
        )
          .bind(loaded.shopId, QQ_BOT_PROVIDER)
          .all<{ subject: string }>()
      : Promise.resolve({ results: [] as { subject: string }[] }),
    env.DB.prepare("SELECT public_id FROM shops WHERE id=?")
      .bind(loaded.shopId)
      .first<{ public_id: string }>(),
  ]);

  const c2cStaffOpenIds = view
    ? view.staff.filter((s) => s.provider === QQ_BOT_PROVIDER).map((s) => s.subject)
    : [];
  const staffSet = new Set(c2cStaffOpenIds);
  const c2cPlayerOpenIds = boundPlayers.results
    .map((row) => row.subject)
    .filter((subject) => !staffSet.has(subject));

  const groups = options.knownGroupsOverride ?? loaded.qqOfficial.knownGroups ?? [];
  const namedGroups = groups.filter((g) => !!g.name?.trim());
  const adminGroupOpenIds = namedGroups.filter((g) => g.showAdminCommands).map((g) => g.groupOpenId);
  const playerGroupOpenIds = namedGroups.filter((g) => !g.showAdminCommands).map((g) => g.groupOpenId);

  const origin = (options.appOriginOverride ?? env.APP_ORIGIN ?? "").trim().replace(/\/+$/, "");
  const shopWebUrl = shopRow?.public_id && isHttpsUrl(origin)
    ? `${origin}/t/${encodeURIComponent(shopRow.public_id)}`
    : null;
  const merchantWebUrl = shopRow?.public_id && isHttpsUrl(origin)
    ? `${origin}/merchant/${encodeURIComponent(shopRow.public_id)}/players`
    : null;

  return syncQqBotCommandPanels(client, {
    scopes,
    playerCommands: loaded.bot.config.playerCommands,
    staffCommands: loaded.bot.config.staffCommands,
    powerOffStaffOnly: loaded.bot.config.powerOffStaffOnly,
    commandAliases: loaded.bot.config.commandAliases,
    playerGroupOpenIds,
    adminGroupOpenIds,
    c2cPlayerOpenIds,
    c2cStaffOpenIds,
    shopWebUrl,
    merchantWebUrl,
  });
}

/* ------------------------ destinations & rendering ------------------------ */

export type QqDestination =
  | { kind: "group"; openId: string }
  | { kind: "private"; openId: string };

/** Parse a PRiSM destination (`qqbot:<group_openid>`, `qqbot:group:<group_openid>`, `qqbot:private:<user_openid>`). */
export function parseQqDestination(destination: string): QqDestination | null {
  const trimmed = destination.trim();
  if (!trimmed.startsWith(`${QQ_BOT_PROVIDER}:`)) return null;
  const rest = trimmed.slice(QQ_BOT_PROVIDER.length + 1).trim();
  if (!rest) return null;
  if (rest.startsWith("private:")) {
    const openId = rest.slice("private:".length).trim();
    return openId ? { kind: "private", openId } : null;
  }
  if (rest.startsWith("group:")) {
    const openId = rest.slice("group:".length).trim();
    return openId ? { kind: "group", openId } : null;
  }
  return { kind: "group", openId: rest };
}

export type QqNameDisplayMode = "group_card" | "nickname";

/** Format an unbound QQ user OpenID as a compact short label instead of leaking a 32-char OpenID. */
export function shortQqOpenIdLabel(openId: string): string {
  const clean = openId.trim();
  const tail = clean.length > 4 ? clean.slice(-4).toUpperCase() : clean.toUpperCase();
  return tail ? `未绑定QQ用户 (…${tail})` : "未绑定QQ用户";
}

/**
 * Render a PRiSM `BotMessage` to plain text suitable for QQ Official Bot `msg_type = 0`.
 * Resolves the player's per-group card (`group:<groupOpenId>`) or global QQ nickname (`default`)
 * from their structured identity KV display names, and always keeps their PRiSM ID appended at the end:
 * e.g. `群A名片 (moons)` or `月 (moons)`.
 */
export function renderQqBotMessage(
  message: BotMessage,
  options: { nameDisplayMode?: QqNameDisplayMode; groupOpenId?: string } = {},
): string {
  const mode = options.nameDisplayMode ?? "group_card";
  const groupKey = options.groupOpenId?.trim() ? groupIdentityNameKey(options.groupOpenId) : undefined;
  const preferredKeys =
    mode === "nickname"
      ? (groupKey ? [DEFAULT_IDENTITY_NAME_KEY, groupKey] : [DEFAULT_IDENTITY_NAME_KEY])
      : (groupKey ? [groupKey, DEFAULT_IDENTITY_NAME_KEY] : [DEFAULT_IDENTITY_NAME_KEY]);

  return message
    .map((segment) => {
      if ("text" in segment) return segment.text;
      if ("image" in segment) return "[图片]";
      const prismId = segment.player.displayName || segment.player.playerId;
      const qqIdentity = segment.player.identities?.find((id) => id.provider === QQ_BOT_PROVIDER);
      const qqLabel = qqIdentity
        ? resolveIdentityDisplayName(qqIdentity.names ?? qqIdentity.name, preferredKeys)
        : undefined;
      if (qqLabel && qqLabel !== prismId) {
        return `${qqLabel} (${prismId})`;
      }
      return prismId;
    })
    .join("");
}

function merchantPlayerDeepLink(appOrigin: string | undefined, shopCode: string, playerId: string): string | null {
  const origin = (appOrigin ?? "").trim().replace(/\/+$/, "");
  if (!isHttpsUrl(origin)) return null;
  return `${origin}/merchant/${encodeURIComponent(shopCode)}/players?player=${encodeURIComponent(playerId)}`;
}

function qqInlineCmdTag(commandText: string, showLabel: string, isPrivate: boolean): string {
  if (isPrivate) {
    return `<qqbot-cmd-enter text="${encodeURIComponent(commandText)}" />`;
  }
  return `<qqbot-cmd-input text="${encodeURIComponent(commandText)}" show="${encodeURIComponent(showLabel)}" />`;
}

/**
 * Enrich Markdown replies for staff with Option B inline clickable player tags
 * (`<qqbot-cmd-enter>` in C2C / `<qqbot-cmd-input>` in group) and `[后台]` deep links.
 */
export function formatQqStaffEnrichedMarkdown(options: {
  baseMarkdown: string;
  commandName: string;
  shopName: string;
  shopCode: string;
  appOrigin?: string;
  isPrivate: boolean;
  commandAliases?: BotCommandAliasMap | null;
  staffPlayer?: StaffPlayerRef;
  staffPlayers?: StaffPlayerRef[];
}): string {
  const billingCmd = `/${botCommandDisplayLabel("billing", options.commandAliases)}`;
  const addCmd = `/${botCommandDisplayLabel("add", options.commandAliases)}`;
  const overwriteCmd = `/${botCommandDisplayLabel("overwrite", options.commandAliases)}`;
  const logoutCmd = `/${botCommandDisplayLabel("logout", options.commandAliases)}`;

  if (options.staffPlayers?.length && (options.commandName === "list" || options.commandName === "events")) {
    const title =
      options.commandName === "events"
        ? `**📋 近期动态** · ${options.shopName}`
        : `**👥 在店玩家（${options.staffPlayers.length} 人）** · ${options.shopName}`;
    const lines = [title];
    for (const p of options.staffPlayers) {
      const cmdTag = qqInlineCmdTag(`${billingCmd} ${p.displayName}`, p.displayName, options.isPrivate);
      const link = merchantPlayerDeepLink(options.appOrigin, options.shopCode, p.playerId);
      const linkPart = link ? ` · [后台](${link})` : "";
      const detailPart = p.detail ? `（${p.detail}）` : "";
      lines.push(`${cmdTag}${detailPart}${linkPart}`);
    }
    return lines.join("\n");
  }

  if (options.staffPlayer) {
    const p = options.staffPlayer;
    const quickAdd = `<qqbot-cmd-input text="${encodeURIComponent(`${addCmd} ${p.displayName} `)}" show="${encodeURIComponent("加余额")}" />`;
    const quickOverwrite = `<qqbot-cmd-input text="${encodeURIComponent(`${overwriteCmd} ${p.displayName} `)}" show="${encodeURIComponent("调价")}" />`;
    const quickLogout = qqInlineCmdTag(`${logoutCmd} ${p.displayName}`, "退场", options.isPrivate);
    const link = merchantPlayerDeepLink(options.appOrigin, options.shopCode, p.playerId);
    const linkPart = link ? ` · [打开后台](${link})` : "";
    return `${options.baseMarkdown}\n\n> 店员快捷操作（${p.displayName}）：${quickAdd} · ${quickOverwrite} · ${quickLogout}${linkPart}`;
  }

  return options.baseMarkdown;
}

/** Extract image references (`https://...` or `data:image/...;base64,...`) from a PRiSM `BotMessage`. */
export function extractQqBotImages(message: BotMessage): Array<{ url?: string; fileData?: string }> {
  const images: Array<{ url?: string; fileData?: string }> = [];
  for (const segment of message) {
    if (!("image" in segment)) continue;
    const raw = segment.image.trim();
    if (!raw) continue;
    if (/^https?:\/\//i.test(raw)) {
      images.push({ url: raw });
    } else {
      const match = /^data:image\/[a-z0-9.+-]+;base64,(.+)$/i.exec(raw);
      if (match?.[1]) {
        images.push({ fileData: match[1] });
      }
    }
  }
  return images;
}

const COMMAND_TITLES: Record<string, string> = {
  login: "入场打卡",
  logout: "离场结账",
  billing: "当前账单预览",
  wallet: "钱包余额",
  items: "拥有物品",
  history: "游玩记录",
  list: "在店玩家名单",
  show: "设备状态",
  bind: "账号绑定",
  redeem: "礼物码兑换",
  lock: "门锁临时密码",
  on: "设备开启",
  off: "设备关闭",
  keep: "延迟闲置关机",
  coin: "设备投币",
  scan: "刷卡登录",
  "上桌": "桌游上桌",
  "下桌": "桌游下桌",
  "桌游列表": "桌游桌状态",
};

/**
 * Format a PRiSM reply as QQ Official Bot custom Markdown (`msg_type = 2`).
 * Custom Markdown is open to all bots in C2C and Group chats without template approval.
 */
export function formatQqMarkdownReply(
  plainText: string,
  options: { title?: string; shopName?: string; commandName?: string } = {},
): string {
  const trimmed = plainText.trim();
  if (!trimmed) return "";

  const headerTitle =
    options.title ??
    (options.commandName && COMMAND_TITLES[options.commandName]
      ? `${COMMAND_TITLES[options.commandName]}${options.shopName ? ` · ${options.shopName}` : ""}`
      : options.shopName || undefined);

  const lines = trimmed.split(/\r?\n/);
  const formattedBody = lines
    .map((line) => {
      const clean = line.trimEnd();
      if (!clean) return "";
      if (/^[#>*\-\d]/.test(clean.trimStart())) return clean;
      return clean;
    })
    .join("\n");

  if (!headerTitle) return formattedBody;
  return `**${headerTitle}**\n${formattedBody}`;
}

function callbackButton(
  id: string,
  label: string,
  command: string,
  options: {
    style?: 0 | 1 | 3 | 4;
    visitedLabel?: string;
    modal?: { content: string; confirm_text?: string; cancel_text?: string };
  } = {},
): QqKeyboardButton {
  return {
    id,
    render_data: {
      label: label.slice(0, 10),
      visited_label: (options.visitedLabel ?? label).slice(0, 10),
      style: options.style ?? 0,
    },
    action: {
      type: 1,
      permission: { type: 2 },
      data: `cmd:${command}`,
      unsupport_tips: "当前 QQ 版本暂不支持按钮交互，请直接发送指令",
      ...(options.modal ? { modal: options.modal } : {}),
    },
  };
}

function commandButton(
  id: string,
  label: string,
  command: string,
  options: { style?: 0 | 1 | 3 | 4; enter?: boolean } = {},
): QqKeyboardButton {
  return {
    id,
    render_data: {
      label: label.slice(0, 10),
      visited_label: label.slice(0, 10),
      style: options.style ?? 0,
    },
    action: {
      type: 2,
      permission: { type: 2 },
      data: command,
      enter: options.enter ?? false,
      unsupport_tips: "当前 QQ 版本暂不支持按钮交互，请直接发送指令",
    },
  };
}

/**
 * Build contextual inline chat bubble buttons (`keyboard`) for a PRiSM command reply.
 * Uses `action.type = 1` (silent `INTERACTION_CREATE` callback, with `modal` confirmation on `/logout`)
 * and `action.type = 2` (command shortcut) while respecting `playerCommands: "readonly"`.
 */
export function buildQqCommandKeyboard(options: {
  commandName?: string;
  isPrivate: boolean;
  playerCommands?: "all" | "readonly";
}): QqKeyboardPayload {
  const readonly = options.playerCommands === "readonly";
  const cmd = options.commandName;

  const logoutModal = {
    content: "确认要退场并结账吗？",
    confirm_text: "确认",
    cancel_text: "取消",
  };

  if (cmd === "login") {
    const row1: QqKeyboardButton[] = [
      callbackButton("billing", "预览账单", "/billing", { style: 1 }),
      callbackButton("show", "设备状态", "/show"),
      callbackButton("wallet", "钱包余额", "/wallet"),
    ];
    const rows: QqKeyboardRow[] = [{ buttons: row1 }];
    if (!readonly) {
      rows.push({
        buttons: [
          callbackButton("logout", "退场结账", "/logout", { style: 3, modal: logoutModal }),
          callbackButton("list", "在店名单", "/list"),
        ],
      });
    }
    return { content: { rows } };
  }

  if (cmd === "logout") {
    const row1: QqKeyboardButton[] = [
      callbackButton("wallet", "钱包余额", "/wallet", { style: 1 }),
      callbackButton("history", "游玩记录", "/history"),
      ...(readonly ? [callbackButton("list", "在店名单", "/list")] : [callbackButton("login", "再次入场", "/login", { style: 1 })]),
    ];
    return { content: { rows: [{ buttons: row1 }] } };
  }

  if (cmd === "billing" || cmd === "wallet" || cmd === "items" || cmd === "history") {
    const rows: QqKeyboardRow[] = [
      {
        buttons: [
          callbackButton("billing", "预览账单", "/billing", { style: 1 }),
          callbackButton("wallet", "钱包余额", "/wallet"),
          callbackButton("list", "在店名单", "/list"),
        ],
      },
    ];
    if (!readonly) {
      rows.push({
        buttons: [
          callbackButton("login", "入场打卡", "/login", { style: 1 }),
          callbackButton("logout", "退场结账", "/logout", { style: 3, modal: logoutModal }),
          callbackButton("show", "设备状态", "/show"),
        ],
      });
    }
    return { content: { rows } };
  }

  // Default / list / show / welcome / device commands.
  const rows: QqKeyboardRow[] = [
    {
      buttons: [
        callbackButton("list", "在店名单", "/list", { style: 1 }),
        callbackButton("show", "设备状态", "/show"),
        callbackButton("wallet", "钱包余额", "/wallet"),
      ],
    },
  ];
  if (!readonly) {
    rows.push({
      buttons: [
        callbackButton("login", "入场打卡", "/login", { style: 1 }),
        callbackButton("logout", "退场结账", "/logout", { style: 3, modal: logoutModal }),
        commandButton("billing_cmd", "查账单", "/billing", { enter: options.isPrivate }),
      ],
    });
  } else {
    rows.push({
      buttons: [
        callbackButton("billing", "预览账单", "/billing"),
        callbackButton("history", "游玩记录", "/history"),
        commandButton("show_cmd", "发指令", "/show", { enter: options.isPrivate }),
      ],
    });
  }
  return { content: { rows } };
}

/** Convert platform-agnostic `BotReplyAction[]` into a QQ Official Bot `keyboard` payload. */
export function buildQqKeyboardFromActions(
  actions: readonly BotReplyAction[],
  isPrivate: boolean,
): QqKeyboardPayload | undefined {
  if (!actions.length) return undefined;
  const rowsMap = new Map<number, QqKeyboardButton[]>();
  for (const action of actions) {
    const rowIndex = Math.max(0, Math.min(4, action.row ?? 0));
    const bucket = rowsMap.get(rowIndex) ?? [];
    if (bucket.length >= 5) continue;
    const style: 0 | 1 | 3 | 4 =
      action.style === "primary" ? 1 : action.style === "danger" ? 3 : 0;
    const label = action.label.slice(0, 10);
    const permission = { type: (action.adminOnly ? 1 : 2) as 1 | 2 };
    if (action.kind === "command") {
      bucket.push({
        id: action.id,
        render_data: { label, visited_label: label, style },
        action: {
          type: 2,
          permission,
          data: action.command,
          enter: false,
          unsupport_tips: "当前 QQ 版本暂不支持按钮交互，请直接发送指令",
        },
      });
    } else {
      bucket.push({
        id: action.id,
        render_data: { label, visited_label: label, style },
        action: {
          type: 1,
          permission,
          data: `cmd:${action.command}`,
          unsupport_tips: "当前 QQ 版本暂不支持按钮交互，请直接发送指令",
          ...(action.confirm
            ? {
                modal: {
                  content: action.confirm.content.slice(0, 40),
                  confirm_text: (action.confirm.confirmText ?? "确认").slice(0, 4),
                  cancel_text: (action.confirm.cancelText ?? "取消").slice(0, 4),
                },
              }
            : {}),
        },
      });
    }
    rowsMap.set(rowIndex, bucket);
  }
  const rows = [...rowsMap.entries()]
    .sort((a, b) => a[0] - b[0])
    .slice(0, 5)
    .map(([, buttons]) => ({ buttons }))
    .filter((r) => r.buttons.length > 0);
  if (!rows.length) return undefined;
  // Silence unused param lint while preserving signature for future C2C-specific button tweaks.
  void isPrivate;
  return { content: { rows } };
}

const QQ_QUICK_ACTION_BY_ID = new Map(QQ_QUICK_ACTION_CATALOG.map((item) => [item.id, item]));

/**
 * Build a QQ inline `keyboard` from the merchant's ordered `quickActions` list
 * (defaulting to `DEFAULT_QQ_QUICK_ACTIONS` when omitted; empty array disables quick buttons).
 * Optionally prepends entity-specific `prefixButtons` (e.g. per-machine or per-table actions) on row 0.
 */
export function buildQqQuickActionsKeyboard(options: {
  quickActions?: readonly QqQuickActionId[] | null;
  isPrivate: boolean;
  playerCommands?: "all" | "readonly";
  isStaff?: boolean;
  isAdminGroup?: boolean;
  commandAliases?: BotCommandAliasMap | null;
  prefixButtons?: readonly QqKeyboardButton[];
}): QqKeyboardPayload | undefined {
  const readonly = options.playerCommands === "readonly";
  const allowStaffButtons = Boolean(options.isStaff || options.isAdminGroup);
  const allowEffectButtons = (!readonly || allowStaffButtons) && (!options.isPrivate || Boolean(options.isStaff));

  const configured =
    options.quickActions === undefined || options.quickActions === null
      ? DEFAULT_QQ_QUICK_ACTIONS
      : options.quickActions;

  const seen = new Set<string>();
  const actionButtons: QqKeyboardButton[] = [];
  for (const id of configured) {
    if (seen.has(id)) continue;
    const spec = QQ_QUICK_ACTION_BY_ID.get(id);
    if (!spec) continue;
    if (spec.staffOnly && !allowStaffButtons) continue;
    if (spec.requiresEffect && !allowEffectButtons) continue;
    seen.add(id);
    const style: 0 | 1 | 3 | 4 =
      spec.style === "primary" ? 1 : spec.style === "danger" ? 3 : 0;
    const cmdText = `/${botCommandDisplayLabel(spec.commandId, options.commandAliases)}`;
    actionButtons.push(
      callbackButton(spec.id, spec.label, cmdText, {
        style,
        ...(spec.confirm
          ? {
              modal: {
                content: spec.confirm.content.slice(0, 40),
                confirm_text: (spec.confirm.confirmText ?? "确认").slice(0, 4),
                cancel_text: (spec.confirm.cancelText ?? "取消").slice(0, 4),
              },
            }
          : {}),
      }),
    );
    if (actionButtons.length >= 10) break;
  }

  const rows: QqKeyboardRow[] = [];
  if (options.prefixButtons && options.prefixButtons.length > 0) {
    rows.push({ buttons: options.prefixButtons.slice(0, 5) });
  }
  // Pack configured quick actions cleanly at up to 3 buttons per row (QQ allows up to 5 rows × 5 cols).
  for (let i = 0; i < actionButtons.length && rows.length < 5; i += 3) {
    rows.push({ buttons: actionButtons.slice(i, i + 3) });
  }
  if (!rows.length) return undefined;
  return { content: { rows } };
}

function isEntitySpecificReplyAction(action: BotReplyAction): boolean {
  return (
    action.id.startsWith("dev_") ||
    action.id.startsWith("tbl_join_") ||
    action.id === "tbl_leave"
  );
}

/** Build the welcome Markdown + plain text message for `GROUP_ADD_ROBOT` / `FRIEND_ADD`. */
export function buildQqWelcomeReply(options: {
  shopName: string;
  isPrivate: boolean;
  playerCommands?: "all" | "readonly";
  commandAliases?: BotCommandAliasMap | null;
  quickActions?: readonly QqQuickActionId[] | null;
}): {
  text: string;
  markdown: string;
  keyboard?: QqKeyboardPayload;
} {
  const readonly = options.playerCommands === "readonly";
  const prefix = options.isPrivate ? "" : "@我 并";
  const c = (id: Parameters<typeof botCommandDisplayLabel>[0]) => `/${botCommandDisplayLabel(id, options.commandAliases)}`;
  const text = readonly
    ? `欢迎使用 ${options.shopName} 店铺助手！你可以直接点击下方按钮，或${prefix}输入 ${c("list")}、${c("show")}、${c("wallet")}、${c("billing")} 查看店内信息。`
    : `欢迎使用 ${options.shopName} 店铺助手！你可以直接点击下方按钮，或${prefix}输入 ${c("login")} 入场、${c("logout")} 结账、${c("list")} 看在店名单、${c("show")} 看设备状态。`;
  const markdown = [
    `### 👋 欢迎使用 ${options.shopName} 店铺助手`,
    `输入 \`/\` 即可呼出中文指令面板，或直接点击下方快捷按钮：`,
    ...(readonly
      ? [
          `- **查询状态**：\`${c("list")}\` 在店名单 · \`${c("show")}\` 设备状态`,
          `- **个人账户**：\`${c("wallet")}\` 钱包余额 · \`${c("billing")}\` 账单预览`,
        ]
      : [
          `- **自助入离场**：\`${c("login")}\` 入场打卡 · \`${c("logout")}\` 退场结账`,
          `- **状态与账户**：\`${c("list")}\` 在店名单 · \`${c("show")}\` 设备状态 · \`${c("wallet")}\` 钱包余额`,
        ]),
  ].join("\n");

  return {
    text,
    markdown,
    keyboard: buildQqQuickActionsKeyboard({
      quickActions: options.quickActions,
      isPrivate: options.isPrivate,
      playerCommands: options.playerCommands,
      commandAliases: options.commandAliases,
    }),
  };
}

/* ------------------------- webhook payload & events ----------------------- */

export type QqWebhookPayload = {
  op: number;
  id?: string;
  s?: number;
  t?: string;
  d?: Record<string, unknown>;
};

export type QqEventAuthor = {
  id?: string;
  user_openid?: string;
  member_openid?: string;
  username?: string;
  member_nickname?: string;
  bot?: boolean;
};

export type QqEventMention = {
  id?: string;
  member_openid?: string;
  username?: string;
  member_nickname?: string;
  is_you?: boolean;
  bot?: boolean;
};

export type ParsedQqCommand = {
  name: string;
  args: string[];
  target?: ChatIdentity;
};

const LOWERCASE_COMMANDS = new Map<string, string>(
  Object.keys(botCommands).map((key) => [key.toLowerCase(), key]),
);

/**
 * Parse a QQ message's text content (and optional mentions) into a PRiSM bot command.
 * Resolves shop-configured aliases, default Chinese labels, canonical English IDs, and built-in aliases.
 */
export function parseQqCommandText(
  rawContent: string,
  mentions?: readonly QqEventMention[],
  commandAliases?: BotCommandAliasMap | null,
): ParsedQqCommand | null {
  // Strip any leading <@!...> / <@...> bot mention tokens and normalize whitespace.
  const cleaned = rawContent
    .replace(/^(?:\s*<@!?[^>]+>)+/g, "")
    .trim();
  if (!cleaned) return null;

  const withoutSlash = cleaned.startsWith("/") ? cleaned.slice(1).trim() : cleaned;
  if (!withoutSlash) return null;

  const tokens = withoutSlash.split(/\s+/);
  const rawName = tokens[0] ?? "";
  const resolved = resolveBotCommand(rawName, commandAliases);
  const commandName =
    resolved?.runtimeKey ??
    (Object.hasOwn(botCommands, rawName) ? rawName : LOWERCASE_COMMANDS.get(rawName.toLowerCase())) ??
    null;
  if (!commandName) return null;

  // Strip inline <@!...> mention tokens from args so they don't pollute positional arguments.
  const args = tokens.slice(1).filter((token) => !/^<@!?[^>]+>$/.test(token));

  // First non-bot mention in `mentions` becomes the `target` identity for staff commands.
  const targetMention = mentions?.find((m) => !m.is_you && !m.bot && (m.member_openid || m.id));
  const targetSubject = targetMention?.member_openid || targetMention?.id;
  const targetName = targetMention?.member_nickname || targetMention?.username;
  const target: ChatIdentity | undefined = targetSubject
    ? {
        provider: QQ_BOT_PROVIDER,
        subject: targetSubject,
        ...(targetName ? { name: targetName } : {}),
      }
    : undefined;

  return { name: commandName, args, ...(target ? { target } : {}) };
}

/* ----------------------------- deduplication ------------------------------ */

const seenEventIds = new Map<string, number>();

export function clearQqSeenEvents(): void {
  seenEventIds.clear();
}

function markEventSeen(key: string, now = Date.now()): boolean {
  const existing = seenEventIds.get(key);
  if (existing !== undefined && now - existing < EVENT_DEDUP_TTL_MS) {
    return false;
  }
  if (seenEventIds.size >= EVENT_DEDUP_MAX_ENTRIES) {
    for (const [k, ts] of seenEventIds) {
      if (now - ts >= EVENT_DEDUP_TTL_MS) seenEventIds.delete(k);
    }
    if (seenEventIds.size >= EVENT_DEDUP_MAX_ENTRIES) {
      const oldest = seenEventIds.keys().next().value;
      if (oldest !== undefined) seenEventIds.delete(oldest);
    }
  }
  seenEventIds.set(key, now);
  return true;
}

/* --------------------------- DB resource lookup --------------------------- */

export type LoadedQqOfficialBot = {
  shopId: string;
  bot: BotResource;
  qqOfficial: QqOfficialBotConfig;
  clientSecret: string;
};

/** Load a QQ Official Bot resource by its machine `public_id` (used by the webhook URL). */
export async function loadQqOfficialBotByPublicId(
  db: D1DatabaseLike,
  publicId: string,
  encryptionSecret: string | undefined,
): Promise<LoadedQqOfficialBot | null> {
  if (!encryptionSecret) return null;
  const row = await db
    .prepare(
      `SELECT m.shop_id, m.id, m.name, m.enabled, c.config_json, c.secret_json
       FROM machines m
       JOIN device_capabilities c ON c.shop_id = m.shop_id AND c.device_id = m.id
       WHERE m.public_id = ? AND c.capability = 'bot'`,
    )
    .bind(publicId)
    .first<{
      shop_id: string;
      id: string;
      name: string;
      enabled: number;
      config_json: string;
      secret_json: string;
    }>();
  if (!row) return null;
  return decodeQqBotRow(row, encryptionSecret);
}

/** Load all enabled QQ Official Bot resources for a shop (used for proactive announcements). */
export async function listShopQqOfficialBots(
  db: D1DatabaseLike,
  shopId: string,
  encryptionSecret: string | undefined,
): Promise<LoadedQqOfficialBot[]> {
  if (!encryptionSecret) return [];
  const rows = (
    await db
      .prepare(
        `SELECT m.shop_id, m.id, m.name, m.enabled, c.config_json, c.secret_json
         FROM machines m
         JOIN device_capabilities c ON c.shop_id = m.shop_id AND c.device_id = m.id
         WHERE m.shop_id = ? AND m.enabled = 1 AND c.capability = 'bot'
           AND json_extract(c.config_json, '$.qqOfficial.appId') IS NOT NULL`,
      )
      .bind(shopId)
      .all<{
        shop_id: string;
        id: string;
        name: string;
        enabled: number;
        config_json: string;
        secret_json: string;
      }>()
  ).results;

  const bots: LoadedQqOfficialBot[] = [];
  for (const row of rows) {
    const decoded = await decodeQqBotRow(row, encryptionSecret);
    if (decoded) bots.push(decoded);
  }
  return bots;
}

async function decodeQqBotRow(
  row: {
    shop_id: string;
    id: string;
    name: string;
    enabled: number;
    config_json: string;
    secret_json: string;
  },
  encryptionSecret: string,
): Promise<LoadedQqOfficialBot | null> {
  let rawConfig: Record<string, unknown>;
  let rawSecrets: Record<string, unknown>;
  try {
    rawConfig = JSON.parse(row.config_json || "{}") as Record<string, unknown>;
    rawSecrets = JSON.parse(row.secret_json || "{}") as Record<string, unknown>;
  } catch {
    return null;
  }
  const parsed = capabilities.bot.config.safeParse(capabilities.bot.stored!(rawConfig));
  if (!parsed.success || !parsed.data.qqOfficial?.appId) return null;
  const encryptedSecret = typeof rawSecrets.qqOfficialSecret === "string" ? rawSecrets.qqOfficialSecret : "";
  if (!encryptedSecret) return null;
  let clientSecret: string;
  try {
    clientSecret = await decryptSecret(encryptedSecret, encryptionSecret);
  } catch {
    log.error("failed to decrypt qqOfficialSecret", { event: "qq_bot_secret_decrypt_failed", shopId: row.shop_id, botId: row.id });
    return null;
  }
  return {
    shopId: row.shop_id,
    bot: { id: row.id, name: row.name, enabled: row.enabled === 1, config: parsed.data },
    qqOfficial: parsed.data.qqOfficial,
    clientSecret,
  };
}

/* ------------------------- known groups registry -------------------------- */

async function updateQqBotKnownGroups(
  db: D1DatabaseLike,
  shopId: string,
  botId: string,
  mutate: (
    groups: NonNullable<QqOfficialBotConfig["knownGroups"]>,
  ) => NonNullable<QqOfficialBotConfig["knownGroups"]>,
): Promise<void> {
  const row = await db
    .prepare(
      `SELECT config_json FROM device_capabilities
       WHERE shop_id = ? AND device_id = ? AND capability = 'bot'`,
    )
    .bind(shopId, botId)
    .first<{ config_json: string }>();
  if (!row) return;

  let rawConfig: Record<string, unknown>;
  try {
    rawConfig = JSON.parse(row.config_json || "{}") as Record<string, unknown>;
  } catch {
    return;
  }
  const qqRaw =
    rawConfig.qqOfficial && typeof rawConfig.qqOfficial === "object" && !Array.isArray(rawConfig.qqOfficial)
      ? (rawConfig.qqOfficial as Record<string, unknown>)
      : null;
  if (!qqRaw) return;

  const existing = Array.isArray(qqRaw.knownGroups)
    ? (qqRaw.knownGroups as NonNullable<QqOfficialBotConfig["knownGroups"]>)
    : [];
  const next = mutate(existing).slice(0, 100);
  rawConfig.qqOfficial = { ...qqRaw, knownGroups: next };

  await db
    .prepare(
      `UPDATE device_capabilities SET config_json = ?
       WHERE shop_id = ? AND device_id = ? AND capability = 'bot'`,
    )
    .bind(JSON.stringify(rawConfig), shopId, botId)
    .run();
}

/* ------------------------- webhook event dispatch ------------------------- */

export type HandleQqDispatchOptions = {
  env: Env;
  loaded: LoadedQqOfficialBot;
  payload: QqWebhookPayload;
  waitUntil?: (promise: Promise<unknown>) => void;
  fetch?: QqFetchFn;
};

async function sendQqBotImages(
  client: QqBotOpenApiClient,
  target: { isPrivate: boolean; userOpenId: string; groupOpenId: string; to?: string },
  images: Array<{ url?: string; fileData?: string }>,
  passive: { msgId?: string; eventId?: string; nextSeq: () => number },
): Promise<void> {
  for (const img of images) {
    try {
      const dest = target.to ? parseQqDestination(target.to) : null;
      if (dest?.kind === "private" || (!dest && target.isPrivate)) {
        const openId = dest ? dest.openId : target.userOpenId;
        const uploaded = await client.uploadPrivateFile(openId, {
          fileType: 1,
          url: img.url,
          fileData: img.fileData,
          srvSendMsg: false,
        });
        await client.sendPrivateMessage(openId, {
          msgType: 7,
          media: { file_info: uploaded.file_info },
          ...(passive.msgId
            ? { msgId: passive.msgId, msgSeq: passive.nextSeq() }
            : passive.eventId
              ? { eventId: passive.eventId, msgSeq: passive.nextSeq() }
              : {}),
        });
      } else {
        const openId = dest ? dest.openId : target.groupOpenId;
        if (!openId) continue;
        const uploaded = await client.uploadGroupFile(openId, {
          fileType: 1,
          url: img.url,
          fileData: img.fileData,
          srvSendMsg: false,
        });
        await client.sendGroupMessage(openId, {
          msgType: 7,
          media: { file_info: uploaded.file_info },
          ...(passive.msgId
            ? { msgId: passive.msgId, msgSeq: passive.nextSeq() }
            : passive.eventId
              ? { eventId: passive.eventId, msgSeq: passive.nextSeq() }
              : {}),
        });
      }
    } catch (error) {
      log.warn("failed to send QQ Bot rich media image", {
        event: "qq_bot_media_failed",
        error,
      });
    }
  }
}

async function executeQqCommandAndReply(input: {
  env: Env;
  loaded: LoadedQqOfficialBot;
  client: QqBotOpenApiClient;
  parsed: ParsedQqCommand;
  isPrivate: boolean;
  userOpenId: string;
  groupOpenId: string;
  authorName?: string;
  msgId?: string;
  eventId?: string;
  waitUntil?: (promise: Promise<unknown>) => void;
  sendTypingIndicator?: boolean;
}): Promise<void> {
  const { env, loaded, client, parsed, isPrivate, userOpenId, groupOpenId, authorName, msgId, eventId } = input;
  const groupName = !isPrivate
    ? loaded.qqOfficial.knownGroups?.find((g) => g.groupOpenId === groupOpenId)?.name?.trim() || undefined
    : undefined;
  const from: ChatIdentity = {
    provider: QQ_BOT_PROVIDER,
    subject: userOpenId,
    ...(authorName ? { name: authorName } : {}),
  };
  const channel = isPrivate
    ? `${QQ_BOT_PROVIDER}:private:${userOpenId}`
    : `${QQ_BOT_PROVIDER}:${groupOpenId}`;

  const shopRow = await readTenantShop(env.DB, loaded.shopId);
  if (!shopRow) return;
  const shop = tenantShop(shopRow);
  const view = await botConfigView(env.DB, loaded.shopId, loaded.bot);
  const isStaffUser = view.staff.some((s) => s.provider === QQ_BOT_PROVIDER && s.subject === userOpenId);

  let seq = 1;
  const nextSeq = () => seq++;

  // For C2C commands, send native "typing" indicator (`msg_type = 6`) immediately without blocking.
  if (isPrivate && input.sendTypingIndicator && msgId) {
    void client
      .sendPrivateInputNotify(userOpenId, { msgId, msgSeq: nextSeq(), inputSecond: 15 })
      .catch(() => {
        // Non-critical visual cue; ignore if unsupported or rate-limited.
      });
  }

  const defer = input.waitUntil ?? ((p: Promise<unknown>) => { void p; });
  const origin: FactOrigin = {
    via: { channel: "bot", resourceId: loaded.bot.id },
    botChannel: channel,
    botChannelName: isPrivate ? "私聊" : (groupName ?? null),
    defer,
  };

  let outcome: BotCommandOutcome = { status: "failed" };
  let says: Array<{
    to?: string;
    message: BotMessage;
    player?: import("./bot-replies.js").Addressee;
    markdown?: string;
    actions?: BotReplyAction[];
    staffPlayer?: StaffPlayerRef;
    staffPlayers?: StaffPlayerRef[];
  }> = [];

  // QQ Official Bot adapter policy: non-staff users in C2C may only execute read-only query commands;
  // side-effect commands (including `/bind`) must be run in a shop QQ group or on the web.
  if (isPrivate && !isStaffUser && !QQ_C2C_QUERY_ONLY_COMMANDS.has(parsed.name)) {
    const isBind = parsed.name === "bind" || parsed.name === "prism.bind";
    says = [
      {
        message: [
          {
            text: isBind
              ? "账号绑定仅支持在店铺 QQ 群内使用，请在店铺群里 @我 发送绑定命令。"
              : "私聊仅支持查询类指令；入场、结账、绑定或操作设备请前往店铺 QQ 群或店铺网页。",
          },
        ],
      },
    ];
    outcome = { status: "refused", code: "QQ_C2C_QUERY_ONLY" };
  } else if (parsed.name === "group.name") {
    // QQ Official Bot adapter-specific command: set or inspect the current group's remark name
    // and automatically refresh the group command panels so the group switches from init -> active panel.
    if (!view.settings.staffCommands) {
      says = [{ message: [{ text: "员工命令未启用" }] }];
      outcome = { status: "refused", code: "BOT_STAFF_COMMANDS_OFF" };
    } else if (!isStaffUser) {
      says = [{ message: [{ text: "权限不足" }] }];
      outcome = { status: "refused", code: "FORBIDDEN" };
    } else if (isPrivate || !groupOpenId) {
      says = [{ message: [{ text: "该命令仅支持在 QQ 群内使用。" }] }];
      outcome = { status: "refused", code: "QQ_GROUP_ONLY" };
    } else {
      const nextName = parsed.args.join(" ").trim().slice(0, 64);
      if (!nextName) {
        const currentName = groupName || "未设置";
        says = [
          {
            message: [
              {
                text: `当前群备注：${currentName}\n群地址：qqbot:${groupOpenId}\n发送 /${botCommandDisplayLabel("group.name", loaded.bot.config.commandAliases)} <群备注名> 即可修改。`,
              },
            ],
          },
        ];
        outcome = { status: "answered" };
      } else {
        let updatedGroups = loaded.qqOfficial.knownGroups ?? [];
        await updateQqBotKnownGroups(env.DB, loaded.shopId, loaded.bot.id, (groups) => {
          const prev = groups.find((g) => g.groupOpenId === groupOpenId);
          const rest = groups.filter((g) => g.groupOpenId !== groupOpenId);
          updatedGroups = [
            {
              groupOpenId,
              name: nextName,
              joinedAt: prev?.joinedAt ?? new Date().toISOString(),
              rejectProactive: prev?.rejectProactive ?? false,
              showAdminCommands: prev?.showAdminCommands ?? false,
            },
            ...rest,
          ];
          return updatedGroups;
        });
        defer(
          syncQqBotPanelsForShop(env, loaded, client, {
            scopes: ["group"],
            knownGroupsOverride: updatedGroups,
          }).catch((error) =>
            log.warn("failed to auto-sync group panels after /group.name", {
              event: "qq_bot_group_panel_autosync_failed",
              groupOpenId,
              error,
            }),
          ),
        );
        says = [
          {
            message: [
              {
                text: `已将当前群备注设为「${nextName}」，并已自动刷新本群的指令面板。`,
              },
            ],
          },
        ];
        outcome = { status: "answered" };
      }
    }
  } else {
    try {
      const result = await fromOrigin(origin, () =>
        judgeBotCommand({
          env,
          waitUntil: defer,
          shop,
          deps: withOrigin(
            getOrCreateShopDependencies(env.DB, shop, env.URL_ENCRYPTION_KEY, env),
            { db: env.DB, env, shopId: loaded.shopId },
            origin,
          ),
          bot: loaded.bot,
          view,
          from,
          channel,
          name: parsed.name,
          args: parsed.args,
          ...(parsed.target ? { target: parsed.target } : {}),
        }),
      );
      says = result.says;
      outcome = result.outcome;
      // After a successful `/bind`, automatically refresh C2C panels so the user immediately
      // transitions from `c2c_unbound` to `c2c_player` or `c2c_staff`.
      if (outcome.status === "answered" && (parsed.name === "bind" || parsed.name === "prism.bind")) {
        defer(
          syncQqBotPanelsForShop(env, loaded, client, { scopes: ["c2c"] }).catch((error) =>
            log.warn("failed to auto-sync c2c panels after /bind", {
              event: "qq_bot_c2c_panel_autosync_failed",
              userOpenId,
              error,
            }),
          ),
        );
      }
    } catch (error) {
      log.error(`qq bot command ${parsed.name} failed`, {
        event: "qq_bot_command_failed",
        shopId: loaded.shopId,
        botId: loaded.bot.id,
        command: parsed.name,
        error,
      });
      says = [{ message: [{ text: "操作失败，请稍后再试。" }] }];
    }
  }

  const useRich = loaded.qqOfficial.richMessages !== false;
  const isAdminGroup = !isPrivate
    ? Boolean(loaded.qqOfficial.knownGroups?.find((g) => g.groupOpenId === groupOpenId)?.showAdminCommands)
    : false;
  const defaultQuickKeyboard = useRich
    ? buildQqQuickActionsKeyboard({
        quickActions: loaded.qqOfficial.quickActions,
        isPrivate,
        playerCommands: loaded.bot.config.playerCommands,
        isStaff: isStaffUser,
        isAdminGroup,
        commandAliases: loaded.bot.config.commandAliases,
      })
    : undefined;

  const nameDisplayMode = loaded.qqOfficial.nameDisplayMode ?? "group_card";
  for (let i = 0; i < says.length; i++) {
    const say = says[i]!;
    const targetDest = say.to ? parseQqDestination(say.to) : null;
    const renderGroupOpenId = targetDest
      ? (targetDest.kind === "group" ? targetDest.openId : undefined)
      : (!isPrivate ? groupOpenId : undefined);
    const text = renderQqBotMessage(say.message, { nameDisplayMode, groupOpenId: renderGroupOpenId }).trim();
    const images = extractQqBotImages(say.message);
    const isLastSay = i === says.length - 1;
    const sameChannel = !say.to || say.to === channel;
    const passiveMsgId = sameChannel ? msgId : undefined;
    const passiveEventId = sameChannel && !passiveMsgId ? eventId : undefined;
    const entityActions = useRich && say.actions?.length
      ? say.actions.filter(isEntitySpecificReplyAction)
      : [];
    const entityKeyboard = entityActions.length > 0
      ? buildQqKeyboardFromActions(entityActions, isPrivate)
      : undefined;
    const prefixButtons =
      entityKeyboard && "content" in entityKeyboard
        ? entityKeyboard.content.rows.flatMap((row) => row.buttons)
        : undefined;
    const keyboard = !useRich || !sameChannel
      ? undefined
      : prefixButtons && prefixButtons.length > 0
        ? buildQqQuickActionsKeyboard({
            quickActions: loaded.qqOfficial.quickActions,
            isPrivate,
            playerCommands: loaded.bot.config.playerCommands,
            isStaff: isStaffUser,
            isAdminGroup,
            commandAliases: loaded.bot.config.commandAliases,
            prefixButtons,
          })
        : isLastSay
          ? defaultQuickKeyboard
          : undefined;

    if (text) {
      try {
        if (useRich) {
          const renderedPlayerLabel = say.player?.player
            ? renderQqBotMessage(botMessage(say.player.player), {
                nameDisplayMode,
                groupOpenId: renderGroupOpenId,
              })
            : (say.player?.subject ? shortQqOpenIdLabel(say.player.subject) : "");
          const resolvedSayMarkdown = say.markdown?.trim()
            ? say.markdown.trim().replaceAll("{{PLAYER}}", renderedPlayerLabel)
            : "";
          const baseMarkdown =
            resolvedSayMarkdown ||
            formatQqMarkdownReply(text, {
              shopName: shop.name,
              commandName: parsed.name,
            });
          const markdown = isStaffUser && (say.staffPlayer || say.staffPlayers?.length)
            ? formatQqStaffEnrichedMarkdown({
                baseMarkdown,
                commandName: parsed.name,
                shopName: shop.name,
                shopCode: shop.public_id,
                appOrigin: env.APP_ORIGIN,
                isPrivate,
                commandAliases: loaded.bot.config.commandAliases,
                staffPlayer: say.staffPlayer,
                staffPlayers: say.staffPlayers,
              })
            : baseMarkdown;
          const richInput: QqRichMessageInput = {
            text,
            markdown,
            ...(sameChannel && keyboard ? { keyboard } : {}),
            ...(passiveMsgId ? { msgId: passiveMsgId } : {}),
            ...(passiveEventId ? { eventId: passiveEventId } : {}),
            ...(passiveMsgId || passiveEventId ? { nextSeq } : {}),
          };
          if (say.to) {
            await client.sendRichToDestination(say.to, richInput);
          } else if (isPrivate) {
            await client.sendRichPrivateMessage(userOpenId, richInput);
          } else {
            await client.sendRichGroupMessage(groupOpenId, richInput);
          }
        } else {
          const plainInput: QqSendMessageInput = {
            content: text,
            ...(passiveMsgId
              ? { msgId: passiveMsgId, msgSeq: nextSeq() }
              : passiveEventId
                ? { eventId: passiveEventId, msgSeq: nextSeq() }
                : {}),
          };
          if (say.to) {
            await client.sendToDestination(say.to, plainInput);
          } else if (isPrivate) {
            await client.sendPrivateMessage(userOpenId, plainInput);
          } else {
            await client.sendGroupMessage(groupOpenId, plainInput);
          }
        }
      } catch (error) {
        log.error("failed to send QQ Bot reply", {
          event: "qq_bot_reply_failed",
          shopId: loaded.shopId,
          botId: loaded.bot.id,
          channel,
          error,
        });
      }
    }

    if (images.length > 0) {
      await sendQqBotImages(
        client,
        { isPrivate, userOpenId, groupOpenId, to: say.to },
        images,
        { msgId: passiveMsgId, eventId: passiveEventId, nextSeq },
      );
    }
  }

  await createRuntimeBus({
    db: env.DB,
    env,
    shopId: loaded.shopId,
    via: { channel: "bot", resourceId: loaded.bot.id },
  })
    .signal({
      device: { id: loaded.bot.id },
      capability: "bot",
      name: "bot.command",
      payload: botCommandRecord(
        {
          name: parsed.name,
          args: parsed.args,
          from: { ...from, ...(from.name ? {} : { name: shortQqOpenIdLabel(userOpenId) }) },
          ...(parsed.target ? { target: parsed.target } : {}),
          channel,
          ...(groupName ? { groupName } : {}),
        },
        outcome,
      ),
    })
    .catch((error) =>
      log.error(`could not record qq bot command ${parsed.name}`, {
        event: "qq_bot_command_record_failed",
        shopId: loaded.shopId,
        botId: loaded.bot.id,
        command: parsed.name,
        error,
      }),
    );
}

/**
 * Handle a verified QQ Official Bot `op = 0` Dispatch event.
 * Supports:
 * - Group (`GROUP_AT_MESSAGE_CREATE`, `GROUP_MESSAGE_CREATE`) & C2C (`C2C_MESSAGE_CREATE`) commands
 * - Inline bubble button callbacks (`INTERACTION_CREATE` + `PUT /interactions/{interaction_id}`)
 * - Group & friend lifecycle events (`GROUP_ADD_ROBOT`, `GROUP_DEL_ROBOT`, `GROUP_MSG_REJECT`,
 *   `GROUP_MSG_RECEIVE`, `FRIEND_ADD`, `FRIEND_DEL`, `C2C_MSG_REJECT`, `C2C_MSG_RECEIVE`)
 *
 * Runs PRiSM commands directly inside the Worker without touching `ShopHub` DO.
 */
export async function handleQqWebhookDispatch(options: HandleQqDispatchOptions): Promise<void> {
  const { env, loaded, payload } = options;
  if (!loaded.bot.enabled) return;

  const eventType = payload.t;
  const data = payload.d;
  if (!eventType || !data || typeof data !== "object") return;

  const client = new QqBotOpenApiClient({
    appId: loaded.qqOfficial.appId,
    clientSecret: loaded.clientSecret,
    sandbox: loaded.qqOfficial.sandbox,
    fetch: options.fetch,
  });

  // 1. Inline chat bubble button callback (`INTERACTION_CREATE`).
  if (eventType === "INTERACTION_CREATE") {
    const rawInteractionId = typeof data.id === "string" ? data.id : "";
    const dedupKey = `${loaded.bot.id}:interaction:${rawInteractionId || payload.id || ""}`;
    if ((rawInteractionId || payload.id) && !markEventSeen(dedupKey)) return;

    // Immediately acknowledge within QQ's 3-second window so the button stops loading,
    // running concurrently with command execution to minimize end-to-end latency.
    const ackPromise = rawInteractionId
      ? client.respondInteraction(rawInteractionId, 0).catch((error) => {
          log.warn("failed to acknowledge QQ Bot interaction", {
            event: "qq_bot_interaction_ack_failed",
            botId: loaded.bot.id,
            interactionId: rawInteractionId,
            error,
          });
        })
      : Promise.resolve();

    const innerData = data.data && typeof data.data === "object" ? (data.data as Record<string, unknown>) : {};
    const resolved =
      innerData.resolved && typeof innerData.resolved === "object"
        ? (innerData.resolved as Record<string, unknown>)
        : {};
    const rawButtonData =
      (typeof resolved.button_data === "string" ? resolved.button_data : "") ||
      (typeof innerData.button_data === "string" ? innerData.button_data : "") ||
      (typeof data.button_data === "string" ? data.button_data : "");
    const commandText = rawButtonData.startsWith("cmd:") ? rawButtonData.slice(4).trim() : rawButtonData.trim();
    const parsed = commandText ? parseQqCommandText(commandText, undefined, loaded.bot.config.commandAliases) : null;
    if (!parsed) {
      await ackPromise;
      return;
    }

    const scene = typeof data.scene === "string" ? data.scene : "";
    const chatType = typeof data.chat_type === "number" ? data.chat_type : undefined;
    const isPrivate = scene === "c2c" || chatType === 2 || (!data.group_openid && typeof data.user_openid === "string");
    const groupOpenId = !isPrivate && typeof data.group_openid === "string" ? data.group_openid : "";
    const userOpenId = isPrivate
      ? (typeof data.user_openid === "string" ? data.user_openid : "")
      : (typeof data.group_member_openid === "string"
          ? data.group_member_openid
          : typeof data.user_openid === "string"
            ? data.user_openid
            : "");
    if (!userOpenId || (!isPrivate && !groupOpenId)) {
      await ackPromise;
      return;
    }

    await Promise.all([
      ackPromise,
      executeQqCommandAndReply({
        env,
        loaded,
        client,
        parsed,
        isPrivate,
        userOpenId,
        groupOpenId,
        eventId: payload.id,
        waitUntil: options.waitUntil,
      }),
    ]);
    return;
  }

  // 2. Group & Friend lifecycle events.
  if (
    eventType === "GROUP_ADD_ROBOT" ||
    eventType === "GROUP_DEL_ROBOT" ||
    eventType === "GROUP_MSG_REJECT" ||
    eventType === "GROUP_MSG_RECEIVE"
  ) {
    const groupOpenId = typeof data.group_openid === "string" ? data.group_openid.trim() : "";
    if (!groupOpenId) return;
    const dedupKey = `${loaded.bot.id}:lifecycle:${payload.id || `${eventType}:${groupOpenId}:${String(data.timestamp ?? "")}`}`;
    if (!markEventSeen(dedupKey)) return;

    const nowIso = new Date().toISOString();
    if (eventType === "GROUP_ADD_ROBOT") {
      const groupInfo = await client.getGroupInfo(groupOpenId);
      const fetchedName = groupInfo?.group_name?.trim() || undefined;
      await updateQqBotKnownGroups(env.DB, loaded.shopId, loaded.bot.id, (groups) => {
        const prev = groups.find((g) => g.groupOpenId === groupOpenId);
        const rest = groups.filter((g) => g.groupOpenId !== groupOpenId);
        return [
          {
            groupOpenId,
            ...(prev?.name || fetchedName ? { name: prev?.name || fetchedName } : {}),
            joinedAt: nowIso,
            rejectProactive: false,
            showAdminCommands: prev?.showAdminCommands ?? false,
          },
          ...rest,
        ];
      }).catch((error) =>
        log.warn("failed to record known QQ group", { event: "qq_bot_known_group_failed", groupOpenId, error }),
      );

      if (loaded.qqOfficial.welcomeEnabled !== false) {
        const shopRow = await readTenantShop(env.DB, loaded.shopId);
        const shopName = shopRow?.name || loaded.bot.name || "PRiSM";
        const welcome = buildQqWelcomeReply({
          shopName,
          isPrivate: false,
          playerCommands: loaded.bot.config.playerCommands,
          commandAliases: loaded.bot.config.commandAliases,
          quickActions: loaded.qqOfficial.quickActions,
        });
        let seq = 1;
        try {
          if (loaded.qqOfficial.richMessages !== false) {
            await client.sendRichGroupMessage(groupOpenId, {
              text: welcome.text,
              markdown: welcome.markdown,
              keyboard: welcome.keyboard,
              ...(payload.id ? { eventId: payload.id, nextSeq: () => seq++ } : {}),
            });
          } else {
            await client.sendGroupMessage(groupOpenId, {
              content: welcome.text,
              ...(payload.id ? { eventId: payload.id, msgSeq: seq++ } : {}),
            });
          }
        } catch (error) {
          log.warn("failed to send QQ Bot group welcome", { event: "qq_bot_welcome_failed", groupOpenId, error });
        }
      }
      return;
    }

    if (eventType === "GROUP_DEL_ROBOT") {
      await updateQqBotKnownGroups(env.DB, loaded.shopId, loaded.bot.id, (groups) =>
        groups.filter((g) => g.groupOpenId !== groupOpenId),
      ).catch(() => {});
      return;
    }

    const rejectProactive = eventType === "GROUP_MSG_REJECT";
    await updateQqBotKnownGroups(env.DB, loaded.shopId, loaded.bot.id, (groups) => {
      const exists = groups.some((g) => g.groupOpenId === groupOpenId);
      if (exists) {
        return groups.map((g) => (g.groupOpenId === groupOpenId ? { ...g, rejectProactive } : g));
      }
      return [{ groupOpenId, joinedAt: nowIso, rejectProactive, showAdminCommands: false }, ...groups];
    }).catch(() => {});
    return;
  }

  if (
    eventType === "FRIEND_ADD" ||
    eventType === "FRIEND_DEL" ||
    eventType === "C2C_MSG_REJECT" ||
    eventType === "C2C_MSG_RECEIVE"
  ) {
    const userOpenId = typeof data.openid === "string"
      ? data.openid.trim()
      : typeof data.user_openid === "string"
        ? data.user_openid.trim()
        : "";
    if (!userOpenId) return;
    const dedupKey = `${loaded.bot.id}:lifecycle:${payload.id || `${eventType}:${userOpenId}:${String(data.timestamp ?? "")}`}`;
    if (!markEventSeen(dedupKey)) return;

    log.info(`QQ Bot C2C lifecycle event: ${eventType}`, {
      event: "qq_bot_c2c_lifecycle",
      botId: loaded.bot.id,
      eventType,
    });

    if (eventType === "FRIEND_ADD" && loaded.qqOfficial.welcomeEnabled !== false) {
      const shopRow = await readTenantShop(env.DB, loaded.shopId);
      const shopName = shopRow?.name || loaded.bot.name || "PRiSM";
      const welcome = buildQqWelcomeReply({
        shopName,
        isPrivate: true,
        playerCommands: loaded.bot.config.playerCommands,
        commandAliases: loaded.bot.config.commandAliases,
        quickActions: loaded.qqOfficial.quickActions,
      });
      let seq = 1;
      try {
        if (loaded.qqOfficial.richMessages !== false) {
          await client.sendRichPrivateMessage(userOpenId, {
            text: welcome.text,
            markdown: welcome.markdown,
            keyboard: welcome.keyboard,
            ...(payload.id ? { eventId: payload.id, nextSeq: () => seq++ } : {}),
          });
        } else {
          await client.sendPrivateMessage(userOpenId, {
            content: welcome.text,
            ...(payload.id ? { eventId: payload.id, msgSeq: seq++ } : {}),
          });
        }
      } catch (error) {
        log.warn("failed to send QQ Bot friend welcome", { event: "qq_bot_welcome_failed", error });
      }
    }
    return;
  }

  // 3. Standard Group & C2C message commands.
  if (
    eventType !== "GROUP_AT_MESSAGE_CREATE" &&
    eventType !== "GROUP_MESSAGE_CREATE" &&
    eventType !== "C2C_MESSAGE_CREATE"
  ) {
    return;
  }

  const msgId = typeof data.id === "string" ? data.id : "";
  const dedupKey = `${loaded.bot.id}:${msgId || payload.id || ""}`;
  if ((msgId || payload.id) && !markEventSeen(dedupKey)) return;

  const content = typeof data.content === "string" ? data.content : "";
  const mentions = Array.isArray(data.mentions) ? (data.mentions as QqEventMention[]) : undefined;
  const author = (data.author && typeof data.author === "object" ? data.author : {}) as QqEventAuthor;
  const isPrivate = eventType === "C2C_MESSAGE_CREATE";
  const userOpenId = isPrivate
    ? (author.user_openid || author.id || "")
    : (author.member_openid || author.id || "");
  const groupOpenId = !isPrivate && typeof data.group_openid === "string" ? data.group_openid : "";
  if (!userOpenId || (!isPrivate && !groupOpenId)) return;

  const parsed = parseQqCommandText(content, mentions, loaded.bot.config.commandAliases);
  if (!parsed) {
    if (isPrivate && content.trim()) {
      await client
        .sendPrivateMessage(userOpenId, {
          content: "我是自动服务机器人，私聊仅支持查询指令（发送 / 查看）；入场、绑定或联系店员请前往店铺 QQ 群或店铺网页。",
          ...(msgId ? { msgId, msgSeq: 1 } : {}),
        })
        .catch(() => {});
    }
    return;
  }

  // Opportunistically record any group we receive commands from if not already in `knownGroups`.
  if (!isPrivate && groupOpenId && !loaded.qqOfficial.knownGroups?.some((g) => g.groupOpenId === groupOpenId)) {
    const recordGroup = (async () => {
      const groupInfo = await client.getGroupInfo(groupOpenId);
      const fetchedName = groupInfo?.group_name?.trim() || undefined;
      await updateQqBotKnownGroups(env.DB, loaded.shopId, loaded.bot.id, (groups) => {
        if (groups.some((g) => g.groupOpenId === groupOpenId)) return groups;
        return [
          {
            groupOpenId,
            ...(fetchedName ? { name: fetchedName } : {}),
            joinedAt: new Date().toISOString(),
            rejectProactive: false,
            showAdminCommands: false,
          },
          ...groups,
        ];
      });
    })().catch(() => {});
    if (options.waitUntil) {
      options.waitUntil(recordGroup);
    } else {
      await recordGroup;
    }
  }

  const rawGroupCard = !isPrivate ? author.member_nickname?.trim() || undefined : undefined;
  const rawNickname = author.username?.trim() || undefined;
  const identityNameEntries: IdentityDisplayNameEntry[] = [];
  if (rawNickname) identityNameEntries.push({ key: DEFAULT_IDENTITY_NAME_KEY, value: rawNickname });
  if (rawGroupCard && groupOpenId) {
    identityNameEntries.push({ key: groupIdentityNameKey(groupOpenId), value: rawGroupCard });
  }
  const authorName = rawNickname || rawGroupCard;
  await executeQqCommandAndReply({
    env,
    loaded,
    client,
    parsed,
    isPrivate,
    userOpenId,
    groupOpenId,
    authorName,
    msgId,
    waitUntil: options.waitUntil,
    sendTypingIndicator: isPrivate,
  });

  // Record both global QQ nickname (`default`) and per-group card (`group:<groupOpenId>`) after command execution
  // so a `/bind` command immediately persists both keys into `player_identities.display_name`.
  if (identityNameEntries.length > 0) {
    const persistNames = recordChatNames(env, loaded.shopId, [
      { provider: QQ_BOT_PROVIDER, subject: userOpenId, entries: identityNameEntries },
    ]).catch(() => {});
    if (options.waitUntil) {
      options.waitUntil(persistNames);
    } else {
      await persistNames;
    }
  }
}

/* ------------------------ proactive announcements ------------------------- */

async function isPrivacyActiveForAnnouncement(
  db: D1DatabaseLike,
  shopId: string,
  announcement: Announcement,
): Promise<boolean> {
  const playerId = announcement.player?.playerId;
  if (!playerId) return false;
  const setting = await db
    .prepare("SELECT json_extract(value_json, '$.enabled') AS enabled FROM app_settings WHERE shop_id = ? AND key = 'privacy.mode'")
    .bind(shopId)
    .first<{ enabled: number | boolean | null }>();
  if (!setting || (setting.enabled !== 1 && setting.enabled !== true)) return false;
  if (announcement.player?.privacyMode !== undefined) return !!announcement.player.privacyMode;
  const row = await db
    .prepare("SELECT privacy_mode FROM players WHERE shop_id = ? AND id = ?")
    .bind(shopId, playerId)
    .first<{ privacy_mode: number }>();
  return Boolean(row?.privacy_mode);
}

/**
 * Deliver a shop announcement directly to all enabled QQ Official Bots in the shop
 * via HTTPS OpenAPI, without invoking `ShopHub` Durable Object.
 */
export async function deliverQqOfficialAnnouncements(
  env: Env,
  shopId: string,
  announcement: Announcement,
  fetchImpl?: QqFetchFn,
): Promise<void> {
  if (!env.DB || !env.URL_ENCRYPTION_KEY) return;
  const bots = await listShopQqOfficialBots(env.DB, shopId, env.URL_ENCRYPTION_KEY);
  if (!bots.length) return;

  const privacyActive = await isPrivacyActiveForAnnouncement(env.DB, shopId, announcement);

  for (const loaded of bots) {
    const sameBot = announcement.botId === loaded.bot.id;
    if (sameBot && !announcement.botChannel) continue;
    const skip = sameBot ? announcement.botChannel : undefined;

    const deliveries = announcementDeliveries(loaded.bot.config.announceGroups, {
      key: announcement.key,
      via: announcement.via ?? null,
    });
    if (!deliveries.length) continue;

    const rejectedGroupIds = new Set(
      (loaded.qqOfficial.knownGroups ?? [])
        .filter((g) => g.rejectProactive)
        .map((g) => g.groupOpenId),
    );
    const adminGroupIds = new Set(
      (loaded.qqOfficial.knownGroups ?? [])
        .filter((g) => g.showAdminCommands)
        .map((g) => g.groupOpenId),
    );

    const client = new QqBotOpenApiClient({
      appId: loaded.qqOfficial.appId,
      clientSecret: loaded.clientSecret,
      sandbox: loaded.qqOfficial.sandbox,
      fetch: fetchImpl,
    });
    const useRich = loaded.qqOfficial.richMessages !== false;
    const attachBroadcastQuickActions = useRich && loaded.qqOfficial.broadcastQuickActions !== false;
    let staffOpenIds: Set<string> | null = null;
    if (attachBroadcastQuickActions) {
      const view = await botConfigView(env.DB, shopId, loaded.bot).catch(() => null);
      staffOpenIds = new Set(
        (view?.staff ?? [])
          .filter((s) => s.provider === QQ_BOT_PROVIDER)
          .map((s) => s.subject),
      );
    }

    for (const { to, templates, ignorePrivacyMode } of deliveries) {
      const destinations = to.filter((dest) => {
        if (skip && dest === skip) return false;
        const parsed = parseQqDestination(dest);
        if (!parsed) return false;
        if (parsed.kind === "group" && rejectedGroupIds.has(parsed.openId)) return false;
        return true;
      });
      if (!destinations.length) continue;

      const rawMessage = announcementMessage(announcement, templates);
      const message = privacyActive && !ignorePrivacyMode && announcement.player
        ? maskBotMessagePlayers(rawMessage, (player) => player.playerId === announcement.player!.playerId)
        : rawMessage;

      for (const destination of destinations) {
        const parsedDest = parseQqDestination(destination);
        const content = renderQqBotMessage(message, {
          nameDisplayMode: loaded.qqOfficial.nameDisplayMode,
          groupOpenId: parsedDest?.kind === "group" ? parsedDest.openId : undefined,
        }).trim();
        if (!content) continue;
        const keyboard = attachBroadcastQuickActions && parsedDest
          ? buildQqQuickActionsKeyboard({
              quickActions: loaded.qqOfficial.quickActions,
              isPrivate: parsedDest.kind === "private",
              playerCommands: loaded.bot.config.playerCommands,
              isStaff: parsedDest.kind === "private" && Boolean(staffOpenIds?.has(parsedDest.openId)),
              isAdminGroup: parsedDest.kind === "group" && adminGroupIds.has(parsedDest.openId),
              commandAliases: loaded.bot.config.commandAliases,
            })
          : undefined;
        try {
          if (useRich) {
            await client.sendRichToDestination(destination, {
              text: content,
              markdown: formatQqMarkdownReply(content, { title: "📢 店铺播报" }),
              ...(keyboard ? { keyboard } : {}),
            });
          } else {
            await client.sendToDestination(destination, { content });
          }
        } catch (error) {
          log.error("failed to deliver QQ Bot announcement", {
            event: "qq_bot_announcement_failed",
            shopId,
            botId: loaded.bot.id,
            destination,
            key: announcement.key,
            error,
          });
        }
      }
    }
  }
}
