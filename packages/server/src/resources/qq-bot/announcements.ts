/**
 * Proactive announcement, idle reminder, and maintenance notice delivery for QQ Official Bots.
 * Shares privacy checks (`isPrivacyActiveForAnnouncement`) and template rendering with `ShopHub`.
 */
import { announcementDeliveries, maskBotMessagePlayers, type BotMessage } from "@prism/core";
import type { Env } from "../../bindings.js";
import type { MaintenanceNotice } from "../../deployment-gate.js";
import { logger } from "../../log.js";
import { botConfigView } from "../bot.js";
import {
  announcementMessage,
  idleReminderMessage,
  isPrivacyActiveForAnnouncement,
  maintenanceMessage,
  type Announcement,
  type IdleNotice,
} from "../shop-events.js";
import { QQ_BOT_PROVIDER, QqBotOpenApiClient, parseQqDestination, type QqFetchFn } from "./client.js";
import { buildQqQuickActionsKeyboard, formatQqMarkdownReply, renderQqBotMessage } from "./render.js";
import { listShopQqOfficialBots, readQqBotGroupsState, type LoadedQqOfficialBot } from "./store.js";

const log = logger("qq-bot");

async function deliverMessageToDestinations(options: {
  env: Env;
  shopId: string;
  loaded: LoadedQqOfficialBot;
  client: QqBotOpenApiClient;
  destinations: readonly string[];
  message: BotMessage;
  title: string;
  logKey: string;
  staffOpenIds: ReadonlySet<string> | null;
  adminGroupIds: ReadonlySet<string>;
}): Promise<void> {
  const { loaded, client, destinations, message, title, logKey, staffOpenIds, adminGroupIds } = options;
  const useRich = loaded.qqOfficial.richMessages !== false;
  const attachQuickActions = useRich && loaded.qqOfficial.broadcastQuickActions !== false;

  for (const destination of destinations) {
    const parsedDest = parseQqDestination(destination);
    if (!parsedDest) continue;
    const content = renderQqBotMessage(message, {
      nameDisplayMode: loaded.qqOfficial.nameDisplayMode,
      groupOpenId: parsedDest.kind === "group" ? parsedDest.openId : undefined,
    }).trim();
    if (!content) continue;
    const keyboard = attachQuickActions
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
          markdown: formatQqMarkdownReply(content, { title }),
          ...(keyboard ? { keyboard } : {}),
        });
      } else {
        await client.sendToDestination(destination, { content });
      }
    } catch (error) {
      log.error("failed to deliver QQ Bot announcement", {
        event: "qq_bot_announcement_failed",
        shopId: options.shopId,
        botId: loaded.bot.id,
        destination,
        key: logKey,
        error,
      });
    }
  }
}

async function botDeliveryContext(env: Env, shopId: string, loaded: LoadedQqOfficialBot) {
  const observed = await readQqBotGroupsState(env.DB, shopId, loaded.bot.id);
  const rejectedGroupIds = new Set(
    observed.filter((g) => g.rejectProactive).map((g) => g.groupOpenId),
  );
  const adminGroupIds = new Set(
    (loaded.qqOfficial.knownGroups ?? [])
      .filter((g) => g.showAdminCommands)
      .map((g) => g.groupOpenId),
  );
  const useRich = loaded.qqOfficial.richMessages !== false;
  const attachQuickActions = useRich && loaded.qqOfficial.broadcastQuickActions !== false;
  let staffOpenIds: Set<string> | null = null;
  if (attachQuickActions) {
    const view = await botConfigView(env.DB, shopId, loaded.bot).catch(() => null);
    staffOpenIds = new Set(
      (view?.staff ?? [])
        .filter((s) => s.provider === QQ_BOT_PROVIDER)
        .map((s) => s.subject),
    );
  }
  return { rejectedGroupIds, adminGroupIds, staffOpenIds };
}

