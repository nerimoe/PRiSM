/**
 * QQ Official Bot message rendering, Markdown formatting, and inline keyboard builders.
 */
import {
  BOT_QUICK_ACTION_CATALOG,
  DEFAULT_BOT_QUICK_ACTIONS,
  botCommandCatalogEntryByRuntimeKey,
  botCommandDisplayLabel,
  groupIdentityNameScope,
  resolveIdentityName,
  type BotCommandAliasMap,
  type BotMessage,
  type BotQuickActionId,
  type BotReplyAction,
} from "@prism/core";
import type { StaffPlayerRef } from "../bot-commands.js";
import {
  QQ_BOT_PROVIDER,
  type QqKeyboardButton,
  type QqKeyboardPayload,
  type QqKeyboardRow,
} from "./client.js";

export type QqNameDisplayMode = "group_card" | "nickname";

export function isHttpsUrl(url?: string | null): url is string {
  return typeof url === "string" && /^https:\/\/\S+/i.test(url.trim());
}

/** Format an unbound QQ user OpenID as a compact short label instead of leaking a 32-char OpenID. */
export function shortQqOpenIdLabel(openId: string): string {
  const clean = openId.trim();
  const tail = clean.length > 4 ? clean.slice(-4).toUpperCase() : clean.toUpperCase();
  return tail ? `未绑定QQ用户 (…${tail})` : "未绑定QQ用户";
}

/**
 * Render a PRiSM `BotMessage` (plain text or Markdown with embedded player segments) for QQ Official Bot.
 * Resolves the player's per-group card (`group:<groupOpenId>`) or global QQ nickname from their
 * `qqbot` identity, and always keeps their PRiSM display name appended at the end:
 * e.g. `群A名片 (moons)` or `月 (moons)`.
 */
export function renderQqBotMessage(
  message: BotMessage,
  options: { nameDisplayMode?: QqNameDisplayMode; groupOpenId?: string } = {},
): string {
  const mode = options.nameDisplayMode ?? "group_card";
  const scope = options.groupOpenId?.trim() ? groupIdentityNameScope(options.groupOpenId) : undefined;

  return message
    .map((segment) => {
      if ("text" in segment) return segment.text;
      if ("image" in segment) return "[图片]";
      const prismId = segment.player.displayName || segment.player.playerId;
      const qqIdentity = segment.player.identities?.find((id) => id.provider === QQ_BOT_PROVIDER);
      const qqNames = qqIdentity?.names ?? (qqIdentity?.name ? { default: qqIdentity.name } : undefined);
      const qqLabel = resolveIdentityName(qqNames, { scope, preferScope: mode !== "nickname" });
      if (qqLabel && qqLabel !== prismId) {
        return `${qqLabel} (${prismId})`;
      }
      return prismId;
    })
    .join("");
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
 * Enrich Markdown replies for staff with inline clickable player tags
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

/**
 * Format a PRiSM plain-text reply as QQ Official Bot custom Markdown (`msg_type = 2`),
 * deriving command titles from the unified `BOT_COMMAND_CATALOG`.
 */
export function formatQqMarkdownReply(
  plainText: string,
  options: { title?: string; shopName?: string; commandName?: string } = {},
): string {
  const trimmed = plainText.trim();
  if (!trimmed) return "";

  const cmdTitle = options.commandName
    ? botCommandCatalogEntryByRuntimeKey(options.commandName)?.shortDesc
    : undefined;
  const headerTitle =
    options.title ??
    (cmdTitle
      ? `${cmdTitle}${options.shopName ? ` · ${options.shopName}` : ""}`
      : options.shopName || undefined);

  const formattedBody = trimmed
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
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
    adminOnly?: boolean;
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
      permission: { type: options.adminOnly ? 1 : 2 },
      data: `cmd:${command}`,
      unsupport_tips: "当前 QQ 版本暂不支持按钮交互，请直接发送指令",
      ...(options.modal ? { modal: options.modal } : {}),
    },
  };
}

/** Convert entity-specific `BotReplyAction[]` into QQ callback buttons (capped at 5 per row). */
export function buildQqEntityButtons(actions: readonly BotReplyAction[]): QqKeyboardButton[] {
  return actions.slice(0, 5).map((action) => {
    const style: 0 | 1 | 3 | 4 =
      action.style === "primary" ? 1 : action.style === "danger" ? 3 : 0;
    return callbackButton(action.id, action.label, action.command, {
      style,
      adminOnly: action.adminOnly,
      ...(action.confirm
        ? {
            modal: {
              content: action.confirm.content.slice(0, 40),
              confirm_text: (action.confirm.confirmText ?? "确认").slice(0, 4),
              cancel_text: (action.confirm.cancelText ?? "取消").slice(0, 4),
            },
          }
        : {}),
    });
  });
}

const BOT_QUICK_ACTION_BY_ID = new Map(BOT_QUICK_ACTION_CATALOG.map((item) => [item.id, item]));

/**
 * Build a QQ inline `keyboard` from the merchant's ordered `quickActions` list
 * (defaulting to `DEFAULT_BOT_QUICK_ACTIONS` when omitted; empty array disables quick buttons).
 * Optionally prepends entity-specific `prefixButtons` (e.g. per-machine or per-table actions) on row 0.
 */
export function buildQqQuickActionsKeyboard(options: {
  quickActions?: readonly BotQuickActionId[] | null;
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
      ? DEFAULT_BOT_QUICK_ACTIONS
      : options.quickActions;

  const seen = new Set<string>();
  const actionButtons: QqKeyboardButton[] = [];
  for (const id of configured) {
    if (seen.has(id)) continue;
    const spec = BOT_QUICK_ACTION_BY_ID.get(id);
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

/** Build the welcome Markdown + plain text message for `GROUP_ADD_ROBOT` / `FRIEND_ADD`. */
export function buildQqWelcomeReply(options: {
  shopName: string;
  isPrivate: boolean;
  playerCommands?: "all" | "readonly";
  commandAliases?: BotCommandAliasMap | null;
  quickActions?: readonly BotQuickActionId[] | null;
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
    `输入 \`/\` 即可呼出指令面板，或直接点击下方快捷按钮：`,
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
