/**
 * Unified PRiSM bot command catalog:
 * - Canonical English IDs (`login`, `logout`, `billing`, `table.join`, ...) are stable across
 *   logs, permissions, and integrations.
 * - Default Chinese primary labels (`入场`, `退场`, `账单`, ...) are displayed in QQ `/` command
 *   panels and interactive buttons.
 * - Shops can customize each command's display label and extra aliases via `bot.commandAliases`.
 */

export type BotCommandId =
  | "login"
  | "logout"
  | "billing"
  | "wallet"
  | "items"
  | "history"
  | "list"
  | "show"
  | "bind"
  | "redeem"
  | "lock"
  | "on"
  | "off"
  | "keep"
  | "coin"
  | "scan"
  | "table.join"
  | "table.leave"
  | "table.list"
  | "add"
  | "addx"
  | "del"
  | "overwrite";

export type BotCommandAliasRule = {
  /** Custom primary command label (e.g. "上机", "猫粮"), shown in QQ `/` command panel. */
  label?: string;
  /** Additional aliases that resolve to this command. */
  aliases?: string[];
};

export type BotCommandAliasMap = Partial<Record<BotCommandId, BotCommandAliasRule>>;

export type BotCommandCatalogEntry = {
  id: BotCommandId;
  /** Key in `botCommands` runtime map (preserves legacy template keys & audit logs). */
  runtimeKey: string;
  /** Default Chinese display name (without leading `/`, <= 12 chars for QQ panel compatibility). */
  defaultLabel: string;
  /** Short description shown in QQ `/` command panels (<= 30 chars). */
  desc: string;
  /** Built-in aliases (English IDs, legacy Chinese names, common synonyms). */
  builtinAliases: readonly string[];
  /** Whether to publish in QQ `/v2/panels` (max 20 items). */
  panel: boolean;
  /** Restricted to staff when `playerCommands === "readonly"`. */
  requiresEffect?: boolean;
  /** Restricted to staff when `powerOffStaffOnly === true`. */
  powerOff?: boolean;
  /** Requires user-supplied argument(s) (e.g. code or device name). */
  requiresArg?: boolean;
};