function filterQqDestinations(
  to: readonly string[],
  rejectedGroupIds: ReadonlySet<string>,
  skip?: string,
): string[] {
  return to.filter((dest) => {
    if (skip && dest === skip) return false;
    const parsed = parseQqDestination(dest);
    if (!parsed) return false;
    if (parsed.kind === "group" && rejectedGroupIds.has(parsed.openId)) return false;
    return true;
  });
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

    const { rejectedGroupIds, adminGroupIds, staffOpenIds } = await botDeliveryContext(env, shopId, loaded);
    const client = new QqBotOpenApiClient({
      appId: loaded.qqOfficial.appId,
      clientSecret: loaded.clientSecret,
      sandbox: loaded.qqOfficial.sandbox,
      fetch: fetchImpl,
    });

    for (const { to, templates, ignorePrivacyMode } of deliveries) {
      const destinations = filterQqDestinations(to, rejectedGroupIds, skip);
      if (!destinations.length) continue;

      const rawMessage = announcementMessage(announcement, templates);
      const message = privacyActive && !ignorePrivacyMode && announcement.player
        ? maskBotMessagePlayers(rawMessage, (player) => player.playerId === announcement.player!.playerId)
        : rawMessage;

      await deliverMessageToDestinations({
        env,
        shopId,
        loaded,
        client,
        destinations,
        message,
        title: "📢 店铺播报",
        logKey: announcement.key,
        staffOpenIds,
        adminGroupIds,
      });
    }
  }
}

/** Deliver idle power-off reminder notices (`idle.reminder`) to enabled QQ Official Bots. */
export async function deliverQqOfficialIdleReminders(
  env: Env,
  shopId: string,
  notices: readonly IdleNotice[],
  fetchImpl?: QqFetchFn,
): Promise<void> {
  if (!notices.length || !env.DB || !env.URL_ENCRYPTION_KEY) return;
  const bots = await listShopQqOfficialBots(env.DB, shopId, env.URL_ENCRYPTION_KEY);
  if (!bots.length) return;

  for (const loaded of bots) {
    const deliveries = announcementDeliveries(loaded.bot.config.announceGroups, {
      key: "idle.reminder",
      via: "system",
    });
    if (!deliveries.length) continue;

    const { rejectedGroupIds, adminGroupIds, staffOpenIds } = await botDeliveryContext(env, shopId, loaded);
    const client = new QqBotOpenApiClient({
      appId: loaded.qqOfficial.appId,
      clientSecret: loaded.clientSecret,
      sandbox: loaded.qqOfficial.sandbox,
      fetch: fetchImpl,
    });

    for (const notice of notices) {
      for (const { to, templates } of deliveries) {
        const destinations = filterQqDestinations(to, rejectedGroupIds);
        if (!destinations.length) continue;
        await deliverMessageToDestinations({
          env,
          shopId,
          loaded,
          client,
          destinations,
          message: idleReminderMessage(notice, templates),
          title: "⏰ 闲置关机提醒",
          logKey: "idle.reminder",
          staffOpenIds,
          adminGroupIds,
        });
      }
    }
  }
}

/** Deliver platform maintenance notices (`platform.maintenance`) to enabled QQ Official Bots. */
export async function deliverQqOfficialMaintenance(
  env: Env,
  shopId: string,
  notice: MaintenanceNotice,
  fetchImpl?: QqFetchFn,
): Promise<void> {
  if (!env.DB || !env.URL_ENCRYPTION_KEY) return;
  const bots = await listShopQqOfficialBots(env.DB, shopId, env.URL_ENCRYPTION_KEY);
  if (!bots.length) return;

  for (const loaded of bots) {
    const deliveries = announcementDeliveries(loaded.bot.config.announceGroups, {
      key: "platform.maintenance",
      via: "system",
    });
    if (!deliveries.length) continue;

    const { rejectedGroupIds, adminGroupIds, staffOpenIds } = await botDeliveryContext(env, shopId, loaded);
    const client = new QqBotOpenApiClient({
      appId: loaded.qqOfficial.appId,
      clientSecret: loaded.clientSecret,
      sandbox: loaded.qqOfficial.sandbox,
      fetch: fetchImpl,
    });

    for (const { to, templates } of deliveries) {
      const destinations = filterQqDestinations(to, rejectedGroupIds);
      if (!destinations.length) continue;
      await deliverMessageToDestinations({
        env,
        shopId,
        loaded,
        client,
        destinations,
        message: maintenanceMessage(notice, templates),
        title: "🔧 系统维护通知",
        logKey: "platform.maintenance",
        staffOpenIds,
        adminGroupIds,
      });
    }
  }
}
