/**
 * What a shop bot's commands do. The bot forwards a player's command as it was
 * typed (`command` frames, `durable-objects/shop-hub-bot.ts`); the shop hub
 * runs it here and sends what it returns as `say` frames. Who may run what is
 * decided here too: read-only mode, staff acting for someone else, whether
 * entering through this bot bills.
 *
 * Like `MachineRelay`, nothing here goes through the platform's HTTP routes:
 * the commands use the shop's services directly, and `bot-replies.ts` words
 * the result. The routes stay for bots that predate commands.
 */
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import {
  PrismDomainError,
  addCents,
  botCommandDisplayLabel,
  botMessage,
  canonicalBotCommand,
  centsOf,
  isZeroCents,
  renderBotReplyTemplate,
  resolveBotCommand,
  yuanOf,
  type BotMessage,
  type BotReplyAction,
} from "@prism/core";
import type { Env, PrismAppDependencies, TenantShop } from "../bindings.js";
import { jsonError } from "../http.js";
import { domainErrorStatus } from "../http-errors.js";
import type { ChatIdentity } from "../durable-objects/shop-hub-bot.js";
import { confirmBinding } from "../routes/shops/binding.js";
import { tableState, moveTable } from "../routes/platform/table.js";
import { loadScannedResource } from "../routes/platform/resource-ticket.js";
import { assertNotBanned } from "../routes/platform/machine-login.js";
import {
  toBillingChangeView,
  toDeviceCommandView,
  toPlayerCheckoutPreviewView,
  toPlayerCheckoutResultView,
  toRedeemGiftView,
} from "../routes/shops/views.js";
import type { BotResource, botConfigView } from "./bot.js";
import {
  ENTRY_DOOR_FAILED,
  deviceActionMessage,
  deviceStatesMessage,
  entryMessage,
  errorReply,
  historyMessage,
  itemsMessage,
  forPlayer,
  tableJoinedMessage,
  tableLeftMessage,
  tableListMessage,
  receiptMarkdown,
  receiptMessage,
  redeemMessage,
  settledAsPreview,
  walletAdjustedMessage,
  walletMessage,
  resolveBotReplyTarget,
  type Addressee,
  type Refusal,
} from "./bot-replies.js";
import { loadResources, matchesRef } from "./resource.js";
import { rosterMessage } from "./roster.js";
import { listKiosks, parseRestock, stockMessage } from "./bot-stock.js";
import { commitStockAdjustment, readShopStock, SHOP_STOCK_LIMIT } from "./shop-stock.js";
import { ACCOUNT_PROFILES_SQL } from "./account-profiles.js";
import type { ShopPermission } from "@prism/core";
import { writableStaffOfAccount } from "../middleware/auth.js";
import { eventPlayer } from "./shop-events.js";
import { listShopOperationEvents } from "../events/operation-history.js";
import { notifyBotsChanged } from "../durable-objects/shop-hub-client.js";
import { logger } from "../log.js";

const log = logger("bot");

/** What the bot is told, as `GET integration/bot` reads it; the hub keeps it until the bot's settings change. */
export type BotView = Awaited<ReturnType<typeof botConfigView>>;

export type BotCommandContext = {
  name: string;
  env: Env;
  waitUntil(promise: Promise<unknown>): void;
  shop: TenantShop;
  deps: PrismAppDependencies;
  bot: BotResource;
  view: BotView;
  from: ChatIdentity;
  /** Whom the command is for: the person it named, otherwise who sent it. */
  who: ChatIdentity;
  /** Someone else was named: only staff come this far. */
  onBehalf: boolean;
  channel: string;
  /** Resolved per-group (or bot-level) reply templates for this channel. */
  replyTemplates?: Record<string, string>;
  /** Whether the matched reply group ignores player privacy mode in this channel. */
  ignorePrivacyMode?: boolean;
};

export type StaffPlayerRef = {
  playerId: string;
  displayName: string;
  detail?: string;
};

/** Something to say: where (by default where the command was said) and what. */
export type Say = {
  to?: string;
  message: BotMessage;
  /** Optional subject player for rendering display name + PRiSM ID in rich Markdown cards. */
  player?: Addressee;
  /** Optional rich Markdown rendering for Markdown-capable channels (e.g. QQ Official Bot). */
  markdown?: string;
  /** Optional platform-agnostic contextual actions rendered as inline bubble buttons on QQ Official Bot. */
  actions?: BotReplyAction[];
  /** Single target player referenced by a staff command/query (for adapter quick actions & deep links). */
  staffPlayer?: StaffPlayerRef;
  /** Ordered player list for staff `/list` or `/events` replies (for adapter clickable IDs & deep links). */
  staffPlayers?: StaffPlayerRef[];
};

type BotCommand = {
  /** Starts billing, settles a bill or drives a device: read-only mode leaves it to staff. */
  effect?: boolean;
  /** Starts this bot's plan, which there is none of when its resource group is free. */
  entry?: boolean;
  /** May be run for someone else, by staff; `required` when it must be. */
  target?: "optional" | "required";
  /** A staff command: only staff run it, and only while the bot's staff commands are on. */
  staffOnly?: boolean;
  run(ctx: BotCommandContext, args: string[]): Promise<Say[]>;
};

const DEFAULT_READ_ONLY_NOTICE = "请扫描店内二维码或碰 NFC，在网页或 App Clip 里入场、结账和操作设备。";
const RESOURCE_NOT_BILLED_NOTICE = "这里不计费，无需入场";
const GENERIC_FAILURE = "操作失败，请稍后再试。";

const saying = (
  message: BotMessage,
  extras?: {
    player?: Addressee;
    markdown?: string;
    actions?: BotReplyAction[];
    staffPlayer?: StaffPlayerRef;
    staffPlayers?: StaffPlayerRef[];
  },
): Say[] => [
  {
    message,
    ...(extras?.player ? { player: extras.player } : {}),
    ...(extras?.markdown ? { markdown: extras.markdown } : {}),
    ...(extras?.actions?.length ? { actions: extras.actions } : {}),
    ...(extras?.staffPlayer ? { staffPlayer: extras.staffPlayer } : {}),
    ...(extras?.staffPlayers?.length ? { staffPlayers: extras.staffPlayers } : {}),
  },
];

function hasCustomTemplate(ctx: BotCommandContext, scene: string): boolean {
  const key = `${canonicalBotCommand(ctx.name)}.${scene}`;
  const templates = ctx.replyTemplates ?? ctx.bot.config.replyTemplates;
  return typeof templates?.[key] === "string" && templates[key]!.trim().length > 0;
}

function cmdSlash(ctx: BotCommandContext, id: Parameters<typeof botCommandDisplayLabel>[0]): string {
  return `/${botCommandDisplayLabel(id, ctx.bot.config.commandAliases)}`;
}

const LOGOUT_CONFIRM = {
  content: "确认要退场并结账吗？",
  confirmText: "确认",
  cancelText: "取消",
} as const;