export const BOT_COMMAND_CATALOG: readonly BotCommandCatalogEntry[] = [
  {
    id: "login",
    runtimeKey: "login",
    defaultLabel: "入场",
    desc: "开启计费入场",
    builtinAliases: ["login", "签到", "上机", "进店"],
    panel: true,
    requiresEffect: true,
  },
  {
    id: "logout",
    runtimeKey: "logout",
    defaultLabel: "退场",
    desc: "退场并结算账单",
    builtinAliases: ["logout", "结账", "离场", "下机"],
    panel: true,
    requiresEffect: true,
  },
  {
    id: "billing",
    runtimeKey: "billing",
    defaultLabel: "账单",
    desc: "预览当前结账费用",
    builtinAliases: ["billing", "查账", "费用"],
    panel: true,
  },
  {
    id: "wallet",
    runtimeKey: "wallet",
    defaultLabel: "钱包",
    desc: "查看钱包余额",
    builtinAliases: ["wallet", "余额"],
    panel: true,
  },
  {
    id: "items",
    runtimeKey: "items",
    defaultLabel: "物品",
    desc: "查看拥有物品与卡券",
    builtinAliases: ["items", "背包", "卡券"],
    panel: true,
  },
  {
    id: "history",
    runtimeKey: "history",
    defaultLabel: "记录",
    desc: "查看游玩历史记录",
    builtinAliases: ["history", "历史"],
    panel: true,
  },
  {
    id: "list",
    runtimeKey: "list",
    defaultLabel: "在店",
    desc: "查看在店玩家名单",
    builtinAliases: ["list", "名单", "在店名单", "人数"],
    panel: true,
  },
  {
    id: "show",
    runtimeKey: "show",
    defaultLabel: "设备",
    desc: "查看设备电源状态",
    builtinAliases: ["show", "机台", "设备状态"],
    panel: true,
  },
  {
    id: "bind",
    runtimeKey: "bind",
    defaultLabel: "绑定",
    desc: "绑定网页账号（后接绑定码）",
    builtinAliases: ["bind", "prism.bind"],
    panel: true,
    requiresArg: true,
  },
  {
    id: "redeem",
    runtimeKey: "redeem",
    defaultLabel: "兑换",
    desc: "兑换礼物码（后接兑换码）",
    builtinAliases: ["redeem", "礼物码"],
    panel: true,
    requiresArg: true,
  },
  {
    id: "lock",
    runtimeKey: "lock",
    defaultLabel: "开门",
    desc: "获取门锁临时密码",
    builtinAliases: ["lock", "门锁", "密码"],
    panel: true,
    requiresEffect: true,
  },
  {
    id: "on",
    runtimeKey: "on",
    defaultLabel: "开机",
    desc: "开启设备电源（后接设备名）",
    builtinAliases: ["on", "开"],
    panel: true,
    requiresEffect: true,
    requiresArg: true,
  },
  {
    id: "off",
    runtimeKey: "off",
    defaultLabel: "关机",
    desc: "关闭设备电源（后接设备名）",
    builtinAliases: ["off", "关"],
    panel: true,
    requiresEffect: true,
    powerOff: true,
    requiresArg: true,
  },
  {
    id: "keep",
    runtimeKey: "keep",
    defaultLabel: "续时",
    desc: "延迟闲置关机（后接设备名）",
    builtinAliases: ["keep", "延时"],
    panel: true,
    requiresArg: true,
  },
  {
    id: "coin",
    runtimeKey: "coin",
    defaultLabel: "投币",
    desc: "向设备投币（后接设备名）",
    builtinAliases: ["coin"],
    panel: true,
    requiresEffect: true,
    requiresArg: true,
  },
  {
    id: "scan",
    runtimeKey: "scan",
    defaultLabel: "刷卡",
    desc: "刷卡登录机台（后接设备名）",
    builtinAliases: ["scan"],
    panel: true,
    requiresEffect: true,
    requiresArg: true,
  },
  {
    id: "table.join",
    runtimeKey: "上桌",
    defaultLabel: "上桌",
    desc: "加入桌游桌（后接桌名）",
    builtinAliases: ["table.join", "table", "mahjong", "坐下"],
    panel: true,
    requiresEffect: true,
    requiresArg: true,
  },
  {
    id: "table.leave",
    runtimeKey: "下桌",
    defaultLabel: "下桌",
    desc: "离开当前桌游桌",
    builtinAliases: ["table.leave", "离桌"],
    panel: true,
    requiresEffect: true,
  },
  {
    id: "table.list",
    runtimeKey: "麻将列表",
    defaultLabel: "桌游",
    desc: "查看桌游桌空位与状态",
    builtinAliases: ["table.list", "桌游列表", "麻将列表", "桌位"],
    panel: true,
  },
  {
    id: "add",
    runtimeKey: "add",
    defaultLabel: "加余额",
    desc: "店员为用户增加余额",
    builtinAliases: ["add"],
    panel: false,
    requiresArg: true,
  },
  {
    id: "addx",
    runtimeKey: "addx",
    defaultLabel: "加付费余额",
    desc: "店员为用户增加付费余额",
    builtinAliases: ["addx"],
    panel: false,
    requiresArg: true,
  },
  {
    id: "del",
    runtimeKey: "del",
    defaultLabel: "扣余额",
    desc: "店员扣除用户余额",
    builtinAliases: ["del"],
    panel: false,
    requiresArg: true,
  },
  {
    id: "overwrite",
    runtimeKey: "overwrite",
    defaultLabel: "调价结账",
    desc: "店员按指定金额覆盖结账",
    builtinAliases: ["overwrite"],
    panel: false,
    requiresArg: true,
  },
] as const;

