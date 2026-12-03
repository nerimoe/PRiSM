/**
 * QQ Official Bot webhook event parsing, dispatch, and command execution.
 */
import {
  DEFAULT_IDENTITY_NAME_SCOPE,
  botCommandDisplayLabel,
  groupIdentityNameScope,
  resolveBotCommand,
  type BotCommandAliasMap,
  type BotMessage,
  type BotReplyAction,
} from "@prism/core";
import type { Env } from "../../bindings.js";
import type { ChatIdentity } from "../../durable-objects/shop-hub-bot.js";
import { commitConfig, configEffect, readConfigRow } from "../../events/config-events.js";
import { fromOrigin } from "../../events/event-origin.js";
import { type FactOrigin, withOrigin } from "../../events/shop-facts.js";
import { logger } from "../../log.js";
import { getOrCreateShopDependencies, readTenantShop, tenantShop } from "../../middleware/tenant.js";
import { botConfigView } from "../bot.js";
import {
  botCommandRecord,
  botCommands,
  botStaffId,
  judgeBotCommand,
  type BotCommandOutcome,
  type StaffPlayerRef,
} from "../bot-commands.js";
import { createRuntimeBus } from "../capabilities/runtime.js";
import { recordChatNames } from "../player-names.js";
import {
  QQ_BOT_PROVIDER,
  QqBotOpenApiClient,
  parseQqDestination,
  type QqFetchFn,
  type QqRichMessageInput,
  type QqSendMessageInput,
} from "./client.js";
import { syncQqBotPanelsForShop } from "./panels.js";
import {
  buildQqEntityButtons,
  buildQqQuickActionsKeyboard,
  buildQqWelcomeReply,
  extractQqBotImages,
  formatQqMarkdownReply,
  formatQqStaffEnrichedMarkdown,
  renderQqBotMessage,
  shortQqOpenIdLabel,
} from "./render.js";
import {
  claimQqWebhookEvent,
  mergeQqKnownGroups,
  readQqBotGroupsState,
  recordQqBotWebhookActivity,
  updateQqBotGroupsState,
  type LoadedQqOfficialBot,
} from "./store.js";

const log = logger("qq-bot");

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
  "库存",
]);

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