function formatReceiptMarkdown(
  view: Record<string, any>,
  options: { shopName: string; title: string; preview: boolean; currency: string },
): string {
  const sp = view.settlementPreview ?? {};
  const total = sp.total ?? 0;
  const subtotal = sp.subtotal ?? total;
  const sessions = Array.isArray(view.sessionPreviews) ? (view.sessionPreviews as Record<string, any>[]) : [];
  const capAdj = Array.isArray(view.pricingCapAdjustments) ? (view.pricingCapAdjustments as Record<string, any>[]) : [];
  const checkoutAdj = Array.isArray(view.checkoutAdjustments) ? (view.checkoutAdjustments as Record<string, any>[]) : [];

  const lines: string[] = [
    `### ${options.preview ? "🧾" : "✅"} ${options.shopName} · ${options.title}`,
    `> **${options.preview ? "预计合计" : "本次实付"}：${total} ${options.currency}**` +
      (Number(subtotal) !== Number(total) ? `（原价 ${subtotal} ${options.currency}）` : ""),
  ];

  if (sessions.length > 0) {
    lines.push("", "**计费明细**");
    for (const s of sessions) {
      const plan = s.planName || s.pricingConfigName || "入场计费";
      const mins = Math.max(0, Math.floor(Number(s.elapsedMinutes ?? s.durationMinutes ?? 0)));
      const dur = mins >= 60 ? `${Math.floor(mins / 60)}小时${mins % 60}分` : `${mins}分钟`;
      const amount = s.total ?? s.subtotal ?? 0;
      lines.push(`- **${plan}** · ${dur} · ${amount} ${options.currency}`);
    }
  } else {
    lines.push("- 当前没有进行中的计费记录");
  }

  const adjustments = [...capAdj, ...checkoutAdj];
  if (adjustments.length > 0) {
    lines.push("", "**优惠与调整**");
    for (const adj of adjustments) {
      const label = adj.label || "费用调整";
      const amt = Number(adj.amount ?? 0);
      lines.push(`- ${label}：${amt > 0 ? `+${amt}` : amt} ${options.currency}`);
    }
  }

  if (!options.preview && sp.balanceAfter !== undefined) {
    lines.push("", `> 扣款后余额：**${sp.balanceAfter} ${options.currency}**`);
  }

  return lines.join("\n");
}

function formatWalletMarkdown(
  rows: Array<{ type?: string; quantity?: number }>,
  options: { shopName: string; currency: string; playerLabel?: string },
): string {
  let paid = 0;
  let free = 0;
  for (const row of rows) {
    const qty = Number(row.quantity ?? 0);
    if (row.type === "paid") paid += qty;
    else if (row.type === "free") free += qty;
    else paid += qty;
  }
  const total = Math.round((paid + free) * 100) / 100;
  return [
    `**💰 钱包余额** · ${options.shopName}`,
    ...(options.playerLabel ? [`> **玩家**：${options.playerLabel}`] : []),
    `> **可用总额**：**${total} ${options.currency}**`,
    `付费：**${Math.round(paid * 100) / 100}** ${options.currency} · 赠送：**${Math.round(free * 100) / 100}** ${options.currency}`,
  ].join("\n");
}

function formatDevicesMarkdown(
  states: Array<{ deviceId: string; label?: string; state?: string; status?: string }>,
  options: { shopName: string; filterName?: string },
): string {
  const header = options.filterName
    ? `**🕹️ 设备状态** · ${options.filterName}`
    : `**🕹️ 设备状态** · ${options.shopName}`;
  if (!states.length) {
    return `${header}\n> ${options.filterName ? `未找到名为「${options.filterName}」的设备` : "当前没有已绑定电源的设备"}`;
  }
  const lines = [header];
  for (const d of states) {
    const name = d.label || d.deviceId;
    const isOffline = d.status === "offline" || d.state === "unknown";
    const isOn = !isOffline && d.state === "on";
    const badge = isOffline ? "🟡 离线" : isOn ? "🟢 运行中" : "⚪ 已关机";
    lines.push(`**${name}** · ${badge}`);
  }
  return lines.join("\n");
}

function formatTablesMarkdown(
  tables: Array<{ name: string; capacity: number; seats: Array<{ name?: string; playing?: boolean }> }>,
  options: { shopName: string },
): string {
  const header = `**🀄 桌游桌状态（${tables.length} 桌）** · ${options.shopName}`;
  if (!tables.length) {
    return `${header}\n> 当前没有可用的桌游桌`;
  }
  const lines = [header];
  for (const t of tables) {
    const count = t.seats.length;
    const cap = t.capacity || 4;
    const playing = t.seats.some((s) => s.playing);
    const status = count === 0 ? "🟢 空闲" : playing ? "🔴 对局中" : count >= cap ? "🟠 已满员" : "🟡 等位中";
    const names = t.seats.map((s) => s.name || "玩家").join("、");
    lines.push(`**${t.name}**（${count}/${cap}）· ${status}${names ? ` · ${names}` : ""}`);
  }
  return lines.join("\n");
}

function messageFor(ctx: BotCommandContext, scene: string, message: BotMessage, values: Parameters<typeof renderBotReplyTemplate>[3] = {}): BotMessage {
  return renderBotReplyTemplate(`${canonicalBotCommand(ctx.name)}.${scene}`, ctx.replyTemplates ?? ctx.bot.config.replyTemplates, message, {
    result: message, receipt: message, reason: message, ...values,
  });
}

const answer = (
  ctx: BotCommandContext,
  scene: string,
  message: BotMessage,
  values: Parameters<typeof renderBotReplyTemplate>[3] = {},
  extras?: {
    player?: Addressee;
    markdown?: string;
    actions?: BotReplyAction[];
    staffPlayer?: StaffPlayerRef;
    staffPlayers?: StaffPlayerRef[];
  },
) =>
  saying(
    messageFor(ctx, scene, message, values),
    {
      ...(extras?.player ? { player: extras.player } : {}),
      ...(!hasCustomTemplate(ctx, scene) && extras?.markdown ? { markdown: extras.markdown } : {}),
      ...(extras?.actions?.length ? { actions: extras.actions } : {}),
      ...(extras?.staffPlayer ? { staffPlayer: extras.staffPlayer } : {}),
      ...(extras?.staffPlayers?.length ? { staffPlayers: extras.staffPlayers } : {}),
    },
  );
const notice = (ctx: BotCommandContext, text: string) => answer(ctx, "notice", botMessage(text));

/* ------------------------------- who ------------------------------------- */

function identityInput(ctx: BotCommandContext) {
  return {
    identity: { provider: ctx.who.provider, subject: ctx.who.subject },
    autoRegister: !!ctx.shop.auto_register,
    ...(ctx.who.name ? { displayName: ctx.who.name } : {}),
  };
}

async function addressee(ctx: BotCommandContext, playerId: string | null): Promise<Addressee> {
  return { player: await eventPlayer(ctx.env.DB, ctx.shop.id, playerId), provider: ctx.who.provider, subject: ctx.who.subject };
}

const isStaff = (view: BotView, identity: ChatIdentity) =>
  view.staff.some((staff) => staff.provider === identity.provider && staff.subject === identity.subject);