const CATALOG_BY_ID = new Map<BotCommandId, BotCommandCatalogEntry>(
  BOT_COMMAND_CATALOG.map((entry) => [entry.id, entry]),
);

const CATALOG_BY_RUNTIME_KEY = new Map<string, BotCommandCatalogEntry>(
  BOT_COMMAND_CATALOG.map((entry) => [entry.runtimeKey.toLowerCase(), entry]),
);

const DEFAULT_TOKEN_INDEX = new Map<string, BotCommandCatalogEntry>();
for (const entry of BOT_COMMAND_CATALOG) {
  for (const token of [entry.defaultLabel, entry.id, entry.runtimeKey, ...entry.builtinAliases]) {
    const key = token.trim().toLowerCase();
    if (key && !DEFAULT_TOKEN_INDEX.has(key)) {
      DEFAULT_TOKEN_INDEX.set(key, entry);
    }
  }
}

export function isBotCommandId(value: string): value is BotCommandId {
  return CATALOG_BY_ID.has(value as BotCommandId);
}

export function getBotCommandCatalogEntry(id: BotCommandId): BotCommandCatalogEntry {
  return CATALOG_BY_ID.get(id)!;
}

export function botCommandCatalogEntryByRuntimeKey(runtimeKey: string): BotCommandCatalogEntry | undefined {
  return CATALOG_BY_RUNTIME_KEY.get(runtimeKey.trim().toLowerCase());
}

/** Normalize a command label or alias (strip leading `/` and surrounding whitespace). */
export function normalizeBotCommandToken(raw: string): string {
  return raw.trim().replace(/^\/+/, "").trim();
}

/** Resolve the shop's configured primary display label for a command (without leading `/`). */
export function botCommandDisplayLabel(id: BotCommandId, aliases?: BotCommandAliasMap | null): string {
  const custom = aliases?.[id]?.label ? normalizeBotCommandToken(aliases[id]!.label!) : "";
  if (custom) return custom;
  return CATALOG_BY_ID.get(id)?.defaultLabel ?? id;
}

/**
 * Resolve any user-typed command token (custom shop alias, default Chinese label,
 * canonical English ID, or built-in alias) to its catalog entry.
 * Shop-configured labels and aliases take precedence over built-in defaults.
 */
export function resolveBotCommand(
  rawToken: string,
  aliases?: BotCommandAliasMap | null,
): BotCommandCatalogEntry | null {
  const normalized = normalizeBotCommandToken(rawToken).toLowerCase();
  if (!normalized) return null;

  if (aliases) {
    for (const entry of BOT_COMMAND_CATALOG) {
      const rule = aliases[entry.id];
      if (!rule) continue;
      if (rule.label && normalizeBotCommandToken(rule.label).toLowerCase() === normalized) {
        return entry;
      }
      if (rule.aliases?.some((a) => normalizeBotCommandToken(a).toLowerCase() === normalized)) {
        return entry;
      }
    }
  }

  return DEFAULT_TOKEN_INDEX.get(normalized) ?? null;
}

/**
 * Platform-agnostic interactive action attached to a bot reply (`Say.actions`).
 * Rendered as native inline keyboard buttons on QQ Official Bot and ignored on plain-text channels.
 */
export type BotReplyAction = {
  id: string;
  label: string;
  /** Canonical command invocation, e.g. `"/logout"` or `"/on 舞萌DX"` or `"/上桌 A桌"`. */
  command: string;
  /** `callback`: silent INTERACTION_CREATE execution; `command`: inserts command into input box. */
  kind?: "callback" | "command";
  /** Visual emphasis: `primary` (blue), `secondary` (grey), `danger` (red). */
  style?: "primary" | "secondary" | "danger";
  /** Restrict click to group admins when `true`. */
  adminOnly?: boolean;
  /** Native confirmation modal before firing (e.g. checkout / power off). */
  confirm?: {
    content: string;
    confirmText?: string;
    cancelText?: string;
  };
  /** Row hint (0-based) for grouping related buttons cleanly. */
  row?: number;
};