export type HandleQqDispatchOptions = {
  env: Env;
  loaded: LoadedQqOfficialBot;
  payload: QqWebhookPayload;
  waitUntil?: (promise: Promise<unknown>) => void;
  fetch?: QqFetchFn;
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

  const args = tokens.slice(1).filter((token) => !/^<@!?[^>]+>$/.test(token));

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

/** Update merchant-configured group remark name via `commitConfig` so config changes remain event-audited. */
async function commitQqGroupRemarkName(input: {
  env: Env;
  loaded: LoadedQqOfficialBot;
  staffId: string;
  groupOpenId: string;
  nextName: string;
}): Promise<Array<{ groupOpenId: string; name?: string; showAdminCommands: boolean }>> {
  const { env, loaded, staffId, groupOpenId, nextName } = input;
  const key = { device_id: loaded.bot.id, capability: "bot" };
  const before = await readConfigRow(env.DB, loaded.shopId, "capability", key);
  if (!before) return loaded.qqOfficial.knownGroups ?? [];

  let rawConfig: Record<string, unknown>;
  try {
    rawConfig = JSON.parse(String(before.config_json ?? "{}")) as Record<string, unknown>;
  } catch {
    return loaded.qqOfficial.knownGroups ?? [];
  }
  const qqRaw =
    rawConfig.qqOfficial && typeof rawConfig.qqOfficial === "object" && !Array.isArray(rawConfig.qqOfficial)
      ? (rawConfig.qqOfficial as Record<string, unknown>)
      : null;
  if (!qqRaw) return loaded.qqOfficial.knownGroups ?? [];

  const existing = loaded.qqOfficial.knownGroups ?? [];
  const prev = existing.find((g) => g.groupOpenId === groupOpenId);
  const rest = existing.filter((g) => g.groupOpenId !== groupOpenId);
  const nextGroups = [
    {
      groupOpenId,
      name: nextName,
      showAdminCommands: prev?.showAdminCommands ?? false,
    },
    ...rest,
  ].slice(0, 100);

  const nextConfig = { ...rawConfig, qqOfficial: { ...qqRaw, knownGroups: nextGroups } };
  const after = { ...before, config_json: JSON.stringify(nextConfig), updated_at: new Date().toISOString() };
  const effect = configEffect("capability", key, loaded.bot.name, before, after);
  if (effect) {
    await commitConfig({
      db: env.DB,
      env,
      shopId: loaded.shopId,
      editor: { staffId },
      event: "resource.updated",
      name: loaded.bot.name,
      resourceId: loaded.bot.id,
      effects: [effect],
    });
  }
  return nextGroups;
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
  const observedGroups = !isPrivate ? await readQqBotGroupsState(env.DB, loaded.shopId, loaded.bot.id) : [];
  const mergedGroups = !isPrivate ? mergeQqKnownGroups(loaded.qqOfficial.knownGroups, observedGroups) : [];
  const currentGroup = !isPrivate ? mergedGroups.find((g) => g.groupOpenId === groupOpenId) : undefined;
  const groupName = currentGroup?.name?.trim() || undefined;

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

  if (isPrivate && input.sendTypingIndicator && msgId) {
    void client
      .sendPrivateInputNotify(userOpenId, { msgId, msgSeq: nextSeq(), inputSecond: 15 })
      .catch(() => {});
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
    markdown?: BotMessage;
    actions?: BotReplyAction[];
    staffPlayer?: StaffPlayerRef;
    staffPlayers?: StaffPlayerRef[];
  }> = [];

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
        const staffId = (await botStaffId({ env, shop, from })) ?? `bot:${loaded.bot.id}`;
        const updatedConfigGroups = await commitQqGroupRemarkName({
          env,
          loaded,
          staffId,
          groupOpenId,
          nextName,
        });
        const updatedMerged = mergeQqKnownGroups(updatedConfigGroups, observedGroups);
        defer(
          syncQqBotPanelsForShop(env, loaded, client, {
            scopes: ["group"],
            knownGroupsOverride: updatedMerged,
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
  const isAdminGroup = Boolean(currentGroup?.showAdminCommands);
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
    const prefixButtons = useRich && say.actions?.length
      ? buildQqEntityButtons(say.actions)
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
          const renderedSayMarkdown = say.markdown
            ? renderQqBotMessage(say.markdown, { nameDisplayMode, groupOpenId: renderGroupOpenId }).trim()
            : "";
          const baseMarkdown =
            renderedSayMarkdown ||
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
 * Handle a verified QQ Official Bot `op = 0` Dispatch event directly inside the Worker
 * without invoking `ShopHub` Durable Object.
 */
export async function handleQqWebhookDispatch(options: HandleQqDispatchOptions): Promise<void> {
  const { env, loaded, payload } = options;
  if (!loaded.bot.enabled) return;

  const eventType = payload.t;
  const data = payload.d;
  if (!eventType || !data || typeof data !== "object") return;

  const defer = options.waitUntil ?? ((p: Promise<unknown>) => { void p; });
  const recordActivity = recordQqBotWebhookActivity(env.DB, loaded.shopId, loaded.bot.id).catch(() => {});
  if (options.waitUntil) {
    options.waitUntil(recordActivity);
  } else {
    await recordActivity;
  }

  const client = new QqBotOpenApiClient({
    appId: loaded.qqOfficial.appId,
    clientSecret: loaded.clientSecret,
    sandbox: loaded.qqOfficial.sandbox,
    fetch: options.fetch,
  });

  // 1. Inline chat bubble button callback (`INTERACTION_CREATE`).
  if (eventType === "INTERACTION_CREATE") {
    const rawInteractionId = typeof data.id === "string" ? data.id : "";
    const eventKey = `interaction:${rawInteractionId || payload.id || ""}`;
    if ((rawInteractionId || payload.id) && !(await claimQqWebhookEvent(env.DB, loaded.bot.id, eventKey))) return;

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

  // 2. Group & Friend lifecycle events (observed state persisted in `device_state`).
  if (
    eventType === "GROUP_ADD_ROBOT" ||
    eventType === "GROUP_DEL_ROBOT" ||
    eventType === "GROUP_MSG_REJECT" ||
    eventType === "GROUP_MSG_RECEIVE"
  ) {
    const groupOpenId = typeof data.group_openid === "string" ? data.group_openid.trim() : "";
    if (!groupOpenId) return;
    const eventKey = `lifecycle:${payload.id || `${eventType}:${groupOpenId}:${String(data.timestamp ?? "")}`}`;
    if (!(await claimQqWebhookEvent(env.DB, loaded.bot.id, eventKey))) return;

    const nowIso = new Date().toISOString();
    if (eventType === "GROUP_ADD_ROBOT") {
      const groupInfo = await client.getGroupInfo(groupOpenId);
      const fetchedName = groupInfo?.group_name?.trim() || undefined;
      await updateQqBotGroupsState(env.DB, loaded.shopId, loaded.bot.id, (groups) => {
        const prev = groups.find((g) => g.groupOpenId === groupOpenId);
        const rest = groups.filter((g) => g.groupOpenId !== groupOpenId);
        return [
          {
            groupOpenId,
            ...(fetchedName || prev?.fetchedName ? { fetchedName: fetchedName || prev?.fetchedName } : {}),
            joinedAt: nowIso,
            rejectProactive: false,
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
      await updateQqBotGroupsState(env.DB, loaded.shopId, loaded.bot.id, (groups) =>
        groups.filter((g) => g.groupOpenId !== groupOpenId),
      ).catch(() => {});
      return;
    }

    const rejectProactive = eventType === "GROUP_MSG_REJECT";
    await updateQqBotGroupsState(env.DB, loaded.shopId, loaded.bot.id, (groups) => {
      const exists = groups.some((g) => g.groupOpenId === groupOpenId);
      if (exists) {
        return groups.map((g) => (g.groupOpenId === groupOpenId ? { ...g, rejectProactive } : g));
      }
      return [{ groupOpenId, joinedAt: nowIso, rejectProactive }, ...groups];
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
    const eventKey = `lifecycle:${payload.id || `${eventType}:${userOpenId}:${String(data.timestamp ?? "")}`}`;
    if (!(await claimQqWebhookEvent(env.DB, loaded.bot.id, eventKey))) return;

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
  const eventKey = `msg:${msgId || payload.id || ""}`;
  if ((msgId || payload.id) && !(await claimQqWebhookEvent(env.DB, loaded.bot.id, eventKey))) return;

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

  // Opportunistically record any group we receive commands from in `device_state` (`bot/qq_groups`).
  if (!isPrivate && groupOpenId) {
    const recordGroup = (async () => {
      const existing = await readQqBotGroupsState(env.DB, loaded.shopId, loaded.bot.id);
      if (existing.some((g) => g.groupOpenId === groupOpenId)) return;
      const groupInfo = await client.getGroupInfo(groupOpenId);
      const fetchedName = groupInfo?.group_name?.trim() || undefined;
      await updateQqBotGroupsState(env.DB, loaded.shopId, loaded.bot.id, (groups) => {
        if (groups.some((g) => g.groupOpenId === groupOpenId)) return groups;
        return [
          {
            groupOpenId,
            ...(fetchedName ? { fetchedName } : {}),
            joinedAt: new Date().toISOString(),
            rejectProactive: false,
          },
          ...groups,
        ];
      });
    })().catch(() => {});
    if (options.waitUntil) {
      defer(recordGroup);
    } else {
      await recordGroup;
    }
  }

  const rawGroupCard = !isPrivate ? author.member_nickname?.trim() || undefined : undefined;
  const rawNickname = author.username?.trim() || undefined;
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

  // Record both global QQ nickname (`default`) and per-group card (`group:<groupOpenId>`) in flat `names_json`.
  const scopedNames: Record<string, string> = {};
  if (rawNickname) scopedNames[DEFAULT_IDENTITY_NAME_SCOPE] = rawNickname;
  if (rawGroupCard && groupOpenId) scopedNames[groupIdentityNameScope(groupOpenId)] = rawGroupCard;
  if (Object.keys(scopedNames).length) {
    const persistNames = recordChatNames(env, loaded.shopId, [
      {
        provider: QQ_BOT_PROVIDER,
        subject: userOpenId,
        names: scopedNames,
      },
    ]).catch(() => {});
    if (options.waitUntil) {
      defer(persistNames);
    } else {
      await persistNames;
    }
  }
}