/** The staff the sender's chat account may change the shop as. */
async function botStaffId(ctx: BotCommandContext, permission?: ShopPermission): Promise<string | null> {
  const account = await ctx.env.DB.prepare(
    `SELECT a.user_id AS id, p.display_name AS displayName
     FROM player_identities i
     JOIN ${ACCOUNT_PROFILES_SQL} a ON a.shop_id = i.shop_id AND a.player_id = i.player_id
     JOIN players p ON p.shop_id = i.shop_id AND p.id = i.player_id
     WHERE i.shop_id = ? AND i.provider = ? AND i.subject = ?`,
  ).bind(ctx.shop.id, ctx.from.provider, ctx.from.subject).first<{ id: string; displayName: string }>();
  return account ? writableStaffOfAccount(ctx.env.DB, ctx.shop.id, account, permission) : null;
}

const runtime = (ctx: BotCommandContext) => ({ env: ctx.env, executionCtx: { waitUntil: ctx.waitUntil } });
/** Where what a command does comes from, for the facts it publishes: this bot. */
const botOrigin = (ctx: BotCommandContext) => ({ via: { channel: "bot" as const, resourceId: ctx.bot.id }, defer: ctx.waitUntil });

/* ------------------------------ commands --------------------------------- */

async function settled(ctx: BotCommandContext, result: Parameters<typeof toPlayerCheckoutResultView>[0], title: string): Promise<Say[]> {
  const view = toPlayerCheckoutResultView(result) as Record<string, any>;
  const previewShape = settledAsPreview(view);
  const who = await addressee(ctx, view.playerSettlement?.playerId ?? null);
  const readonly = ctx.view.settings.playerCommands === "readonly";
  const actions: BotReplyAction[] = [
    { id: "wallet", label: "钱包余额", command: cmdSlash(ctx, "wallet"), style: "primary", row: 0 },
    { id: "history", label: "游玩记录", command: cmdSlash(ctx, "history"), row: 0 },
    ...(readonly
      ? [{ id: "list", label: "在店名单", command: cmdSlash(ctx, "list"), row: 0 }]
      : [{ id: "login", label: "再次入场", command: cmdSlash(ctx, "login"), style: "primary" as const, row: 0 }]),
  ];
  return answer(
    ctx,
    "success",
    receiptMessage(previewShape, { title, preview: false, who, currency: ctx.view.currencyName, timeZone: ctx.shop.time_zone || "UTC" }),
    {},
    {
      player: who,
      markdown: receiptMarkdown(previewShape, {
        shopName: ctx.shop.name,
        title: "退场结算",
        preview: false,
        playerLabel: "{{PLAYER}}",
        currency: ctx.view.currencyName,
        timeZone: ctx.shop.time_zone || "UTC",
      }),
      actions,
    },
  );
}

async function deviceAction(
  ctx: BotCommandContext,
  type: string,
  target: { kind: "facility" | "game_machine"; ref: string },
  payload: Record<string, unknown> = {},
  options: { staffOverride?: boolean; onEntry?: boolean; count?: number } = {},
): Promise<BotMessage> {
  const action = await ctx.deps.integrationCommands.requestDeviceActionByIdentity({
    ...identityInput(ctx),
    ...(options.staffOverride ? { staffOverride: true } : {}),
    target,
    // The request says which bot it came through: it belongs to that bot's
    // history, and that bot does not announce it again after answering the
    // command itself (resources/shop-events.ts).
    action: { type: type as never, payload },
    via: { channel: "bot", resourceId: ctx.bot.id },
  });
  const view = toDeviceCommandView(action);
  if (view.status === "expired" || view.status === "rejected" || view.status === "pending") {
    log.warn(`bot ${ctx.bot.id} could not ${type} ${target.ref}: ${view.status}`, { event: "bot_device_command_failed", shopId: ctx.shop.id, botId: ctx.bot.id, type, target: target.ref, status: view.status, failure: (view.payload as Record<string, unknown> | null)?.executorFailure ?? null });
  }
  return deviceActionMessage(view, { type, ref: target.ref, count: options.count, onEntry: options.onEntry }, ctx.replyTemplates ?? ctx.bot.config.replyTemplates);
}

async function doorCode(ctx: BotCommandContext, onEntry: boolean): Promise<BotMessage> {
  const door = ctx.view.door!;
  try {
    return await deviceAction(ctx, "door.open", { kind: "facility", ref: door.id }, {}, { onEntry });
  } catch (error) {
    if (onEntry) return messageFor({ ...ctx, name: "lock" }, "error", botMessage(ENTRY_DOOR_FAILED));
    throw error;
  }
}

function power(state: "on" | "off"): BotCommand {
  return {
    effect: true,
    async run(ctx, [ref]) {
      if (!ref?.trim()) return notice(ctx, "请指定设备");
      // Switching off may be staff's alone; staff then act as staff, not as a player.
      const staffOnly = state === "off" && !!ctx.view.settings.powerOffStaffOnly;
      if (staffOnly && !isStaff(ctx.view, ctx.from)) return notice(ctx, "关闭失败，权限不足");
      return saying(await deviceAction(ctx, `power.${state}`, { kind: "facility", ref: ref.trim() }, { state }, { staffOverride: staffOnly }));
    },
  };
}

function parseAmount(raw: string | undefined): number | null {
  const text = raw?.trim();
  if (!text) return null;
  const value = Number(text);
  return Number.isFinite(value) ? value : null;
}

async function addBalance(ctx: BotCommandContext, freeAmount: number, paidAmount: number, reason: string): Promise<Say[]> {
  const freeCents = centsOf(freeAmount);
  const paidCents = centsOf(paidAmount);
  const totalCents = addCents(freeCents, paidCents);
  if (isZeroCents(totalCents)) return notice(ctx, "金额必须大于 0");
  const free = yuanOf(freeCents);
  const paid = yuanOf(paidCents);
  await ctx.deps.integrationCommands.adjustWalletByIdentity({
    ...identityInput(ctx),
    amount: yuanOf(totalCents),
    freeAmount: free,
    paidAmount: paid,
    reason,
  });
  const player = await ctx.deps.integrationCommands.resolvePlayerByIdentity(identityInput(ctx));
  return answer(ctx, "success", walletAdjustedMessage(await addressee(ctx, player.id), { free, paid }, ctx.view.currencyName));
}

async function listTables(ctx: BotCommandContext) {
  return (await loadResources(ctx.env.DB, ctx.shop.id, ctx.env.URL_ENCRYPTION_KEY))
    .filter((resource) => resource.capabilities.has("table") && resource.enabled);
}

async function findTable(ctx: BotCommandContext, ref: string) {
  const table = (await listTables(ctx)).find((resource) => matchesRef(resource, ref));
  if (!table) jsonError(404, "没有找到这张桌游桌", "TABLE_NOT_FOUND");
  return (await loadScannedResource(runtime(ctx), ctx.shop.id, table.id))!;
}

/** The player a bot seats, as the platform knows them: refused while banned from the table or disabled. */
async function seatedPlayer(ctx: BotCommandContext, machineId: string, register: boolean) {
  await assertNotBanned(runtime(ctx), [["machine", machineId]]);
  const player = register
    ? await ctx.deps.integrationCommands.resolveOrRegisterPlayerByIdentity(identityInput(ctx))
    : await ctx.deps.integrationCommands.resolvePlayerByIdentity(identityInput(ctx));
  if (player.status !== "active") jsonError(403, "店铺玩家资格已停用", "PLAYER_DISABLED");
  return player;
}

const join: BotCommand = {
  effect: true,
  target: "optional",
  async run(ctx, [raw]) {
    const ref = raw?.trim();
    if (!ref) return notice(ctx, "请指定桌游桌，例如 /上桌 a；可先使用 /桌游列表 查看可用桌位。");
    const table = await findTable(ctx, ref);
    const player = await seatedPlayer(ctx, table.id, true);
    const moved = await moveTable(runtime(ctx), ctx.shop, table, player, { joining: true, onBehalf: true, body: {}, viewer: { playerId: player.id }, origin: botOrigin(ctx) });
    const message = tableJoinedMessage({ name: table.name, ...moved.table! });
    return answer(ctx, "success", ctx.onBehalf ? forPlayer(await addressee(ctx, player.id), message) : message);
  },
};

const entry = async (ctx: BotCommandContext): Promise<Say[]> => {
  const player = await ctx.deps.integrationCommands.resolveOrRegisterPlayerByIdentity(identityInput(ctx));
  const result = await ctx.deps.resourceBilling.activate({
    playerId: player.id,
    resourceId: ctx.bot.id,
    // Audit trail only: records which bot started this session.
    metadata: { createdBy: "integration", botResourceId: ctx.bot.id },
  });
  const planName = result.session.pricingConfigId
    ? (await ctx.deps.repositories.pricingConfigs.findById(result.session.pricingConfigId))?.name ?? null
    : null;
  const billing = toBillingChangeView(result);
  const created = result.created !== false;
  const stopped = billing.stopped as string[];
  const readonly = ctx.view.settings.playerCommands === "readonly";
  const entryActions: BotReplyAction[] = [
    { id: "billing", label: "预览账单", command: cmdSlash(ctx, "billing"), style: "primary", row: 0 },
    { id: "show", label: "设备状态", command: cmdSlash(ctx, "show"), row: 0 },
    { id: "wallet", label: "钱包余额", command: cmdSlash(ctx, "wallet"), row: 0 },
    ...(ctx.view.door && !readonly
      ? [{ id: "lock", label: "开门密码", command: cmdSlash(ctx, "lock"), style: "primary" as const, row: 1 }]
      : []),
    ...(!readonly
      ? [{ id: "logout", label: "退场结账", command: cmdSlash(ctx, "logout"), style: "danger" as const, confirm: LOGOUT_CONFIRM, row: 1 }]
      : []),
    { id: "list", label: "在店名单", command: cmdSlash(ctx, "list"), row: 1 },
  ];
  const who = await addressee(ctx, player.id);
  const entryMarkdown = [
    `**${created ? "🟢" : "ℹ️"} 入场打卡** · ${ctx.shop.name}`,
    `> **玩家**：{{PLAYER}}`,
    created
      ? `> **入场成功**${planName ? ` · 方案：**${planName}**` : ""}`
      : `> 当前已在${planName ? ` **${planName}** ` : "场"}中，无需重复入场`,
    ...(stopped.length ? [`已自动结束旧方案：${stopped.join("、")}`] : []),
    ...(created ? ["已开始计时计费，可随时点下方按钮查账或退场"] : []),
  ].join("\n");
  const says = answer(ctx, ctx.onBehalf ? (created ? "behalf" : "behalfAlready") : (created ? "success" : "already"),
    entryMessage({ created, planName, stopped }, who, ctx.onBehalf),
    { plan: planName ? `「${planName}」` : "场", stopped: stopped.length ? `\n结束方案：${stopped.join("、")}` : "" },
    { player: who, markdown: entryMarkdown, actions: entryActions });
  // Entering and getting the door code as one command, when the shop asks for it.
  // A door that fails must not undo an entry that succeeded.
  if (created && ctx.view.settings.doorPasswordOnEntry && ctx.view.door) says.push({ message: await doorCode(ctx, true) });
  return says;
};

export const botCommands: Record<string, BotCommand> = {
  bind: {
    async run(ctx, [code]) {
      await confirmBinding(
        runtime(ctx),
        ctx.shop,
        ctx.deps,
        {
          code,
          provider: ctx.from.provider,
          subject: ctx.from.subject,
          ...(ctx.from.name ? { displayName: ctx.from.name } : {}),
        },
        "integration",
      );
      // A staff member binding an identity changes who the bots treat as staff.
      notifyBotsChanged(ctx.env, ctx.shop.id, { waitUntil: ctx.waitUntil });
      return answer(ctx, "success", botMessage("绑定成功，请返回网页继续操作"));
    },
  },
  login: { effect: true, entry: true, target: "optional", run: entry },
  入场: { effect: true, entry: true, target: "optional", run: entry },
  logout: {
    effect: true,
    target: "optional",
    async run(ctx) {
      const result = await ctx.deps.integrationCommands.confirmCheckoutByIdentity(identityInput(ctx));
      return settled(ctx, result, "✅ 退场成功 · 结算账单");
    },
  },
  billing: {
    target: "optional",
    async run(ctx) {
      const result = await ctx.deps.integrationCommands.previewCheckoutByIdentity(identityInput(ctx));
      const view = toPlayerCheckoutPreviewView(result) as Record<string, any>;
      const who = await addressee(ctx, result.settlementPreview.playerId);
      const hasActive = Array.isArray(view.sessionPreviews) && view.sessionPreviews.length > 0;
      const readonly = ctx.view.settings.playerCommands === "readonly";
      const actions: BotReplyAction[] = [
        ...(hasActive && !readonly
          ? [{ id: "logout", label: "退场结账", command: cmdSlash(ctx, "logout"), style: "danger" as const, confirm: LOGOUT_CONFIRM, row: 0 }]
          : !hasActive && !readonly
            ? [{ id: "login", label: "立即入场", command: cmdSlash(ctx, "login"), style: "primary" as const, row: 0 }]
            : []),
        { id: "billing", label: "刷新账单", command: cmdSlash(ctx, "billing"), style: "primary", row: 0 },
        { id: "wallet", label: "钱包余额", command: cmdSlash(ctx, "wallet"), row: 0 },
      ];
      return answer(
        ctx,
        "success",
        receiptMessage(view, { title: "【结算账单】", preview: true, who, currency: ctx.view.currencyName, timeZone: ctx.shop.time_zone || "UTC" }),
        {},
        {
          player: who,
          markdown: receiptMarkdown(view, {
            shopName: ctx.shop.name,
            title: "账单预览",
            preview: true,
            playerLabel: "{{PLAYER}}",
            currency: ctx.view.currencyName,
            timeZone: ctx.shop.time_zone || "UTC",
          }),
          actions,
        },
      );
    },
  },
  wallet: {
    target: "optional",
    async run(ctx) {
      const [wallet, resolvedPlayer] = await Promise.all([
        ctx.deps.integrationCommands.getWalletByIdentity(identityInput(ctx)),
        ctx.deps.integrationCommands.resolvePlayerByIdentity(identityInput(ctx)).catch(() => null),
      ]);
      const who = resolvedPlayer ? await addressee(ctx, resolvedPlayer.id) : undefined;
      const rows = (wallet ?? []).map((entry: any) => ({ ...entry, quantity: yuanOf(entry.quantity) }));
      const readonly = ctx.view.settings.playerCommands === "readonly";
      const actions: BotReplyAction[] = [
        { id: "billing", label: "预览账单", command: cmdSlash(ctx, "billing"), style: "primary", row: 0 },
        { id: "items", label: "拥有物品", command: cmdSlash(ctx, "items"), row: 0 },
        { id: "history", label: "游玩记录", command: cmdSlash(ctx, "history"), row: 0 },
        ...(!readonly
          ? [{ id: "login", label: "入场打卡", command: cmdSlash(ctx, "login"), style: "primary" as const, row: 1 }]
          : []),
        { id: "redeem_cmd", label: "兑换礼物码", command: `${cmdSlash(ctx, "redeem")} `, kind: "command", row: 1 },
        { id: "bind_cmd", label: "绑定账号", command: `${cmdSlash(ctx, "bind")} `, kind: "command", row: 1 },
      ];
      return saying(
        walletMessage(rows, ctx.view.currencyName, ctx.replyTemplates ?? ctx.bot.config.replyTemplates),
        {
          ...(who ? { player: who } : {}),
          ...(!hasCustomTemplate(ctx, "success")
            ? {
                markdown: formatWalletMarkdown(rows, {
                  shopName: ctx.shop.name,
                  currency: ctx.view.currencyName,
                  ...(who ? { playerLabel: "{{PLAYER}}" } : {}),
                }),
              }
            : {}),
          actions,
        },
      );
    },
  },
  items: {
    target: "optional",
    async run(ctx) {
      const assets = JSON.parse(JSON.stringify(await ctx.deps.integrationCommands.getAssetsByIdentity(identityInput(ctx))));
      return answer(ctx, assets.holdings?.length ? "success" : "empty", itemsMessage(assets.holdings ?? [], ctx.shop.time_zone || "UTC"));
    },
  },
  history: {
    target: "optional",
    async run(ctx) {
      const history = JSON.parse(JSON.stringify(await ctx.deps.integrationCommands.getHistoryByIdentity(identityInput(ctx))));
      return answer(ctx, history.sessions?.length ? "success" : "empty", historyMessage(history.sessions ?? [], ctx.view.currencyName, ctx.shop.time_zone || "UTC"));
    },
  },
  redeem: {
    async run(ctx, [code]) {
      if (!code?.trim()) return notice(ctx, "请输入兑换码");
      const result = await ctx.deps.integrationCommands.redeemByIdentity({ ...identityInput(ctx), code: code.trim() });
      const granted = toRedeemGiftView(result).grantedAssets as Record<string, any>[];
      return answer(ctx, granted.length ? "success" : "empty", redeemMessage(granted));
    },
  },
  add: {
    target: "required",
    async run(ctx, [rawFree, rawPaid]) {
      const free = parseAmount(rawFree);
      if (free === null || free < 0) return notice(ctx, free !== null && free < 0 ? "金额不能为负数" : "金额必须大于 0");
      const hasPaid = rawPaid !== undefined && rawPaid.trim() !== "";
      const paid = hasPaid ? parseAmount(rawPaid) : 0;
      if (paid === null || paid < 0) return notice(ctx, paid !== null && paid < 0 ? "金额不能为负数" : "金额格式无效");
      return addBalance(ctx, free, paid, "Koishi 管理员增加余额");
    },
  },
  addx: {
    target: "required",
    async run(ctx, [rawPaid]) {
      const paid = parseAmount(rawPaid);
      if (paid === null || paid <= 0) return notice(ctx, "金额必须大于 0");
      return addBalance(ctx, 0, paid, "Koishi 管理员增加付费余额");
    },
  },
  del: {
    target: "required",
    async run(ctx, [raw]) {
      const amount = parseAmount(raw);
      if (amount === null || amount <= 0 || isZeroCents(centsOf(amount))) return notice(ctx, "金额必须大于 0");
      await ctx.deps.integrationCommands.adjustWalletByIdentity({
        ...identityInput(ctx),
        amount: -amount,
        reason: "Koishi 管理员扣除余额",
      });
      const player = await ctx.deps.integrationCommands.resolvePlayerByIdentity(identityInput(ctx));
      return answer(ctx, "success", walletAdjustedMessage(await addressee(ctx, player.id), -amount, ctx.view.currencyName));
    },
  },
  overwrite: {
    target: "required",
    async run(ctx, [raw, ...reason]) {
      const total = Number(raw);
      if (!Number.isFinite(total) || total < 0) return notice(ctx, "金额必须为非负数");
      const result = await ctx.deps.integrationCommands.checkoutWithOverrideByIdentity({
        ...identityInput(ctx),
        total,
        reason: reason.join(" ").trim() || "管理员调价",
      });
      return settled(ctx, result, "✅ 覆盖结账成功 · 结算账单");
    },
  },
  list: {
    async run(ctx, args) {
      const name = args.join(" ").trim();
      const staff = isStaff(ctx.view, ctx.from);
      const hidePrivate = !!ctx.shop.privacy_mode_enabled && !ctx.ignorePrivacyMode && !staff;
      const readonly = ctx.view.settings.playerCommands === "readonly";
      const actions: BotReplyAction[] = [
        { id: "list", label: "刷新名单", command: name ? `${cmdSlash(ctx, "list")} ${name}` : cmdSlash(ctx, "list"), style: "primary", row: 0 },
        { id: "show", label: "设备状态", command: cmdSlash(ctx, "show"), row: 0 },
        { id: "tables", label: "桌游桌位", command: cmdSlash(ctx, "table.list"), row: 0 },
        ...(!readonly
          ? [
              { id: "login", label: "入场打卡", command: cmdSlash(ctx, "login"), style: "primary" as const, row: 1 },
              { id: "logout", label: "退场结账", command: cmdSlash(ctx, "logout"), style: "danger" as const, confirm: LOGOUT_CONFIRM, row: 1 },
            ]
          : []),
        { id: "billing", label: "预览账单", command: cmdSlash(ctx, "billing"), row: 1 },
      ];
      const roster = name ? await ctx.deps.roster.only(name) : await ctx.deps.roster.list();
      if (name && !roster) jsonError(404, `找不到「${name}」`, "ROSTER_TARGET_NOT_FOUND");
      const staffPlayers: StaffPlayerRef[] | undefined = staff && roster
        ? (() => {
            const seen = new Set<string>();
            const list: StaffPlayerRef[] = [];
            const nowMs = Date.now();
            for (const group of roster.groups) {
              for (const member of group.members) {
                if (seen.has(member.playerId)) continue;
                seen.add(member.playerId);
                const mins = Math.max(0, Math.floor((nowMs - member.since.getTime()) / 60_000));
                const dur = mins >= 60 ? `${Math.floor(mins / 60)}h${mins % 60}m` : `${mins}m`;
                list.push({
                  playerId: member.playerId,
                  displayName: member.displayName || member.playerId,
                  detail: `${group.name} · ${dur}`,
                });
              }
            }
            return list;
          })()
        : undefined;
      return answer(
        ctx,
        "success",
        rosterMessage(roster!, !!name, { hidePrivate }),
        {},
        { actions, ...(staffPlayers?.length ? { staffPlayers } : {}) },
      );
    },
  },
  events: {
    staffOnly: true,
    async run(ctx, [rawLimit]) {
      const parsedLimit = rawLimit?.trim() ? Number.parseInt(rawLimit, 10) : 8;
      const limit = Number.isInteger(parsedLimit) && parsedLimit > 0 ? Math.min(parsedLimit, 15) : 8;
      const { events } = await listShopOperationEvents(ctx.env.DB, ctx.shop.id, {
        names: [
          "session.started",
          "session.stopped",
          "checkout.settled",
          "wallet.adjusted",
          "gift.redeemed",
          "player.changed",
          "seat.changed",
        ],
        limit,
      });
      if (!events.length) {
        return notice(ctx, "近期暂无店铺动态。");
      }
      const timeZone = ctx.shop.time_zone || "UTC";
      const fmtTime = (iso: string) => {
        try {
          return new Intl.DateTimeFormat("zh-CN", {
            timeZone,
            hour: "2-digit",
            minute: "2-digit",
            hour12: false,
          }).format(new Date(iso));
        } catch {
          return iso.slice(11, 16);
        }
      };
      const lines: string[] = [`📋 ${ctx.shop.name} · 近期动态（最近 ${events.length} 条）`];
      const staffPlayers: StaffPlayerRef[] = [];
      for (const ev of events) {
        const time = fmtTime(ev.at);
        const label = ev.display?.title || ev.name;
        const playerName = ev.player?.name || ev.player?.id || "";
        let extra = "";
        if (ev.name === "checkout.settled" && typeof ev.payload?.total === "number") {
          extra = `（${ev.payload.total} ${ctx.view.currencyName}）`;
        } else if (ev.name === "wallet.adjusted" && typeof ev.payload?.delta === "number") {
          const sign = ev.payload.delta >= 0 ? "+" : "";
          extra = `（${sign}${ev.payload.delta} ${ctx.view.currencyName}）`;
        }
        lines.push(`${time} ${label}${playerName ? ` · ${playerName}` : ""}${extra}`);
        if (ev.player?.id) {
          staffPlayers.push({
            playerId: ev.player.id,
            displayName: ev.player.name || ev.player.id,
            detail: `${time} ${label}${extra}`,
          });
        }
      }
      return saying(botMessage(lines.join("\n")), {
        ...(staffPlayers.length ? { staffPlayers } : {}),
      });
    },
  },
  show: {
    async run(ctx, [raw]) {
      const states = ctx.deps.staffQueries.listDeviceStates ? await ctx.deps.staffQueries.listDeviceStates() : [];
      const name = raw?.trim();
      const aliases = (device: (typeof states)[number]) => ((device.metadata as { aliases?: string[] } | null)?.aliases ?? []);
      const shown = name
        ? states.filter((device) => device.deviceId === name || device.label === name
            || aliases(device).some((alias) => alias.trim().toLowerCase() === name.toLowerCase()))
        : states;

      const readonly = ctx.view.settings.playerCommands === "readonly";
      const offStaffOnly = !!ctx.view.settings.powerOffStaffOnly;
      const deviceActions: BotReplyAction[] = [];
      if (!readonly) {
        const actionable = shown.filter((d) => d.status !== "offline" && (d.state === "on" || d.state === "off")).slice(0, 3);
        for (let idx = 0; idx < actionable.length; idx++) {
          const d = actionable[idx]!;
          const labelName = (d.label || d.deviceId).slice(0, 7);
          const refName = d.label || d.deviceId;
          if (d.state === "off") {
            deviceActions.push({
              id: `dev_on_${idx}`,
              label: `开 ${labelName}`,
              command: `${cmdSlash(ctx, "on")} ${refName}`,
              style: "primary",
              row: 0,
            });
          } else {
            deviceActions.push({
              id: `dev_off_${idx}`,
              label: `关 ${labelName}`,
              command: `${cmdSlash(ctx, "off")} ${refName}`,
              style: "danger",
              adminOnly: offStaffOnly,
              confirm: { content: `确认关闭「${refName.slice(0, 20)}」电源吗？`, confirmText: "关闭", cancelText: "取消" },
              row: 0,
            });
          }
        }
      }
      const navRow = deviceActions.length > 0 ? 1 : 0;
      const actions: BotReplyAction[] = [
        ...deviceActions,
        { id: "show", label: "刷新设备", command: name ? `${cmdSlash(ctx, "show")} ${name}` : cmdSlash(ctx, "show"), style: "primary", row: navRow },
        { id: "list", label: "在店名单", command: cmdSlash(ctx, "list"), row: navRow },
        { id: "billing", label: "预览账单", command: cmdSlash(ctx, "billing"), row: navRow },
      ];
      return answer(
        ctx,
        "success",
        deviceStatesMessage(shown, name),
        {},
        {
          markdown: formatDevicesMarkdown(shown, { shopName: ctx.shop.name, filterName: name }),
          actions,
        },
      );
    },
  },
  库存: {
    async run(ctx, args) {
      const kiosks = await listKiosks(ctx.env.DB, ctx.shop.id, ctx.env.URL_ENCRYPTION_KEY);
      const name = args.join(" ").trim();
      const wanted = name ? kiosks.filter((kiosk) => matchesRef(kiosk.resource, name)) : kiosks;
      if (!wanted.length) return answer(ctx, "empty", botMessage(name ? `没有找到小卖铺「${name}」` : "本店还没有小卖铺"));
      return answer(ctx, "success", stockMessage(wanted));
    },
  },
  补货: {
    staffOnly: true,
    async run(ctx, args) {
      // The chat account is staff; what it may change is what its web account may.
      const staffId = await botStaffId(ctx, "orders.manage");
      if (!staffId) return notice(ctx, "权限不足：没有商品补货权限");
      const kiosks = await listKiosks(ctx.env.DB, ctx.shop.id, ctx.env.URL_ENCRYPTION_KEY);
      const asked = parseRestock(kiosks, args.join(" "));
      if ("problem" in asked) return notice(ctx, asked.problem);
      const { kiosk, product, count } = asked;
      const held = kiosk.stock[product.id];
      // Starting to count limits what can be sold, which is not what adding to it means.
      if (held === undefined) return notice(ctx, `「${product.name}」目前不限量，请先在商家后台给它设置库存数量。`);
      if (held + count > SHOP_STOCK_LIMIT) return notice(ctx, `库存最多记到 ${SHOP_STOCK_LIMIT} 件`);
      await commitStockAdjustment(ctx.deps.repositories.events, {
        operationId: crypto.randomUUID(), resourceId: kiosk.resource.id, resourceName: kiosk.resource.name, staffId, product, adjustment: { add: count },
      });
      const now = (await readShopStock(ctx.env.DB, ctx.shop.id, kiosk.resource.id))[product.id] ?? 0;
      return answer(ctx, "success", botMessage(`✅ ${kiosk.resource.name}「${product.name}」补货 +${count}，现有 ${now} 件`));
    },
  },
  麻将列表: {
    async run(ctx) {
      const tables = await Promise.all((await listTables(ctx)).map(async (resource) => {
        const state = await tableState(runtime(ctx), (await loadScannedResource(runtime(ctx), ctx.shop.id, resource.id))!, { playerId: "" });
        return { name: resource.name, aliases: resource.aliases, capacity: state?.capacity ?? 0, seats: state?.seats ?? [] };
      }));
      const readonly = ctx.view.settings.playerCommands === "readonly";
      const tableActions: BotReplyAction[] = [];
      if (!readonly) {
        const openTables = tables.filter((t) => t.seats.length < (t.capacity || 4)).slice(0, 3);
        for (let idx = 0; idx < openTables.length; idx++) {
          const t = openTables[idx]!;
          tableActions.push({
            id: `tbl_join_${idx}`,
            label: `上 ${t.name.slice(0, 7)}`,
            command: `${cmdSlash(ctx, "table.join")} ${t.name}`,
            style: "primary",
            row: 0,
          });
        }
      }
      const navRow = tableActions.length > 0 ? 1 : 0;
      const actions: BotReplyAction[] = [
        ...tableActions,
        ...(!readonly ? [{ id: "tbl_leave", label: "离开桌位", command: cmdSlash(ctx, "table.leave"), style: "danger" as const, row: navRow }] : []),
        { id: "tbl_refresh", label: "刷新桌位", command: cmdSlash(ctx, "table.list"), style: "primary", row: navRow },
        { id: "list", label: "在店名单", command: cmdSlash(ctx, "list"), row: navRow },
      ];
      return answer(
        ctx,
        "success",
        tableListMessage(tables),
        {},
        {
          markdown: formatTablesMarkdown(tables, { shopName: ctx.shop.name }),
          actions,
        },
      );
    },
  },
  table: join,
  mahjong: join,
  上桌: join,
  下桌: {
    effect: true,
    target: "optional",
    async run(ctx, [raw]) {
      const ref = raw?.trim();
      const named = ref ? await findTable(ctx, ref) : null;
      const player = await ctx.deps.integrationCommands.resolvePlayerByIdentity(identityInput(ctx));
      // The table the player sits at: the one named, or any.
      const candidates = named ? [named] : await Promise.all((await listTables(ctx)).map(async (resource) => (await loadScannedResource(runtime(ctx), ctx.shop.id, resource.id))!));
      for (const table of candidates) {
        const seat = (await tableState(runtime(ctx), table, { playerId: player.id }))?.seats.find((candidate) => candidate.playerId === player.id);
        if (!seat) continue;
        await seatedPlayer(ctx, table.id, false);
        const moved = await moveTable(runtime(ctx), ctx.shop, table, player, { joining: false, onBehalf: true, body: {}, origin: botOrigin(ctx), viewer: { playerId: player.id } });
        const message = tableLeftMessage({ name: table.name, ...moved.table! }, seat.playing, moved.billing?.remaining ?? []);
        return answer(ctx, "success", ctx.onBehalf ? forPlayer(await addressee(ctx, player.id), message) : message);
      }
      return notice(ctx, named ? `你当前不在 ${named.name}。` : "你当前未在任何桌游桌上。");
    },
  },
  lock: {
    effect: true,
    async run(ctx) {
      if (!ctx.view.door) return notice(ctx, "🔑 本店还没有设置 Bot 开的门");
      return saying(await doorCode(ctx, false));
    },
  },
  on: power("on"),
  off: power("off"),
  // Not limited by read-only mode: it never switches anything on, and the
  // platform only accepts it from an entered player for a device that is on.
  keep: {
    async run(ctx, [ref]) {
      if (!ref?.trim()) return notice(ctx, "请指定设备");
      return saying(await deviceAction(ctx, "power.keep", { kind: "facility", ref: ref.trim() }));
    },
  },
  coin: {
    effect: true,
    async run(ctx, [ref, rawCount]) {
      if (!ref?.trim()) return notice(ctx, "请指定设备");
      const count = rawCount?.trim() ? Number.parseInt(rawCount, 10) : 1;
      if (!Number.isInteger(count) || count <= 0) return notice(ctx, "数量必须是正整数");
      return saying(await deviceAction(ctx, "coin", { kind: "game_machine", ref: ref.trim() }, { count }, { count }));
    },
  },
  scan: {
    effect: true,
    async run(ctx, [ref]) {
      if (!ref?.trim()) return notice(ctx, "请指定设备");
      return saying(await deviceAction(ctx, "aime.scan", { kind: "game_machine", ref: ref.trim() }, { provider: "aime" }));
    },
  },
};
botCommands["prism.bind"] = botCommands.bind!;
botCommands["桌游列表"] = botCommands["麻将列表"]!;

/* ------------------------------ running ---------------------------------- */

/** A thrown refusal as the bot is told it: domain errors, route errors and invalid input alike. */
async function refusalOf(error: unknown): Promise<Refusal | null> {
  if (error instanceof PrismDomainError) return { code: error.code, message: error.message, status: domainErrorStatus(error.code) };
  if (error instanceof HTTPException) {
    const body = await error.getResponse().json().catch(() => null) as { error?: { code?: string; message?: string } } | null;
    return { code: body?.error?.code ?? "INTERNAL_ERROR", message: body?.error?.message ?? error.message, status: error.status };
  }
  if (error instanceof z.ZodError) return { code: "VALIDATION_FAILED", message: error.issues[0]?.message ?? "", status: 422 };
  return null;
}

/**
 * Run one command: the gates first, then the command, then its words. A
 * refusal is said like any answer; anything else is logged and said as a
 * generic failure, so internal wording never reaches a chat.
 */
export async function runBotCommand(input: BotCommandInput): Promise<Say[]> {
  return (await judgeBotCommand(input)).says;
}

export type BotCommandInput = Omit<BotCommandContext, "who" | "onBehalf"> & { name: string; args: string[]; target?: ChatIdentity };

/**
 * How a command ended, for the bot's history: it ran and was answered, it was
 * refused (by the bot's settings, or by the platform with `code`), or it broke.
 */
export type BotCommandOutcome = { status: "answered" | "refused" | "failed"; code?: string };

/** Commands with `target: "optional"` that take no positional arguments of their own. */
const ZERO_ARG_TARGET_COMMANDS = new Set(["login", "logout", "billing", "wallet", "items", "history"]);

/**
 * Resolve a player by PRiSM English ID (`display_name`) or `players.id` for staff
 * cross-group/C2C operations when `@mention` is unavailable.
 */
async function resolveStaffTargetByPrismId(
  db: BotCommandContext["env"]["DB"],
  shopId: string,
  rawRef: string,
  preferredProvider: string,
): Promise<{ identity: ChatIdentity; player: StaffPlayerRef } | null> {
  const ref = rawRef.trim().replace(/^@+/, "").trim();
  if (!ref) return null;
  const player = await db
    .prepare(
      `SELECT id, display_name AS displayName
       FROM players
       WHERE shop_id = ? AND (id = ? OR LOWER(display_name) = LOWER(?))
       LIMIT 1`,
    )
    .bind(shopId, ref, ref)
    .first<{ id: string; displayName: string | null }>();
  if (!player) return null;
  const identities = await db
    .prepare(
      `SELECT provider, subject
       FROM player_identities
       WHERE shop_id = ? AND player_id = ?`,
    )
    .bind(shopId, player.id)
    .all<{ provider: string; subject: string }>();
  const picked =
    identities.results.find((i) => i.provider === preferredProvider) ??
    identities.results.find((i) => i.provider === "web-account") ??
    identities.results[0];
  if (!picked) return null;
  const displayName = player.displayName || player.id;
  return {
    identity: { provider: picked.provider, subject: picked.subject, name: displayName },
    player: { playerId: player.id, displayName },
  };
}

/** Resolve the `StaffPlayerRef` for a target `ChatIdentity` (used to attach deep-link metadata for staff). */
async function resolveStaffPlayerRef(
  db: BotCommandContext["env"]["DB"],
  shopId: string,
  who: ChatIdentity,
): Promise<StaffPlayerRef | null> {
  const row = await db
    .prepare(
      `SELECT p.id, p.display_name AS displayName
       FROM player_identities i
       JOIN players p ON p.shop_id = i.shop_id AND p.id = i.player_id
       WHERE i.shop_id = ? AND i.provider = ? AND i.subject = ?
       LIMIT 1`,
    )
    .bind(shopId, who.provider, who.subject)
    .first<{ id: string; displayName: string | null }>();
  if (!row) return null;
  return { playerId: row.id, displayName: row.displayName || row.id };
}

/** `runBotCommand`, also saying how the command ended. */
export async function judgeBotCommand(input: BotCommandInput): Promise<{ says: Say[]; outcome: BotCommandOutcome }> {
  const replyTarget = resolveBotReplyTarget(input.bot.config, input.channel, input.from.provider);
  if (!replyTarget.allowed) {
    return { says: [], outcome: { status: "refused", code: "BOT_CHANNEL_FILTERED" } };
  }
  const resolved = resolveBotCommand(input.name, input.bot.config.commandAliases);
  const runtimeName = resolved?.runtimeKey ?? input.name;
  const ctx: BotCommandContext = {
    ...input,
    name: runtimeName,
    who: input.from,
    onBehalf: false,
    replyTemplates: replyTarget.templates,
    ignorePrivacyMode: replyTarget.ignorePrivacyMode,
  };
  const refused = (says: Say[], code: string) => ({ says, outcome: { status: "refused" as const, code } });
  const command = botCommands[runtimeName];
  if (!command) return refused(notice(ctx, "不支持这个命令"), "BOT_COMMAND_UNKNOWN");
  const { view, from } = input;
  const staff = isStaff(view, from);
  if (command.effect && view.settings.playerCommands === "readonly" && !staff) {
    return refused(notice(ctx, view.settings.readOnlyNotice || DEFAULT_READ_ONLY_NOTICE), "BOT_READ_ONLY");
  }
  if (command.entry && !view.billingEnabled) return refused(answer(ctx, "free", botMessage(RESOURCE_NOT_BILLED_NOTICE)), "RESOURCE_NOT_BILLED");
  if (command.staffOnly) {
    if (!view.settings.staffCommands) return refused(notice(ctx, "员工命令未启用"), "BOT_STAFF_COMMANDS_OFF");
    if (!staff) return refused(notice(ctx, "权限不足"), "FORBIDDEN");
  }
  let who = from;
  let effectiveArgs = input.args;
  let resolvedTargetPlayer: StaffPlayerRef | null = null;
  if (input.target) {
    if (!command.target) return refused(notice(ctx, "这个命令不能代他人操作"), "BOT_TARGET_NOT_ALLOWED");
    // Acting for another player is for staff, and only when the bot's settings allow it.
    if (input.target.provider !== from.provider) return refused(notice(ctx, "请在目标平台使用该命令"), "BOT_TARGET_OTHER_PLATFORM");
    if (!view.settings.staffCommands) return refused(notice(ctx, "员工命令未启用"), "BOT_STAFF_COMMANDS_OFF");
    if (!staff) return refused(notice(ctx, "权限不足"), "FORBIDDEN");
    who = input.target;
  } else if (command.target && staff && view.settings.staffCommands && effectiveArgs.length > 0) {
    // Allow staff in admin groups / C2C to specify target by PRiSM English ID (or @id) when @mention is unavailable.
    const rawFirst = effectiveArgs[0] ?? "";
    const shouldResolveFirstArg =
      command.target === "required" ||
      ZERO_ARG_TARGET_COMMANDS.has(runtimeName) ||
      rawFirst.startsWith("@") ||
      (runtimeName === "上桌" && effectiveArgs.length >= 2);
    if (shouldResolveFirstArg) {
      const matched = await resolveStaffTargetByPrismId(input.env.DB, input.shop.id, rawFirst, from.provider);
      if (matched) {
        who = matched.identity;
        resolvedTargetPlayer = matched.player;
        effectiveArgs = effectiveArgs.slice(1);
      } else if (command.target === "required" || ZERO_ARG_TARGET_COMMANDS.has(runtimeName) || rawFirst.startsWith("@")) {
        return refused(notice(ctx, `找不到玩家「${rawFirst.replace(/^@+/, "")}」`), "PLAYER_NOT_FOUND");
      }
    }
  } else if (command.target === "required") {
    return refused(notice(ctx, "请指定玩家"), "BOT_TARGET_REQUIRED");
  }
  ctx.who = who;
  ctx.onBehalf = who !== from;
  try {
    const says = await command.run(ctx, effectiveArgs);
    if (staff && ctx.onBehalf && says.length > 0 && !says[says.length - 1]!.staffPlayer) {
      const targetRef = resolvedTargetPlayer ?? await resolveStaffPlayerRef(input.env.DB, input.shop.id, who);
      if (targetRef) {
        says[says.length - 1] = { ...says[says.length - 1]!, staffPlayer: targetRef };
      }
    }
    return { says, outcome: { status: "answered" } };
  } catch (error) {
    const refusal = await refusalOf(error);
    if (!refusal || refusal.status >= 500) {
      log.error(`bot command ${input.name} failed`, { event: "bot_command_failed", shopId: input.shop.id, botId: input.bot.id, command: input.name, error });
      if (!refusal) return { says: answer(ctx, "error", botMessage(GENERIC_FAILURE)), outcome: { status: "failed" } };
    }
    const checkInUrl = `${(input.env.APP_ORIGIN ?? "").replace(/\/+$/, "")}/t/${encodeURIComponent(input.shop.public_id)}`;
    return {
      says: answer(ctx, "error", errorReply(input.name, effectiveArgs, refusal, checkInUrl)),
      outcome: refusal.status >= 500 ? { status: "failed", code: refusal.code } : { status: "refused", code: refusal.code },
    };
  }
}

/** Commands whose argument is a secret someone could use again: never kept. */
const SECRET_ARGUMENTS = new Set(["bind", "prism.bind", "redeem"]);

/**
 * What the bot's history keeps of a command: what was said, by whom, for whom,
 * where, and how it ended. A binding or gift code is not kept.
 */
export function botCommandRecord(
  frame: { name: string; args: readonly string[]; from: ChatIdentity; target?: ChatIdentity; channel: string; groupName?: string },
  outcome: BotCommandOutcome,
): Record<string, unknown> {
  const identity = (who: ChatIdentity) => ({ provider: who.provider, subject: who.subject, ...(who.name ? { name: who.name } : {}) });
  const args = frame.args.filter((arg) => arg.trim());
  return {
    command: frame.name,
    args: SECRET_ARGUMENTS.has(frame.name) ? args.map(() => "***") : args,
    from: identity(frame.from),
    ...(frame.target ? { target: identity(frame.target) } : {}),
    channel: frame.channel,
    ...(frame.groupName ? { groupName: frame.groupName } : {}),
    outcome: outcome.status,
    ...(outcome.code ? { code: outcome.code } : {}),
  };
}
