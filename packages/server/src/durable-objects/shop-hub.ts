import type { DurableObject } from "cloudflare:workers";
import type { Env } from "../bindings.js";
import { decryptSecret, sha256Hex } from "../crypto.js";
import type { DeviceBus } from "../resources/capabilities/bus.js";
import { createRuntimeBus } from "../resources/capabilities/runtime.js";
import { listHaConnections } from "../resources/capabilities/ha-connections.js";
import { provisionReadAccess } from "../resources/capabilities/ha-read-access.js";
import { DEFAULT_WATCHERS, MAX_WATCHERS, readWatcherLimit } from "../resources/capabilities/ha-watchers.js";
import {
  isMijiaConnection, didOf, listMijiaAccounts, mijiaRenewalDue, mijiaState, mijiaToken, openMijiaAccount, propertiesOf, propertyKey,
  type MijiaBinding, type OpenMijiaAccount,
} from "../resources/capabilities/mijia-accounts.js";
import { DEVICE_OFFLINE, MijiaError, readMijiaProperties } from "../hardware/mijia.js";
import { haRecipe, type HaReading } from "../gateway/ha-line.js";
import { readLineHost, type LineHost } from "../gateway/line-host.js";
import { clientLine, type ClientLine, type ClientLines } from "../gateway/line-wire.js";
import { readLine, type LineReading } from "../gateway/lines.js";
import { mijiaRecipe, type MijiaReading } from "../gateway/mijia-line.js";
import { haWebSocketUrl } from "../hardware/home-assistant-ws.js";
import type { Recipe } from "@prism/gateway";
import { lineId, lineTag, platformGateway } from "../gateway/platform-gateway.js";
import type { HaEntityConfig } from "../resources/capabilities/catalog.js";
import { loadResource } from "../resources/resource.js";
import { announcementFrame, announcementMessage, idleReminderMessage, isPrivacyActiveForAnnouncement, maintenanceMessage, type Announcement } from "../resources/shop-events.js";
import { deliverQqOfficialIdleReminders } from "../resources/qq-bot/index.js";
import type { MaintenanceNotice } from "../deployment-gate.js";
import { findBotByToken } from "../resources/bot.js";
import { botMessage, maskBotMessagePlayers, normalizeBotCommandToken, normalizeBotReplyChannel, parseBotChatChannel, parseBotConfigV2, resolveBotCommand, resolveBotV2AnnouncementDeliveries, resolveBotV2ChatPolicy, resolveBotV2ScheduledRules, type BotCommandAliasMap, type BotMessage } from "@prism/core";
import {
  applyIdleEvent, climatePower, dueIdle, emptyIdleTimers, idleBusy, idleScheduleOf, idleSettingsChanged, nextIdleWake, rebindIdle,
  parseIdleSettings, setIdleEmpty, settleIdleOff,
  type IdleSettings, type IdleSignal, type IdleTimers,
} from "../resources/capabilities/idle-power.js";
import {
  climateState,
  deviceView,
  haConnectionsOf,
  readDeviceState,
  readLiveState,
  readShopLiveStates,
  statefulDevices,
  writeEventConnections,
  type DeviceState,
  type DeviceView,
} from "../resources/capabilities/device-state.js";

/** How many devices that are not live the hub asks Home Assistant about at once for the boards. */
const BOARD_READ_CONCURRENCY = 4;
/** How long one Home Assistant read of a device answers everyone else who asks for it. */
const READ_SHARED_MS = 2000;
import type { Resource } from "../resources/resource.js";
import { machineRelayNamespace } from "../gateway/machine-relay-gateway.js";
import type { HaEntityState, HaReport } from "../hardware/aimeio-relay.js";
import type { HaWatch } from "./machine-relay.js";
import {
  climatesToSwitchOff, devicesSeenOn, heldResources, idleGroups, loadIdleSettings, shopIsEmpty, switchOff, type IdleNotice,
} from "./shop-hub-idle.js";
import { recordChatNames } from "../resources/player-names.js";
import { recordObservedBotChat } from "../resources/bot-chats.js";
import { asksForNodeProtocol, NODE_PROTOCOL, NODE_PROTOCOL_HEADER } from "../hardware/node-protocol.js";
import { commandDoneFrame, DEFAULT_BOT_NAME, encodeBotFrame, parseBotFrame, parseBotRpc, refuseBotRpc, revokedCredentials, runBotRequest, sayFrame, type BotCommandFrame, type BotOutbound, type BotResponse, type CommandDoneFrame, type SayFrame } from "./shop-hub-bot.js";
import { dispatchBotCommand } from "../resources/bot-channel.js";
import type { BotView } from "../resources/bot-commands.js";
import { withOrigin, type FactOrigin } from "../events/shop-facts.js";
import { fromOrigin } from "../events/event-origin.js";
import { botConfigView, type BotResource } from "../resources/bot.js";
import { getOrCreateShopDependencies, readTenantShop, tenantShop } from "../middleware/tenant.js";
import type { PageScope } from "./shop-hub-client.js";
import { app } from "../app.js";
import { logger } from "../log.js";
import { profileAccountId } from "../resources/account-profiles.js";

const log = logger("shop-hub");

/**
 * A shop bot's connection, kept on the socket so it survives hibernation. `id` tells this connection
 * from another bot's; `ha` and `name` come from its hello, and a bot that never said it can watch
 * Home Assistant is never given a watch. `lines`: it keeps whatever line it is given a recipe for.
 */
type BotAttachment = {
  kind: "bot"; token: string; shopCode: string; reminderLeadMs: number | null; id?: string; ha?: boolean; lines?: true; name?: string;
  /**
   * The bot sends its players' commands (`commands: 1`): the platform runs
   * them and tells it what to say in `say` frames, the shop's news included.
   * A bot that does not is told nothing of the shop's news.
   */
  commands?: true;
  /** It speaks the node protocol; an older bot has frames of its own. */
  rpc?: true;
};

/** Say something to a bot, in what its connection is written in. Throws when it is gone. */
function tellBot(ws: WebSocket, frame: BotOutbound): void {
  const rpc = (ws.deserializeAttachment() as BotAttachment | null)?.rpc === true;
  for (const message of encodeBotFrame(frame, rpc)) ws.send(message);
}
/** A player's device page, listening for that device's state and for changes to its own page. */
/** `v: 2` is a page drawn from `/session/page`. It only ever hears that it changed. */
type PageAttachment = { kind: "page"; deviceId: string; userId: string; v?: 2 };
/** A merchant's device board, listening for the state of every device in the shop. */
type BoardAttachment = { kind: "board" };
/** A write a bot sent is answered from here if it arrives again (a resend after a lost reply). */
const REPLAY_MS = 10 * 60_000;
/** Maximum number of claimed group command fingerprints retained in memory (FIFO eviction). */
export const MAX_CLAIMED_COMMANDS = 512;

function normalizeSentAtSeconds(sentAt: number): number {
  return sentAt >= 1e12 ? Math.floor(sentAt / 1000) : Math.floor(sentAt);
}

/**
 * Fingerprint for cross-bot group command deduplication.
 * Returns null when `frame.sentAt` is absent or for private chats (where messaging two bots
 * is two distinct user actions). Including the platform send timestamp (normalized to seconds)
 * uniquely identifies that message without relying on a fixed time window.
 */
function crossBotCommandFingerprint(
  frame: BotCommandFrame,
  commandAliases?: BotCommandAliasMap | null,
): string | null {
  if (frame.sentAt === undefined || frame.isDirect === true) return null;
  const channel = normalizeBotReplyChannel(frame.channel, frame.from.provider);
  if (!channel || channel.startsWith("private:") || /^[^:]+:private:/i.test(channel)) return null;
  const target = frame.target ? `${frame.target.provider}:${frame.target.subject}` : "";
  const commandId = resolveBotCommand(frame.name, commandAliases)?.id
    ?? normalizeBotCommandToken(frame.name).toLowerCase();
  return JSON.stringify([
    channel,
    frame.from.provider,
    frame.from.subject,
    commandId,
    frame.args.map((arg) => arg.trim()),
    target,
    normalizeSentAtSeconds(frame.sentAt),
  ]);
}

let BaseDurableObject: typeof DurableObject;
try {
  // @ts-ignore
  const cf = await import("cloudflare:workers");
  BaseDurableObject = cf.DurableObject;
} catch {
  BaseDurableObject = class MockDurableObject {
    constructor(public ctx: any, public env: any) {}
  } as any;
}

/**
 * A watcher that has not reported for this long is presumed gone.
 *
 * Two beats (60 s each, the same cadence for bots and machines) plus a little
 * slack, so one late or lost beat does not cost a watcher its watch. Equal to
 * `BEAT_TIMEOUT_MS`, which asks the same question of a machine's liveness.
 */
export const LEASE_MS = 150_000;
/** A watcher that failed is not chosen again for this long, while others exist. */
/** How long after a deployment a bot that comes back is still told it is over. */
const MAINTENANCE_DONE_MS = 15 * 60_000;
/** A deployment that is over, and the bots already told. */
type MaintenanceDone = { at: number; told: string[] };

const BENCH_MS = 5 * 60_000;
/**
 * The default number of clients watching at once. The second keeps the state flowing while the first
 * is replaced, so losing one never leaves a gap. A shop's own number is the platform administrator's
 * to set (`ha-watchers.ts`).
 */
export const WATCHERS = DEFAULT_WATCHERS;
/** A failed state write restarts the watch, but not more often than this. */
const RESYNC_MS = 30_000;

/** A bot's key among candidates and watchers; an IO's is its machine id. */
const BOT_PREFIX = "bot:";
const botKey = (id: string) => `${BOT_PREFIX}${id}`;
const isBot = (key: string) => key.startsWith(BOT_PREFIX);

/**
 * Something online that can watch Home Assistant for the shop: a HINATA IO, keyed by its machine id, or
 * a shop bot, keyed by `bot:<connection id>`. `machineId` is that key either way, so records written
 * before bots existed read as what they were.
 */
type Candidate = {
  machineId: string;
  /** The relay channel a node is reached through; a bot is reached on its own socket. */
  channel: string;
  session?: string;
  /** It follows recipes (`gateway/lines.ts`); one that does not can only be given a Home Assistant to watch. */
  lines?: boolean;
  /** The machine a Launcher runs on, whose power-off takes it along. An IO's `machineId` is that already. */
  deviceId?: string;
  /** Node kind when offered by a relay node (`iot` ranks above bots and IOs). */
  kind?: "iot" | "hinata_io" | "launcher";
  since: number;
  /** A display name for the board (bot or edge node). */
  label?: string;
  /** Ranked after the others for this long after it failed to take the watch. */
  benchedUntil?: number;
};
/** What one watcher said about one Home Assistant connection. */
type Link = {
  /** The watcher is subscribed to it. */
  connected: boolean;
  /** Its full state was stored, so the stored facts are complete. */
  snapshot: boolean;
  /** Connected by a client that follows recipes, and the first full state still to come. */
  awaiting?: boolean;
};
type Watcher = {
  machineId: string;
  channel: string;
  session?: string;
  label?: string;
  lines?: boolean;
  deviceId?: string;
  /**
   * It keeps the shop's Mijia accounts. Only one watcher does: Xiaomi's broker
   * ends the older of two connections of one client.
   */
  mijia?: boolean;
  term: number;
  leaseUntil: number;
  links: Record<string, Link>;
  /**
   * The machine went dark and this IO has not yet shown it is still there.
   *
   * Its assignment is untouched — no `HA_UNWATCH`, no closed socket, no new
   * term — but until a report arrives that could only have come after the
   * power-off, what it says is not treated as evidence of the present.
   *
   * Reports and holds share an ordered timestamp. A report already waiting
   * when the hold was placed cannot lift it.
   */
  held?: number;
};
type Watchers = Record<string, Watcher>;
type Candidates = Record<string, Candidate>;

/**
 * One power-off this machine went through, and what its IO did afterwards.
 *
 * A power-off says the machine has no power; it does not say the IO does. So
 * the platform keeps the assignment and watches what the IO actually does,
 * rather than guessing from the fact that power was cut.
 */
type Observation = {
  machineId: string;
  /** The machine that went dark, when the watcher is not named by it. */
  deviceId?: string;
  /** The term the IO held when the power went off; a different term means a new assignment. */
  term: number;
  startedAt: number;
  /** Home Assistant itself said the machine is off, not only that the command was accepted. */
  confirmed: boolean;
  /** Settled once: success, failure, or inconclusive. Absent while still running. */
  result?: "success" | "failure" | "inconclusive";
};
type Observations = Record<string, Observation>;

/**
 * What this IO has shown about surviving its machine's power-off.
 *
 * Not inferred from how the machine is wired — the platform cannot see that,
 * and the same shop may contain both kinds. Learned from behaviour only.
 */
type Reliability = {
  trusted: boolean;
  consecutiveFailures: number;
};
type Reliabilities = Record<string, Reliability>;

/** A power-off is watched for this long before its IO is called steady or not. */
const OBSERVE_MS = 3 * 60_000;
/** Two in a row, and the machine is treated as one whose power-off takes its IO with it. */
const FAILURES_BEFORE_DISTRUST = 2;
/**
 * The last state applied for one entity. The hub keeps it only to recognise a
 * repeat or an older report from the second watcher; readers use `device_state`.
 */
export type WatchedState = {
  state: string;
  attributes: Record<string, unknown>;
  lastChanged: string | null;
  /** Home Assistant's `last_updated` (else `last_changed`) in ms; orders reports. */
  stamp: number | null;
};
/** Which capabilities an entity drives, by `connectionId|entityId`. */
type Targets = Record<string, Array<{ deviceId: string; capability: "power" | "climate" }>>;

const entityKey = (connectionId: string, entityId: string) => `${connectionId}|${entityId}`;
const watcherOf = (candidate: Candidate): Watcher => ({
  machineId: candidate.machineId,
  channel: candidate.channel,
  session: candidate.session,
  ...(candidate.label ? { label: candidate.label } : {}),
  ...(candidate.lines ? { lines: true } : {}),
  ...(candidate.deviceId ? { deviceId: candidate.deviceId } : {}),
  term: 0,
  leaseUntil: 0,
  links: {},
});
const connectionOf = (key: string) => key.slice(0, key.indexOf("|"));

/** Only what a setting is made of; room temperature drifts on its own. */
const settingOf = (state: WatchedState) => ({
  mode: state.state,
  temperature: typeof state.attributes.temperature === "number" ? state.attributes.temperature : null,
  fanMode: typeof state.attributes.fan_mode === "string" ? state.attributes.fan_mode : null,
});

const stampOf = (item: HaEntityState): number | null => {
  const at = Date.parse(item.last_updated ?? item.last_changed ?? "");
  return Number.isNaN(at) ? null : at;
};
const sameState = (previous: WatchedState, item: HaEntityState) =>
  previous.state === item.state && JSON.stringify(previous.attributes) === JSON.stringify(item.attributes);
/** A report that adds nothing: a repeat, or older than what is already applied. */
const superseded = (previous: WatchedState, item: HaEntityState, stamp: number | null) => {
  if (previous.stamp !== null && stamp !== null) {
    if (stamp < previous.stamp) return true;
    if (stamp > previous.stamp) return false;
  }
  return sameState(previous, item);
};

type StateWrite = Parameters<DeviceBus["reportMany"]>[0][number];
/** One Home Assistant entity as it was last told of, times in Unix seconds. */
type HaEntity = { state: string; attributes: Record<string, unknown>; changed?: number; updated?: number };
/**
 * What the hub keeps of one line (`gateway/lines.ts`): a Mijia account's or a
 * Home Assistant's connection, whoever holds it.
 *
 * On the gateway there is no watcher and no lease: it says when the connection
 * opens and ends, and the hourly check covers a gateway that says nothing. Kept
 * by a client, that client is a watcher, and whether the line is up is in its
 * `links`, not in `live`.
 */
type Line = {
  kind: "mijia" | "ha";
  /** What was asked to be told; another one means subscribing again. */
  subscribed: string;
  /** The gateway was asked to keep it. */
  onGateway: boolean;
  /** On the gateway: connected, and everything known since. */
  live: boolean;
  /** On the gateway, Home Assistant: connected, and the first full state still to come. */
  awaiting?: boolean;
  /** Mijia: what the shop's devices are. */
  bindings: MijiaBinding[];
  /** Mijia: the last value of each property, by `propertyKey`; an air conditioner's state is made of several. */
  values: Record<string, unknown>;
  /** Mijia: devices that are not online. */
  offline: string[];
  /** Mijia: connected, but the properties could not be read: when to try again, in ms. */
  retryAt?: number;
  /** Home Assistant: it only says what changed, so what it was is kept. */
  entities: Record<string, HaEntity>;
};
type Lines = Record<string, Line>;
/** The client that kept the line when something was heard on it. */
export type LineSource = { machineId: string; term: number };
const LINE_RETRY_MS = 60_000;

const shownBy = (line: Pick<Line, "bindings">) => [...new Map(line.bindings.flatMap(propertiesOf).map((at) => [propertyKey(at), at])).values()];
const isoOf = (seconds: number | undefined) => (seconds === undefined ? null : new Date(seconds * 1000).toISOString());
const entityState = (entityId: string, entity: HaEntity): HaEntityState => ({
  entity_id: entityId, state: entity.state, attributes: entity.attributes, last_changed: isoOf(entity.changed), last_updated: isoOf(entity.updated),
});

/** What the clients are to keep between them: every watcher all the Home Assistants, one of them the Mijia accounts too. */
type Watch = { connections: HaWatch["connections"]; mijia: ClientLine[] };

/** `reportMany` is one batch; a snapshot of a large shop is split to stay within D1's limits. */
const WRITE_CHUNK = 40;

/**
 * One per shop, named by shop id. It decides which online clients watch the shop's Home Assistants,
 * keeps their reports in `device_state`, and tells the rest of the platform which Home Assistant
 * connections can be believed.
 *
 * A watcher is a shop bot or a HINATA IO. Up to the shop's number of them (two unless the platform
 * administrator changed it) watch at once, and bots come first: while a bot is online it holds a slot,
 * and a second bot takes the other one. An IO fills a slot no bot wants, and is sent home when a bot
 * arrives once the watchers that stay have delivered what it carried, so the handover has no gap. A
 * candidate that just failed (it cannot reach Home Assistant, or went quiet) ranks behind healthy
 * ones for a while, whatever it is. Each watcher holds a lease renewed by every report. Power-offs
 * keep the assignment pending outside the shop's slots until a later heartbeat proves it survived;
 * leaving, failing or going quiet past the lease releases it. Every report carries the term of the
 * assignment it answers, so a replaced watcher's reports are ignored.
 *
 * A connection is *watched* when some live watcher has it subscribed and has
 * delivered its full state. Only then does `ha_event_connections` hold it, and
 * readers take `device_state` as fact without asking Home Assistant. The
 * snapshot is stored before the connection is announced, and the announcement
 * is withdrawn when the last such watcher goes, so the table never promises
 * more than is stored.
 */
export class ShopHub extends BaseDurableObject<Env> {
  /** Requests running now, so a resend while the first is in flight is not run twice. */
  private readonly running = new Set<string>();
  /** Group command fingerprints (with platform `sentAt`) already claimed; bounded FIFO set. */
  private readonly claimedCommands = new Set<string>();
  /** What each connected commands bot is told, by token; cleared whenever the shop's bots are told something changed. */
  private readonly botViews = new Map<string, { bot: BotResource; view: BotView }>();
  private readonly observedBotChats = new Map<string, { name?: string; at: number }>();
  private shop: string | null = null;
  private lastResync = 0;
  /** The last watcher list sent to the boards, so a board hears only about a change. */
  private lastWatchers = "";
  /**
   * Home Assistant reads by device, under way or just answered: a page and a
   * board, or several pages, asking within a moment share one read instead of
   * asking Home Assistant again.
   */
  private reading = new Map<string, Promise<DeviceState>>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // A bot's keep-alive is answered without waking the object.
    try {
      ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    } catch {
      // Not available outside the Workers runtime; the message handler answers instead.
    }
  }

  /**
   * A bot or a device page connecting. The Worker route has already checked
   * the token or the user and ticket and passes the shop on in headers.
   */
  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") return new Response("Expected Upgrade: websocket", { status: 426 });
    const pageDevice = request.headers.get("x-prism-hub-device");
    if (pageDevice) return this.acceptPage(request, pageDevice);
    if (request.headers.get("x-prism-hub-board")) return this.acceptBoard(request);
    const shopId = request.headers.get("x-prism-hub-shop");
    const shopCode = request.headers.get("x-prism-hub-shop-code");
    const token = request.headers.get("authorization")?.match(/^Bearer (.+)$/i)?.[1];
    if (!shopId || !shopCode || !token) return new Response("Missing bot channel", { status: 400 });
    await this.rememberShop(shopId);
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server!, ["bot"]);
    const rpc = asksForNodeProtocol(request);
    server!.serializeAttachment({ kind: "bot", token, shopCode, reminderLeadMs: null, id: crypto.randomUUID(), ...(rpc ? { rpc } : {}) } satisfies BotAttachment);
    return new Response(null, { status: 101, webSocket: client, ...(rpc ? { headers: { [NODE_PROTOCOL_HEADER]: NODE_PROTOCOL } } : {}) });
  }

  private bots(): WebSocket[] {
    return this.ctx.getWebSockets("bot");
  }

  /** Live sockets, including bots connected before credential usage was recorded. */
  async connectedBots(): Promise<string[]> {
    const shopId = await this.shopId();
    if (!shopId) return [];
    const hashes = await Promise.all(this.bots().filter((ws) => ws.readyState === 1).map(async (ws) => {
      const attachment = ws.deserializeAttachment() as BotAttachment | null;
      return attachment?.kind === "bot" ? sha256Hex(attachment.token) : "";
    }));
    if (!hashes.length) return [];
    const rows = await this.env.DB.prepare(
      `SELECT b.id, t.id AS tokenId, t.last_used_at FROM api_tokens t
       JOIN shop_bots b ON b.shop_id = t.shop_id AND b.token_id = t.id
       WHERE t.shop_id=? AND t.role='integration' AND t.status='active' AND b.enabled=1
         AND b.adapter = 'koishi'
         AND t.token_hash IN (SELECT value FROM json_each(?))`,
    ).bind(shopId, JSON.stringify(hashes)).all<{ id: string; tokenId: string; last_used_at: string | null }>();
    const now = new Date().toISOString();
    const missing = rows.results.filter((row) => !row.last_used_at);
    if (missing.length) await this.env.DB.batch(missing.map((row) => this.env.DB.prepare(
      "UPDATE api_tokens SET last_used_at=? WHERE shop_id=? AND id=? AND last_used_at IS NULL",
    ).bind(now, shopId, row.tokenId)));
    return rows.results.map((row) => row.id);
  }

  /** A device page connecting; the Worker route has checked its user and ticket. */
  private async acceptPage(request: Request, deviceId: string): Promise<Response> {
    const shopId = request.headers.get("x-prism-hub-shop");
    if (!shopId) return new Response("Missing page channel", { status: 400 });
    const userId = request.headers.get("x-prism-hub-user") ?? "";
    await this.rememberShop(shopId);
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server!, [`page:${deviceId}`, ...(userId ? [`user:${userId}`] : [])]);
    if (new URL(request.url).searchParams.get("v") === "2") {
      // Nothing to read or send: the page reads itself once connected.
      server!.serializeAttachment({ kind: "page", deviceId, userId, v: 2 } satisfies PageAttachment);
      return new Response(null, { status: 101, webSocket: client });
    }
    server!.serializeAttachment({ kind: "page", deviceId, userId } satisfies PageAttachment);
    // The greeting never waits on Home Assistant: a live device's stored state goes with it at once,
    // and one that is not live is asked for afterwards and sent when Home Assistant answers.
    const greeting = await this.pageGreeting(shopId, deviceId);
    server!.send(JSON.stringify({ type: "hello", ...greeting.frame }));
    if (greeting.ask) this.later(this.askPage(shopId, greeting.ask, server!));
    return new Response(null, { status: 101, webSocket: client });
  }

  /**
   * What a device page is greeted with, from storage only: a live device's power
   * and climate, or for one that is not live nothing yet and the device to ask
   * Home Assistant about. `watching` is only for App Clip builds that still
   * decide for themselves; the web page ignores it.
   */
  private async pageGreeting(shopId: string, deviceId: string): Promise<{ frame: { watching: boolean } & DeviceView; ask: Resource | null }> {
    try {
      const device = await loadResource(this.env.DB, shopId, deviceId);
      if (!device) return { frame: { watching: false }, ask: null };
      const state = await readLiveState(this.env.DB, shopId, device);
      return state.watching
        ? { frame: { watching: true, ...deviceView(device, state) }, ask: null }
        : { frame: { watching: false }, ask: device };
    } catch (error) {
      log.error(`could not greet a scan page on device ${deviceId}`, { shopId, deviceId, error });
      return { frame: { watching: false }, ask: null };
    }
  }

  /** A device's state for its pages after its liveness changed: stored if it is live, else Home Assistant's answer. */
  private async pageState(shopId: string | null, deviceId: string): Promise<{ watching: boolean } & DeviceView> {
    try {
      const device = shopId ? await loadResource(this.env.DB, shopId, deviceId) : null;
      if (!device) return { watching: false };
      const state = await this.readDevice(shopId!, device);
      return { watching: state.watching, ...deviceView(device, state) };
    } catch (error) {
      log.error(`could not read device ${deviceId} for a scan page`, { shopId, deviceId, error });
      return { watching: false };
    }
  }

  /** A device that is not live, read for one page that just connected; a read under way is shared. */
  private async askPage(shopId: string, device: Resource, ws: WebSocket) {
    try {
      const state = await this.readDevice(shopId, device);
      // It became live meanwhile: the announcement told the page, and this answer is older.
      if (state.watching || (await this.liveNow(device))) return;
      ws.send(JSON.stringify({ type: "state", ...deviceView(device, state) }));
    } catch {
      // The page left, or Home Assistant could not be read; the page reads for itself if it hears nothing.
    }
  }

  /**
   * One device as every reader reads it (stored while live, else Home Assistant),
   * shared with any read of it already under way in this object.
   */
  private readDevice(shopId: string, device: Resource): Promise<DeviceState> {
    const pending = this.reading.get(device.id);
    if (pending) return pending;
    const read = readDeviceState({ db: this.env.DB, env: this.env, shopId, hub: this }, device);
    this.reading.set(device.id, read);
    const forget = () => {
      if (this.reading.get(device.id) === read) this.reading.delete(device.id);
    };
    // A live device's stored state moves with every report, so only Home Assistant's answer is kept a moment.
    read.then((state) => (state.watching ? forget() : setTimeout(forget, READ_SHARED_MS)), forget);
    return read;
  }

  /** Whether a device is live by the connections this object announced, as of now. */
  private async liveNow(device: Resource): Promise<boolean> {
    const connections = haConnectionsOf(device);
    if (!connections.length || connections.includes("")) return false;
    const live = new Set(await this.load<string[]>("eventConnections", []));
    return connections.every((id) => live.has(id));
  }

  /** Work that goes on after a reply, such as asking Home Assistant for a page that just connected. */
  private later(work: Promise<unknown>) {
    try {
      this.ctx.waitUntil(work);
    } catch {
      void work;
    }
  }

  /** The connected pages drawn from `/session/page` that `match` picks. */
  private drawnPages(match: (page: PageAttachment) => boolean): WebSocket[] {
    return this.ctx.getWebSockets().filter((ws) => {
      const page = ws.deserializeAttachment() as PageAttachment | null;
      return page?.kind === "page" && page.v === 2 && match(page);
    });
  }

  private tellChanged(pages: WebSocket[], reason: string) {
    const encoded = JSON.stringify({ method: "event.pageChanged", params: { reason } });
    for (const ws of pages) {
      try {
        ws.send(encoded);
      } catch {
        // Gone.
      }
    }
  }

  /**
   * Something pages show changed. The hub computes nothing about them: it passes
   * this on and each page reads itself. A player's change also reaches tables,
   * whose seats live and die with sessions.
   */
  async pagesChanged(scope: PageScope, reason: string): Promise<void> {
    // What a resource or the shop shows is also what the boards list of it.
    if (!("player" in scope)) this.toBoards({ type: "changed", what: reason, ...("device" in scope ? { deviceId: scope.device } : {}) });
    if ("shop" in scope) return this.tellChanged(this.drawnPages(() => true), reason);
    if ("device" in scope) return this.tellChanged(this.drawnPages((page) => page.deviceId === scope.device), reason);
    if (!this.drawnPages(() => true).length) return;
    const shopId = await this.shopId();
    if (!shopId) return;
    const accountId = await profileAccountId(this.env.DB, shopId, scope.player);
    const tables = new Set((await this.env.DB.prepare("SELECT device_id FROM device_capabilities WHERE shop_id = ? AND capability = 'table'")
      .bind(shopId).all<{ device_id: string }>()).results.map((row) => row.device_id));
    this.tellChanged(this.drawnPages((page) => page.userId === accountId || tables.has(page.deviceId)), reason);
  }

  /**
   * Something the device boards list changed. As with pages, the hub computes
   * nothing: it passes this on and each board reads its list again. `deviceId`
   * says which resource it is about, for the parts of a page that show one.
   */
  async boardsChanged(what: string, deviceId?: string): Promise<void> {
    this.toBoards({ type: "changed", what, ...(deviceId ? { deviceId } : {}) });
  }

  /** Only the page of the player waiting to add a card at this device. */
  async cardRead(userId: string, deviceId: string): Promise<void> {
    const encoded = JSON.stringify({ method: "event.cardRead", params: {} });
    for (const ws of this.drawnPages((page) => page.userId === userId && page.deviceId === deviceId)) {
      try {
        ws.send(encoded);
      } catch {
        // Gone.
      }
    }
  }

  private toPages(deviceId: string, frame: Record<string, unknown>) {
    this.tellChanged(this.drawnPages((page) => page.deviceId === deviceId), "device");
    const encoded = JSON.stringify(frame);
    for (const ws of this.ctx.getWebSockets(`page:${deviceId}`)) {
      if ((ws.deserializeAttachment() as PageAttachment | null)?.v === 2) continue;
      try {
        ws.send(encoded);
      } catch {
        // A page that left is reaped by the runtime.
      }
    }
  }

  /** A merchant's device board connecting; the Worker route has checked the user is a member of the shop. */
  private async acceptBoard(request: Request): Promise<Response> {
    const shopId = request.headers.get("x-prism-hub-shop");
    if (!shopId) return new Response("Missing board channel", { status: 400 });
    await this.rememberShop(shopId);
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server!, ["board"]);
    server!.serializeAttachment({ kind: "board" } satisfies BoardAttachment);
    // What is stored now, then what Home Assistant says of the devices nothing watches.
    const snapshot = await this.boardSnapshot(shopId);
    if (snapshot) {
      server!.send(JSON.stringify(snapshot.frame));
      this.later(this.askBoards(shopId, snapshot.unknown, [server!]));
    }
    try {
      server!.send(JSON.stringify(await this.watchersFrame(await this.load<Watchers>("watchers", {}))));
    } catch (error) {
      log.error("could not send the watcher list to a board", { shopId, error });
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  /**
   * Every device of the shop as the board's `states` frame, from storage, and
   * the devices that are not live, which have nothing stored to show; null if it
   * cannot be read. A live device carries its power and climate; one that is not
   * carries only its label, and its values follow once Home Assistant has been
   * asked (`askBoards`).
   *
   * `liveConnections` travels with it because liveness belongs to a Home
   * Assistant connection, not to a device.
   */
  private async boardSnapshot(
    shopId: string,
  ): Promise<{ frame: { type: "states"; states: Record<string, unknown>; liveConnections: string[] }; unknown: Resource[] } | null> {
    try {
      const devices = await statefulDevices(this.env.DB, shopId);
      const { states, liveConnections } = await readShopLiveStates(this.env.DB, shopId, devices);
      const shown: Record<string, unknown> = {};
      const unknown: Resource[] = [];
      for (const device of devices) {
        const state = states[device.id]!;
        if (state.watching) shown[device.id] = { watching: true, ...deviceView(device, state) };
        else {
          shown[device.id] = { watching: false };
          unknown.push(device);
        }
      }
      return { frame: { type: "states", states: shown, liveConnections }, unknown };
    } catch (error) {
      log.error("could not build the device board snapshot", { shopId, error });
      return null;
    }
  }

  /**
   * Ask Home Assistant for devices that are not live and tell the given boards
   * what it said. A device that became live meanwhile is left to its watcher.
   */
  private async askBoards(shopId: string, devices: readonly Resource[], boards: readonly WebSocket[]) {
    if (!devices.length || !boards.length) return;
    const shown: Record<string, unknown> = {};
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(BOARD_READ_CONCURRENCY, devices.length) }, async () => {
      while (next < devices.length) {
        const device = devices[next++]!;
        try {
          const state = await this.readDevice(shopId, device);
          // One that became live while Home Assistant was asked has had the live snapshot; this answer is older.
          if (!state.watching && !(await this.liveNow(device))) shown[device.id] = { watching: false, ...deviceView(device, state) };
        } catch (error) {
          log.error(`could not read device ${device.id} for the board`, { shopId, deviceId: device.id, error });
        }
      }
    }));
    if (!Object.keys(shown).length) return;
    const encoded = JSON.stringify({ type: "states", states: shown });
    for (const ws of boards) {
      try {
        ws.send(encoded);
      } catch {
        // A board that left is reaped by the runtime.
      }
    }
  }

  private toBoards(frame: Record<string, unknown>) {
    const boards = this.ctx.getWebSockets("board");
    if (!boards.length) return;
    const encoded = JSON.stringify(frame);
    for (const ws of boards) {
      try {
        ws.send(encoded);
      } catch {
        // A board that left is reaped by the runtime.
      }
    }
  }

  /**
   * Send every open board the whole shop again. Done when a Home Assistant
   * connection starts or stops being watched: which devices are live changed.
   * A device on a connection that stopped being watched still shows a value that
   * was true a moment ago, so Home Assistant is asked for it once and the boards
   * are told.
   */
  private async announceBoards(lost: ReadonlySet<string>) {
    const boards = this.ctx.getWebSockets("board");
    if (!boards.length) return;
    const shopId = await this.shopId();
    const snapshot = shopId ? await this.boardSnapshot(shopId) : null;
    if (!snapshot) return;
    this.toBoards(snapshot.frame);
    const dropped = snapshot.unknown.filter((device) => haConnectionsOf(device).some((id) => lost.has(id)));
    await this.askBoards(shopId!, dropped, boards);
  }

  /**
   * Who is watching Home Assistant right now, for the board: each watcher by kind (a bot by name, a
   * device by id), how far it has got, the shop's number of slots, and how many more are online and
   * waiting their turn. A watcher whose lease has lapsed is not listed.
   */
  private async watchersFrame(watchers: Watchers): Promise<Record<string, unknown>> {
    const now = Date.now();
    const candidates = await this.load<Candidates>("candidates", {});
    const tierOf = (machineId: string) =>
      candidates[machineId]?.kind === "iot" ? 0 : isBot(machineId) ? 1 : 2;
    const list = Object.values(watchers)
      .filter((watcher) => watcher.leaseUntil > now)
      .sort((a, b) => tierOf(a.machineId) - tierOf(b.machineId) || a.machineId.localeCompare(b.machineId))
      .map((watcher) => {
        const links = Object.values(watcher.links);
        const state = watcher.held !== undefined
          ? "confirming"
          : links.some((link) => link.connected && link.snapshot)
            ? "watching"
            : links.some((link) => link.connected)
              ? "subscribing"
              : links.length
                ? "unreachable"
                : "starting";
        if (candidates[watcher.machineId]?.kind === "iot") {
          return { id: watcher.machineId, kind: "iot", name: watcher.label ?? candidates[watcher.machineId]?.label ?? "IoT", state };
        }
        if (watcher.deviceId) return { id: watcher.machineId, kind: "launcher", deviceId: watcher.deviceId, state };
        return isBot(watcher.machineId)
          ? { id: watcher.machineId, kind: "bot", name: watcher.label ?? DEFAULT_BOT_NAME, state }
          : { id: watcher.machineId, kind: "device", deviceId: watcher.machineId, state };
      });
    const standby = Object.values(candidates).filter((candidate) => !watchers[candidate.machineId]).length;
    return { type: "watchers", host: await this.load<LineHost>("lineHost", "clients"), limit: await this.limit(), max: MAX_WATCHERS, watchers: list, standby };
  }

  /** Tell the open boards who is watching, when that changed. */
  private async announceWatchers(watchers: Watchers) {
    if (!this.ctx.getWebSockets("board").length) return;
    const frame = await this.watchersFrame(watchers);
    const encoded = JSON.stringify(frame);
    if (encoded === this.lastWatchers) return;
    this.lastWatchers = encoded;
    this.toBoards(frame);
  }

  /** How many confirmed watchers this shop aims to keep, excluding pending power-offs. */
  private async limit(): Promise<number> {
    const stored = await this.ctx.storage.get<number>("limit");
    return typeof stored === "number" && Number.isInteger(stored) && stored >= 1 && stored <= MAX_WATCHERS ? stored : DEFAULT_WATCHERS;
  }

  /** Tell the open device pages of one user that something they show changed. */
  /** Something a bot is told about changed (its settings, staff, tables): each rereads it. */
  async botsChanged(): Promise<void> {
    // What bots are told is the shop's setup, and pages show the same setup.
    await this.pagesChanged({ shop: true }, "shop");
    this.botViews.clear();
    const shopId = (await this.shopId()) ?? "";
    for (const ws of this.bots()) {
      // A commands bot's token is checked when it connects, not on every
      // command: one revoked or disabled since is disconnected now.
      const attachment = ws.deserializeAttachment() as BotAttachment | null;
      if (attachment?.commands) {
        const found = await this.rawBotOf(shopId, attachment.token).catch(() => null);
        if (!found || !found.bot.enabled) {
          try {
            ws.close(4003, "credentials revoked");
          } catch {
            // Already closed.
          }
          continue;
        }
        if (found.bot.adapter !== "koishi") {
          try {
            ws.close(4004, "adapter switched");
          } catch {
            // Already closed.
          }
          continue;
        }
      }
      try {
        tellBot(ws, { type: "config.changed" });
      } catch {
        // A bot that left is reaped by the runtime.
      }
    }
    if (shopId && (await this.ctx.storage.get("idle"))) {
      await this.touch(shopId);
    }
  }

  /**
   * Something happened at the shop that bots may announce (`Announcement`).
   * Each bot says it once per announcement group that hears it, in that group's
   * words at its destinations (`announcementDeliveries`),
   * in its own words when it has any. When it came of this bot's own command,
   * the chat where it already answered (`botChannel`) is skipped while other
   * destinations still receive it; commands without `botChannel` skip the bot.
   */
  async shopEvent(event: Record<string, unknown>): Promise<void> {
    const announcement = event as unknown as Announcement;
    const shopId = (await this.shopId()) ?? "";
    const privacyActive = await isPrivacyActiveForAnnouncement(this.env.DB, shopId, announcement);
    for (const ws of this.bots()) {
      const attachment = ws.deserializeAttachment() as BotAttachment | null;
      if (!attachment?.commands) continue;
      try {
        const found = await this.botOf(shopId, attachment.token);
        if (!found) continue;
        const sameBot = announcement.botId === found.bot.id;
        if (sameBot && !announcement.botChannel) continue;
        const skip = sameBot ? announcement.botChannel : undefined;
        for (const { to, templates, ignorePrivacyMode } of resolveBotV2AnnouncementDeliveries(found.bot.config, { key: announcement.key, via: announcement.via ?? null })) {
          const destinations = skip ? to.filter((one) => one !== skip) : to;
          if (!destinations.length) continue;
          const rawMessage = announcementMessage(announcement, templates);
          const message = privacyActive && !ignorePrivacyMode
            ? maskBotMessagePlayers(rawMessage, (player) => player.playerId === announcement.player!.playerId)
            : rawMessage;
          this.sayTo(ws, destinations, message);
        }
      } catch {
        // A bot that left misses it.
      }
    }
  }

  async notifyUser(userId: string, frame: Record<string, unknown>): Promise<void> {
    this.tellChanged(this.drawnPages((page) => page.userId === userId), String(frame.reason ?? "user"));
    const encoded = JSON.stringify(frame);
    for (const ws of this.ctx.getWebSockets(`user:${userId}`)) {
      if ((ws.deserializeAttachment() as PageAttachment | null)?.v === 2) continue;
      try {
        ws.send(encoded);
      } catch {
        // Gone.
      }
    }
  }

  /**
   * Tell pages whose device uses a connection that just started or stopped being
   * watched what their device shows now: the stored state when it became live,
   * Home Assistant's answer when it stopped, since nobody will report its changes.
   */
  private async announce(live: ReadonlySet<string>, changed: ReadonlySet<string>) {
    const pages = this.ctx.getWebSockets().filter((ws) => (ws.deserializeAttachment() as PageAttachment | null)?.kind === "page");
    if (!pages.length) return;
    const shopId = await this.shopId();
    const targets = await this.load<Targets>("targets", {});
    const connections = new Map<string, Set<string>>();
    for (const [key, list] of Object.entries(targets)) {
      for (const target of list) {
        const set = connections.get(target.deviceId) ?? new Set<string>();
        set.add(connectionOf(key));
        connections.set(target.deviceId, set);
      }
    }
    const snapshots = new Map<string, Promise<Record<string, unknown>>>();
    for (const ws of pages) {
      const { deviceId, v } = ws.deserializeAttachment() as PageAttachment;
      const mine = connections.get(deviceId);
      if (!mine || ![...mine].some((id) => changed.has(id))) continue;
      if (v === 2) {
        this.tellChanged([ws], "device");
        continue;
      }
      // Once per device however many pages show it, and only for devices that have one open.
      let pending = snapshots.get(deviceId);
      if (!pending) {
        pending = this.pageState(shopId, deviceId).then((state) => ({ type: "watching", ...state }));
        snapshots.set(deviceId, pending);
      }
      const frame = await pending;
      try {
        ws.send(JSON.stringify(frame));
      } catch {
        // Gone.
      }
    }
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (typeof message !== "string") return;
    const attachment = ws.deserializeAttachment() as BotAttachment | null;
    if (attachment?.kind !== "bot") return;
    if (message === "ping") {
      ws.send("pong");
      return;
    }
    const frame = attachment.rpc ? parseBotRpc(message) : parseBotFrame(message);
    if (!frame) {
      const refusal = attachment.rpc ? refuseBotRpc(message) : null;
      if (refusal) ws.send(refusal);
      return;
    }
    if (frame.type === "hello") {
      // A bot that rereads its settings says hello again; one no longer
      // allowed to watch hands its watch on first.
      const watches = !!(frame.ha || frame.lines);
      if (attachment.ha && !watches) await this.botGone(ws);
      const id = attachment.id ?? crypto.randomUUID();
      const shopId = (await this.shopId()) ?? "";
      const commands = frame.commands === 1 ? await this.botOf(shopId, attachment.token) : null;
      if (frame.schedules) {
        const rules = commands?.bot.enabled
          ? resolveBotV2ScheduledRules(commands.bot.config).map(({ profileId, schedule, to }) => ({
              ...schedule,
              groupId: profileId,
              id: JSON.stringify([profileId, schedule.id]),
              to,
            }))
          : [];
        const zone = rules.length ? await this.env.DB.prepare("SELECT json_extract(value_json, '$.timeZone') AS time_zone FROM app_settings WHERE shop_id = ? AND key = 'store.profile'")
          .bind(shopId).first<{ time_zone: string }>() : null;
        tellBot(ws, { type: "schedules", timeZone: zone?.time_zone || "Asia/Shanghai", rules });
      }
      // A reminder is planned only for a bot with somewhere to say it and a lead to say it by.
      const reminded = commands && commands.bot.config.broadcasts.idleReminderMinutes > 0
        && resolveBotV2AnnouncementDeliveries(commands.bot.config, { key: "idle.reminder", via: "system" }).length > 0;
      const lead = reminded ? commands.bot.config.broadcasts.idleReminderMinutes * 60 : undefined;
      const { commands: _was, lines: _lines, ...rest } = attachment;
      ws.serializeAttachment({
        ...rest,
        id,
        reminderLeadMs: lead === undefined ? null : lead * 1000,
        // A disabled commands bot answers that it is disabled and watches nothing.
        ha: watches && (!commands || commands.bot.enabled),
        ...(frame.lines ? { lines: true as const } : {}),
        ...(frame.name ? { name: frame.name } : commands ? { name: commands.bot.name } : {}),
        ...(commands ? { commands: true as const } : {}),
      } satisfies BotAttachment);
      if (watches && (!commands || commands.bot.enabled)) await this.botOnline(shopId, id, frame.name ?? commands?.bot.name, frame.lines);
      // Back after a deployment: say it is over, if it was over lately and this bot has not heard.
      const done = commands ? await this.ctx.storage.get<MaintenanceDone>("maintenanceDone") : undefined;
      if (done && Date.now() - done.at <= MAINTENANCE_DONE_MS) await this.sayMaintenance(ws, { stage: "done" });
      // Reminders may now be due earlier than the next planned check.
      await this.touch(shopId);
      return;
    }
    if (frame.type === "ha") {
      // Only a bot that said it can watch has anything to report; a stale or unassigned one is ignored.
      const shopId = await this.shopId();
      if (shopId && attachment.ha && attachment.id) await this.haReport(shopId, botKey(attachment.id), frame.report);
      return;
    }
    if (frame.type === "beat") {
      const shopId = await this.shopId();
      if (shopId && attachment.ha && attachment.id) {
        for (const params of frame.ha) await this.haReport(shopId, botKey(attachment.id), { method: "ha.status", params });
      }
      return;
    }
    if (frame.type === "line") {
      const heard = attachment.lines && attachment.ha && attachment.id ? readLine(frame.delivery.id, frame.delivery) : null;
      const shopId = heard && await this.shopId();
      if (shopId) await this.lineHeard(shopId, frame.delivery.id, heard, { machineId: botKey(attachment.id!), term: frame.term });
      return;
    }
    if (frame.type === "command") {
      await this.command(ws, attachment, frame);
      return;
    }
    if (frame.type === "names") {
      // Only a bot that runs commands for the shop speaks for its chat.
      const shopId = await this.shopId();
      if (shopId && attachment.commands) {
        // Heard from this bot, by the hub itself.
        await fromOrigin({ via: attachment.id ? { channel: "bot", resourceId: attachment.id } : null, hub: this, defer: (work) => this.ctx.waitUntil(work) },
          () => recordChatNames(this.env, shopId, frame.names));
      }
      return;
    }
    const replayKey = `req:${frame.id}`;
    const replay = await this.ctx.storage.get<BotResponse & { at: number }>(replayKey);
    if (replay) {
      const { at: _at, ...response } = replay;
      tellBot(ws, response);
      return;
    }
    if (this.running.has(frame.id)) return;
    this.running.add(frame.id);
    let response: BotResponse;
    try {
      response = await runBotRequest({
        app,
        env: this.env,
        waitUntil: (promise) => this.ctx.waitUntil(promise),
        token: attachment.token,
        shopCode: attachment.shopCode,
        frame,
      });
    } catch (error) {
      response = { type: "response", id: frame.id, status: 500, body: { error: { code: "INTERNAL_ERROR", message: error instanceof Error ? error.message : "服务器错误" } } };
    } finally {
      this.running.delete(frame.id);
    }
    if (frame.method !== "GET") await this.remember(replayKey, response);
    try {
      tellBot(ws, response);
    } catch {
      // The bot left; a resend gets the remembered answer.
    }
    if (revokedCredentials(response)) {
      try {
        ws.close(4003, "credentials revoked");
      } catch {
        // Already closed.
      }
    }
  }

  /**
   * A player's command through a bot. Run once per command id: a command sent
   * again (after a lost answer) is answered with what was said the first time.
   */
  private async command(ws: WebSocket, attachment: BotAttachment, frame: BotCommandFrame) {
    const replayKey = `req:cmd:${frame.id}`;
    const replay = await this.ctx.storage.get<{ frames: Array<SayFrame | CommandDoneFrame>; at: number }>(replayKey);
    const send = (frames: Array<SayFrame | CommandDoneFrame>) => {
      for (const said of frames) {
        try {
          tellBot(ws, said);
        } catch {
          // The bot left; a resend gets the remembered answer.
        }
      }
    };
    if (replay) return send(replay.frames);
    if (this.running.has(frame.id)) return;
    this.running.add(frame.id);
    let shopId = "";
    try {
      shopId = (await this.shopId()) ?? "";
      const found = await this.rawBotOf(shopId, attachment.token);
      if (!found) {
        // Its credential no longer stands: the connection ends with this answer.
        send([sayFrame(botMessage("Bot 凭据已失效"), { replyTo: frame.id, done: true })]);
        ws.close(4003, "credentials revoked");
        return;
      }
      if (found.bot.adapter !== "koishi") {
        send([sayFrame(botMessage("当前已切换为 QQ 官方机器人模式，Koishi 连接已暂停"), { replyTo: frame.id, done: true })]);
        ws.close(4004, "adapter switched");
        return;
      }
      if (found.bot.enabled && frame.isDirect !== true) {
        const parsedChannel = parseBotChatChannel(frame.channel);
        if (parsedChannel?.kind === "group") {
          const obsKey = `${found.bot.id}:${parsedChannel.channel}`;
          const prev = this.observedBotChats.get(obsKey);
          const nowMs = Date.now();
          const nameChanged = !!frame.channelName && prev?.name !== frame.channelName;
          if (!prev || nameChanged || nowMs - prev.at >= 60 * 60 * 1000) {
            if (this.observedBotChats.size > 500) this.observedBotChats.clear();
            this.observedBotChats.set(obsKey, {
              name: frame.channelName ?? prev?.name,
              at: nowMs,
            });
            this.later(
              recordObservedBotChat(this.env.DB, shopId, found.bot.id, {
                channel: parsedChannel.channel,
                ...(frame.channelName ? { fetchedName: frame.channelName } : {}),
              }),
            );
          }
        }
      }
      if (
        found.bot.enabled
        && resolveBotV2ChatPolicy(found.bot.config, frame.channel, frame.from.provider).allowed
        && !this.claimCrossBotCommand(frame, found.bot.config.commands.aliases)
      ) {
        // Another eligible bot already claimed the same group command fingerprint; acknowledge silently so the plugin does not time out.
        const frames: Array<SayFrame | CommandDoneFrame> = [commandDoneFrame(frame.id)];
        await this.remember(replayKey, { frames } as never);
        send(frames);
        return;
      }
      const dispatched = await dispatchBotCommand(
        {
          env: this.env,
          shopId,
          bot: found.bot,
          view: found.view,
          hub: this,
          waitUntil: (promise) => this.ctx.waitUntil(promise),
        },
        {
          command: frame.name,
          args: frame.args,
          from: frame.from,
          ...(frame.target ? { target: frame.target } : {}),
          channel: frame.channel,
          ...(frame.isDirect !== undefined ? { isDirect: frame.isDirect } : {}),
          ...(frame.channelName ? { channelName: frame.channelName } : {}),
        },
        {
          deliver: async ({ says }) => {
            const frames: Array<SayFrame | CommandDoneFrame> = says.length
              ? says.map((said, index) =>
                  sayFrame(said.message, { replyTo: frame.id, to: said.to, done: index === says.length - 1 }),
                )
              : [commandDoneFrame(frame.id)];
            await this.remember(replayKey, { frames } as never);
            send(frames);
          },
        },
      );
      if (dispatched.kind === "shop_not_found") {
        send([sayFrame(botMessage("Bot 凭据已失效"), { replyTo: frame.id, done: true })]);
        ws.close(4003, "credentials revoked");
        return;
      }
    } finally {
      this.running.delete(frame.id);
    }
    // The command's own events have moved the timers; the alarm is set for them as they now stand.
    const hubShop = await this.shopId();
    if (hubShop) await this.touch(hubShop);
  }

  /**
   * Claims a group command fingerprint once using `(channel, from, commandId, args, target, sentAtSec)`
   * without relying on a fixed time window (also deduplicating same-second spam).
   * Private chats and frames without `sentAt` are not deduplicated.
   */
  private claimCrossBotCommand(
    frame: BotCommandFrame,
    commandAliases?: BotCommandAliasMap | null,
  ): boolean {
    const fingerprint = crossBotCommandFingerprint(frame, commandAliases);
    if (!fingerprint) return true;
    if (this.claimedCommands.has(fingerprint)) return false;
    this.claimedCommands.add(fingerprint);
    while (this.claimedCommands.size > MAX_CLAIMED_COMMANDS) {
      const oldest = this.claimedCommands.values().next().value;
      if (oldest === undefined) break;
      this.claimedCommands.delete(oldest);
    }
    return true;
  }

  /**
   * The bot a token belongs to and what it is told, while the token stands.
   * Kept until the shop's bots are told something changed.
   */
  private async rawBotOf(shopId: string, token: string): Promise<{ bot: BotResource; view: BotView } | null> {
    const cached = this.botViews.get(token);
    if (cached) return cached;
    const row = await this.env.DB.prepare("SELECT id FROM api_tokens WHERE shop_id = ? AND token_hash = ? AND status = 'active' AND role = 'integration'")
      .bind(shopId, await sha256Hex(token)).first<{ id: string }>();
    const bot = row ? await findBotByToken(this.env.DB, shopId, row.id) : null;
    if (!bot) return null;
    const found = { bot, view: await botConfigView(this.env.DB, shopId, bot) };
    this.botViews.set(token, found);
    return found;
  }

  private async botOf(shopId: string, token: string): Promise<{ bot: BotResource; view: BotView } | null> {
    const found = await this.rawBotOf(shopId, token);
    if (!found || found.bot.adapter !== "koishi") return null;
    return found;
  }

  private async remember(key: string, response: BotResponse) {
    const now = Date.now();
    await this.ctx.storage.put(key, { ...response, at: now });
    const list = (this.ctx.storage as { list?: (options: { prefix: string }) => Promise<Map<string, { at?: number }>> }).list;
    if (!list) return;
    const stale = [...(await list.call(this.ctx.storage, { prefix: "req:" })).entries()]
      .filter(([, value]) => (value.at ?? 0) < now - REPLAY_MS)
      .map(([name]) => name);
    if (stale.length) await this.ctx.storage.delete(stale as never);
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    try {
      ws.close([1005, 1006, 1015].includes(code) ? 1000 : code, reason);
    } catch {
      // Already closed.
    }
    await this.botGone(ws);
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    await this.botGone(ws);
  }

  /** A bot that was a candidate has left: its watch, if it had one, moves to the next. */
  private async botGone(ws: WebSocket): Promise<void> {
    const attachment = ws.deserializeAttachment() as BotAttachment | null;
    if (attachment?.kind !== "bot" || !attachment.ha || !attachment.id) return;
    const key = botKey(attachment.id);
    const candidates = await this.load<Candidates>("candidates", {});
    if (candidates[key]) {
      delete candidates[key];
      await this.ctx.storage.put("candidates", candidates);
    }
    await this.drop(key);
  }

  private async load<T>(key: string, fallback: T): Promise<T> {
    return ((await this.ctx.storage.get<T>(key)) ?? fallback) as T;
  }

  private async shopId(): Promise<string | null> {
    return this.shop ?? (this.shop = (await this.ctx.storage.get<string>("shop")) ?? null);
  }

  /** Remember the shop this object belongs to; written once, not on every report. */
  private async rememberShop(shopId: string): Promise<void> {
    if ((await this.shopId()) === shopId) return;
    this.shop = shopId;
    await this.ctx.storage.put("shop", shopId);
  }

  /** A relay node (IoT controller or HINATA IO) announcing it can watch Home Assistant has connected. */
  async relayOnline(
    shopId: string,
    machineId: string,
    channel: string,
    options: { session?: string; restart?: boolean; kind?: "iot" | "hinata_io" | "launcher"; label?: string; lines?: boolean; deviceId?: string } = {},
  ): Promise<void> {
    await this.rememberShop(shopId);
    await this.addCandidate(
      {
        machineId,
        channel,
        session: options.session,
        ...(options.kind ? { kind: options.kind } : {}),
        ...(options.label ? { label: options.label } : {}),
        ...(options.lines ? { lines: true } : {}),
        ...(options.deviceId ? { deviceId: options.deviceId } : {}),
        since: Date.now(),
      },
      options.restart,
    );
  }

  /**
   * A watching node's beat in one call instead of one per thing it says: that it
   * is still here (`relayOnline`), then how each of its Home Assistant connections
   * is doing (`haReport`), in that order. One failing does not keep the next from
   * being heard, as when they were separate calls.
   */
  async relayBeat(
    shopId: string,
    machineId: string,
    channel: string,
    options: { session?: string; restart?: boolean; kind?: "iot" | "hinata_io" | "launcher"; label?: string; lines?: boolean; deviceId?: string },
    reports: readonly HaReport[],
  ): Promise<void> {
    await this.relayOnline(shopId, machineId, channel, options)
      .catch((error) => log.error(`could not refresh watcher node ${machineId}`, { shopId, machineId, error }));
    for (const report of reports) {
      await this.haReport(shopId, machineId, report)
        .catch((error) => log.error(`could not take node ${machineId}'s Home Assistant report`, { shopId, machineId, error }));
    }
  }

  /** A bot that can watch Home Assistant, or keep any line, has said hello. */
  private async botOnline(shopId: string, id: string, name: string | undefined, lines?: true): Promise<void> {
    await this.rememberShop(shopId);
    await this.addCandidate({ machineId: botKey(id), channel: "", since: Date.now(), ...(name ? { label: name } : {}), ...(lines ? { lines } : {}) });
  }

  /** A client that can watch has connected: it is a candidate, and may take a slot at once. */
  private async addCandidate(candidate: Candidate, restart = false): Promise<void> {
    const candidates = await this.load<Candidates>("candidates", {});
    const key = candidate.machineId;
    const known = candidates[key];
    // Standby heartbeats must not reset their priority or failure cooldown.
    if (
      known?.channel !== candidate.channel ||
      known?.label !== candidate.label ||
      known?.session !== candidate.session ||
      known?.kind !== candidate.kind ||
      known?.lines !== candidate.lines ||
      known?.deviceId !== candidate.deviceId
    ) {
      candidates[key] = { ...candidate, since: known?.since ?? candidate.since };
      await this.ctx.storage.put("candidates", candidates);
    }
    // A reconnecting client lost its assignment with the old connection, so its
    // watch has to be handed out again. One that is already here on the same
    // connection has not lost anything, and taking its watch away would cost a
    // fresh subscription for no reason. One that only now says it follows recipes was
    // given the older watch when it connected, and is handed its lines instead.
    const watchers = await this.load<Watchers>("watchers", {});
    const watcher = watchers[key];
    if (watcher && known && watcher.channel === candidate.channel && known.session === candidate.session && known.lines === candidate.lines && !restart) return;
    if (watcher) {
      delete watchers[key];
      await this.ctx.storage.put("watchers", watchers);
    }
    await this.fill();
  }

  /** That IO is gone. Its watch, if it had one, moves to another. */
  async relayOffline(shopId: string, machineId: string, options?: { session?: string }): Promise<void> {
    await this.rememberShop(shopId);
    const candidates = await this.load<Candidates>("candidates", {});
    // A late close or expiry from the previous socket must not remove its replacement.
    if (options && candidates[machineId]?.session !== options.session) return;
    delete candidates[machineId];
    await this.ctx.storage.put("candidates", candidates);
    await this.drop(machineId);
  }

  /**
   * The backend read a device that is not live (after an action on it): pass
   * what it shows to the device's pages and the boards. A device that is live is
   * reported by its watcher, and an older read must not overtake that.
   */
  async deviceRead(shopId: string, deviceId: string, view: DeviceView): Promise<void> {
    await this.rememberShop(shopId);
    const device = await loadResource(this.env.DB, shopId, deviceId);
    if (!device || (await readLiveState(this.env.DB, shopId, device)).watching) return;
    // Newer than any read this object still shares.
    this.reading.delete(deviceId);
    this.toPages(deviceId, { type: "state", ...view });
    this.toBoards({ type: "state", deviceId, ...view });
  }

  /**
   * A machine lost power. Whether its IO lost power too is not knowable from
   * here, so this starts an observation instead of taking the watch away.
   *
   * The assignment is kept. The IO that keeps reporting proves it is still there
   * and keeps its term; one that goes quiet loses its lease by the ordinary
   * route. Until then the platform does not pretend to know, and — because the
   * customer is standing at a machine that just went dark — another candidate is
   * brought in to cover while the question is open.
   *
   * The same power-off may arrive twice, once as the command the platform sent
   * and once as Home Assistant's own report of the state change. They are one
   * observation, so the difference never shows up as two.
   */
  async poweredOff(shopId: string, machineId: string, options: { confirmed?: boolean } = {}): Promise<void> {
    await this.rememberShop(shopId);
    const heldAt = this.reportTime();
    const watchers = await this.load<Watchers>("watchers", {});
    const candidates = await this.load<Candidates>("candidates", {});
    const targets = await this.load<Targets>("targets", {});
    const group = Object.values(targets).find((list) => list.some((target) => target.deviceId === machineId && target.capability === "power"));
    const dark = new Set([machineId, ...(group ?? []).filter((target) => target.capability === "power").map((target) => target.deviceId)]);
    // A Launcher runs on the machine that lost its power, and goes with it.
    const affected = new Set([...dark, ...[...Object.values(watchers), ...Object.values(candidates)].filter((one) => one.deviceId && dark.has(one.deviceId)).map((one) => one.machineId)]);
    const observations = await this.load<Observations>("observations", {});
    let changed = false;
    for (const id of affected) {
      const watcher = watchers[id];
      if (!watcher) {
        // A standby on the same supply is not cover. Its next heartbeat or
        // hello may offer it again, proving that its IO survived the power-off.
        if (candidates[id]) {
          delete candidates[id];
          changed = true;
        }
        continue;
      }
      const open = observations[id];
      // The command and HA confirmation of the same assignment count once.
      if (open && open.result === undefined && open.term === watcher.term) {
        if (options.confirmed && !open.confirmed) {
          observations[id] = { ...open, confirmed: true };
          changed = true;
        }
        continue;
      }
      observations[id] = { machineId: id, ...(watcher.deviceId ? { deviceId: watcher.deviceId } : {}), term: watcher.term, startedAt: Date.now(), confirmed: !!options.confirmed };
      watchers[id] = { ...watcher, held: heldAt };
      changed = true;
    }
    if (!changed) return;
    // Mark the whole supply before selecting cover, not one machine at a time.
    await this.ctx.storage.put("candidates", candidates);
    await this.ctx.storage.put("observations", observations);
    await this.ctx.storage.put("watchers", watchers);
    await this.publish(watchers);
    await this.fill();
  }

  /** Whether this watcher is currently held after its own machine went dark. */
  private async isHeld(machineId: string, term: number): Promise<boolean> {
    const watcher = (await this.load<Watchers>("watchers", {}))[machineId];
    return !!watcher && watcher.term === term && !!watcher.held;
  }

  /** One machine's learned record, defaulting to "nothing known yet". */
  private async reliability(machineId: string): Promise<Reliability> {
    return (await this.load<Reliabilities>("reliability", {}))[machineId] ?? { trusted: false, consecutiveFailures: 0 };
  }

  /**
   * Settle every observation whose window has closed.
   *
   * Success means the IO kept the assignment it had when the power went off and
   * kept reporting — the machine is off and the IO is plainly not. Failure means
   * it stopped, and the lease eventually ran out; the platform does not claim to
   * know why, only that this IO did not carry on. An observation cut short by
   * the machine coming back says nothing either way and is not counted.
   */
  private async settleObservations(): Promise<boolean> {
    const observations = await this.load<Observations>("observations", {});
    const running = Object.values(observations).filter((entry) => entry.result === undefined);
    if (!running.length) return false;
    const watchers = await this.load<Watchers>("watchers", {});
    const reliabilities = await this.load<Reliabilities>("reliability", {});
    const now = Date.now();
    let changed = false;
    for (const entry of running) {
      const watcher = watchers[entry.machineId];
      const alive = !!watcher && watcher.term === entry.term && watcher.leaseUntil > now;
      // Still the same assignment and still reporting: not settled yet, unless the
      // window has closed, in which case this is exactly what success looks like.
      if (alive && now - entry.startedAt < OBSERVE_MS) continue;
      // A machine that came back has an unbroken IO either way; the observation
      // says nothing about what a power-off would have done.
      if (alive && !(await this.stillOff(entry.deviceId ?? entry.machineId))) {
        observations[entry.machineId] = { ...entry, result: "inconclusive" };
        changed = true;
        continue;
      }
      const learned = reliabilities[entry.machineId] ?? { trusted: false, consecutiveFailures: 0 };
      if (alive) {
        // Reported all the way through a power-off, with Home Assistant agreeing
        // the machine was off: this IO does not die with its machine.
        reliabilities[entry.machineId] = { trusted: true, consecutiveFailures: 0 };
        observations[entry.machineId] = { ...entry, result: "success" };
      } else {
        const failures = learned.consecutiveFailures + 1;
        reliabilities[entry.machineId] = {
          trusted: failures >= FAILURES_BEFORE_DISTRUST ? false : learned.trusted,
          consecutiveFailures: failures,
        };
        observations[entry.machineId] = { ...entry, result: "failure" };
      }
      changed = true;
    }
    if (changed) {
      await this.ctx.storage.put("observations", observations);
      await this.ctx.storage.put("reliability", reliabilities);
    }
    return changed;
  }

  /** Whether the shop's own facts still say this machine has no power. */
  private async stillOff(machineId: string): Promise<boolean> {
    const shopId = await this.shopId();
    if (!shopId) return false;
    const row = await this.env.DB.prepare(
      `SELECT json_extract(value_json, '$') AS value FROM device_state
       WHERE shop_id = ? AND device_id = ? AND capability = 'power' AND key = 'power'`,
    ).bind(shopId, machineId).first<{ value: string | null }>().catch(() => null);
    return row?.value === "off";
  }

  private async drop(machineId: string) {
    const watchers = await this.load<Watchers>("watchers", {});
    if (watchers[machineId]) {
      delete watchers[machineId];
      await this.ctx.storage.put("watchers", watchers);
    }
    await this.fill();
  }

  /** Devices, connections or the shop's number of watchers changed: rebuild what is watched and tell the watchers. */
  async refresh(shopId: string): Promise<void> {
    await this.rememberShop(shopId);
    // The platform administrator's number for this shop; this object keeps its own copy.
    await this.ctx.storage.put("limit", await readWatcherLimit(this.env.DB, shopId));
    // Which devices an entity drives may have changed; the next full snapshot rewrites every fact.
    await this.ctx.storage.put("states", {});
    await this.syncLines(shopId);
    const watchers = await this.load<Watchers>("watchers", {});
    const watch = await this.buildWatch(shopId);
    if (!watch) {
      await this.release(watchers);
      return;
    }
    for (const watcher of Object.values(watchers)) {
      if (!(await this.reassign(watcher, watch, true))) delete watchers[watcher.machineId];
    }
    await this.ctx.storage.put("watchers", watchers);
    await this.fill();
  }

  /** Stop every watcher: nothing is left to watch. */
  private async release(watchers: Watchers) {
    for (const watcher of Object.values(watchers)) await this.tell(watcher, null);
    await this.ctx.storage.put("watchers", {});
    await this.schedule();
    await this.publish({});
  }

  /**
   * Hand a watcher what to watch, or with null take it away. An IO is reached through its relay, a bot
   * on its own socket. False when it could not be told.
   */
  private async tell(watcher: Pick<Watcher, "machineId" | "channel" | "session" | "lines" | "mijia">, assigned: (Watch & { term: number }) | null): Promise<boolean> {
    const watch: HaWatch | null = assigned && { term: assigned.term, connections: assigned.connections };
    const lines: ClientLines | null = assigned && {
      term: assigned.term,
      lines: [
        ...assigned.connections.map(({ id, urls, token, entities }) =>
          clientLine(id, haRecipe({ owner: "", tag: "", url: urls[0]!, token, entityIds: entities }), urls.map(haWebSocketUrl))),
        ...(watcher.mijia ? assigned.mijia : []),
      ],
    };
    if (isBot(watcher.machineId)) {
      const socket = this.botSocket(watcher.machineId);
      if (!socket) return false;
      try {
        tellBot(socket, watcher.lines
          ? lines ? { type: "line.keep", assignment: lines } : { type: "line.drop" }
          : watch ? { type: "ha.watch", watch } : { type: "ha.unwatch" });
        return true;
      } catch {
        return false;
      }
    }
    const relay = machineRelayNamespace(this.env);
    if (!relay) return false;
    try {
      const node = relay.getByName(watcher.channel);
      if (!watcher.lines) return (await node.watchHa(watch, watcher.session)).ok;
      return (await node.keepLines(lines, watcher.session)).ok;
    } catch {
      return false;
    }
  }

  /** The connection of the bot with this key, if it is still there. */
  private botSocket(key: string): WebSocket | undefined {
    return this.bots().find((ws) => {
      const attachment = ws.deserializeAttachment() as BotAttachment | null;
      return !!attachment?.id && botKey(attachment.id) === key;
    });
  }

  /** Whether some IO is watching right now. */
  async watching(): Promise<Array<{ machineId: string; leaseUntil: number }>> {
    const now = Date.now();
    return Object.values(await this.load<Watchers>("watchers", {}))
      .filter((watcher) => watcher.leaseUntil > now)
      .map(({ machineId, leaseUntil }) => ({ machineId, leaseUntil }));
  }

  /**
   * Reports are handled one at a time. Two watchers deliver the same event together, and the second
   * must find what the first stored before it decides whether the event is new; the storage and
   * database calls in between would otherwise let both think so and push it twice.
   */
  private reports: Promise<unknown> = Promise.resolve();
  private reportClock = 0;

  private reportTime(): number {
    return (this.reportClock = Math.max(Date.now(), this.reportClock + 1));
  }

  async haReport(shopId: string, machineId: string, report: HaReport): Promise<void> {
    // When it was handed to us, not when it got its turn: a hold placed while
    // this report waits its turn belongs after it, and must not be lifted by it.
    const arrivedAt = this.reportTime();
    const turn = this.reports.then(() => this.takeReport(shopId, machineId, report, arrivedAt));
    this.reports = turn.catch(() => undefined);
    return turn;
  }

  private async takeReport(shopId: string, machineId: string, report: HaReport, arrivedAt: number): Promise<void> {
    await this.rememberShop(shopId);
    const current = (await this.load<Watchers>("watchers", {}))[machineId];
    // An earlier assignment, or a client that is not a watcher: not ours to trust.
    if (!current || current.term !== report.params.term) return;
    const { term } = current;
    const connection = report.params.connection;
    // Held before this report started arriving. The rest of the batch that
    // revealed the power-off is not evidence: it was written before the hold.
    // A beat is the IO speaking for itself: it is sent on its own schedule, so one
    // arriving while held can only have been sent after the power-off. A state
    // report cannot say that — the one that revealed the power-off is itself a
    // state report, and would vouch for itself.
    const wasHeld = current.held !== undefined
      && arrivedAt > current.held
      && report.method === "ha.status"
      && report.params.connected;

    if (report.method === "ha.states") {
      // The facts are stored before the connection can be announced as watched.
      const link = current.links[connection];
      const applied = await this.apply(connection, report.params.states, !report.params.full && !!link?.connected && link.snapshot);
      if (applied === "failed") {
        await this.resync(machineId, term, connection);
        return;
      }
      // This very report announced a power-off of the machine this watcher runs
      // on; it cannot also prove the IO survived one. A power-off of some other
      // device on the same connection says nothing about this watcher.
      if (applied === "power-off" && (await this.isHeld(machineId, term))) {
        const settled = await this.load<Watchers>("watchers", {});
        const entry = settled[machineId];
        if (entry && entry.term === term) {
          entry.leaseUntil = Date.now() + LEASE_MS;
          // Held does not undo that the connection delivered its state: the IO will not send this
          // snapshot again, so a later heartbeat that lifts the hold must find it already recorded.
          const link = (entry.links[connection] ??= { connected: false, snapshot: false });
          link.connected = true;
          if (report.params.full) link.snapshot = true;
          await this.ctx.storage.put("watchers", settled);
        }
        return;
      }
    }

    // Storage and D1 calls above may have let another report in: change the freshest copy.
    const watchers = await this.load<Watchers>("watchers", {});
    const watcher = watchers[machineId];
    if (!watcher || watcher.term !== term) return;
    watcher.leaseUntil = Date.now() + LEASE_MS;
    // It spoke on the assignment it already had, after the machine went dark:
    // that is the IO showing it is still there. The report that announced the
    // power-off cannot count — it was not held when it arrived, so `wasHeld`
    // was false and this line never ran for it.
    if (wasHeld) delete watcher.held;
    const link = (watcher.links[connection] ??= { connected: false, snapshot: false });
    if (report.method === "ha.status") {
      link.connected = report.params.connected;
      if (!link.connected) {
        link.snapshot = false;
        // This client cannot reach Home Assistant; another one that is not watching yet may.
        const now = Date.now();
        const spare = Object.values(await this.load<Candidates>("candidates", {}))
          .some((candidate) => !watchers[candidate.machineId]);
        if (spare) {
          await this.bench(machineId);
          delete watchers[machineId];
          await this.ctx.storage.put("watchers", watchers);
          // It is not coming back soon, and left alone it would go on trying in the background.
          await this.tell(watcher, null);
          await this.fill();
          return;
        }
      }
    } else {
      link.connected = true;
      if (report.params.full) link.snapshot = true;
    }
    await this.ctx.storage.put("watchers", watchers);
    await this.schedule();
    await this.publish(watchers);
    // A watcher that was outranked keeps going until the ones that stay have this; a snapshot may be
    // what lets it go.
    if (Object.keys(watchers).length > (await this.limit())) await this.fill();
  }

  /**
   * What moves the idle timers (`idle-power.ts`): a device switched on or off,
   * a coin or an authorised card, a bill opening or closing, a seat, the rules.
   * Each is applied as it arrives and the alarm is set for whatever is next.
   */
  async idleEvents(shopId: string, signals: readonly IdleSignal[]): Promise<void> {
    await this.rememberShop(shopId);
    await this.idleWork(async () => {
      const now = Date.now();
      let { timers, settings } = await this.idleState(shopId);
      const devices = Object.keys(timers.entries).length || signals.some((signal) => "deviceId" in signal)
        ? await idleGroups(this.env.DB, shopId) : null;
      // A resource may have been bound to another switch since: its timer goes with it, before anything moves or ends it.
      if (devices) rebindIdle(timers, devices.groups);
      if (signals.some((signal) => signal.kind === "settings")) ({ timers, settings } = await this.idleStartOver(shopId, timers));
      let seats = false;
      for (const signal of signals) {
        if (signal.kind === "settings") continue;
        if (signal.kind === "sessions") {
          setIdleEmpty(timers, await shopIsEmpty(this.env.DB, shopId), now);
          // A bill closing also empties the seats it paid for.
          seats = true;
        } else if (signal.kind === "seats") seats = true;
        else {
          const group = devices!.groups.get(signal.deviceId);
          if (!group) continue;
          if (signal.kind === "off") applyIdleEvent(timers, { kind: "off", key: group.key }, now);
          else if (signal.kind === "keep") {
            // Kept on for the shop's keep time, however short its idle time is.
            applyIdleEvent(timers, { kind: "activity", ...group, until: now + settings.keepMinutes * 60_000 }, now);
          } else {
            // A stay keeps its device on to its end: the timer starts there.
            const at = signal.kind === "activity" && signal.stay ? now + (devices!.stays.get(signal.deviceId) ?? 0) : signal.at;
            applyIdleEvent(timers, { kind: signal.kind, ...group, ...(at === undefined ? {} : { at }) }, now);
          }
        }
      }
      if (seats) await this.idleSeats(shopId, timers, now);
      await this.idleSettle(shopId, timers, settings, now);
    });
  }

  /** The bots' warning lead may have changed (one said hello): set the alarm for the timers as they stand. */
  async touch(shopId: string): Promise<void> {
    await this.idleEvents(shopId, []);
  }

  /** One idle change at a time: a power-off waits on Home Assistant, and a signal arriving meanwhile must not be lost. */
  private idleQueue: Promise<unknown> = Promise.resolve();
  private idleWork(work: () => Promise<void>): Promise<void> {
    const run = this.idleQueue.then(work, work).catch((error) => log.error("idle power-off timers failed", { hubId: this.ctx.id.toString(), error }));
    this.idleQueue = run;
    return run;
  }

  /** The timers and the rules they run by, as the hub keeps them. */
  private async idleState(shopId: string): Promise<{ timers: IdleTimers; settings: IdleSettings }> {
    const timers = await this.ctx.storage.get<IdleTimers>("idle");
    const settings = await this.ctx.storage.get<IdleSettings>("idleSettings");
    // Memory from before the timers, or none at all: start from what the shop shows now.
    if (!timers || !timers.entries || !settings) return this.idleStartOver(shopId, timers?.entries ? timers : emptyIdleTimers());
    return { timers, settings: parseIdleSettings(settings) };
  }

  /**
   * Read the rules again and bring the timers in line with the shop as it is:
   * whether a bill is open, which seats are taken, and what Home Assistant
   * reports switched on that has no timer yet. Only when the rules are edited
   * or the hub has no timers; otherwise the events say all of it.
   */
  private async idleStartOver(shopId: string, timers: IdleTimers): Promise<{ timers: IdleTimers; settings: IdleSettings }> {
    const now = Date.now();
    const settings = await loadIdleSettings(this.env.DB, shopId);
    await this.ctx.storage.put("idleSettings", settings);
    idleSettingsChanged(timers);
    setIdleEmpty(timers, await shopIsEmpty(this.env.DB, shopId), now);
    await this.idleSeats(shopId, timers, now);
    const { groups } = await idleGroups(this.env.DB, shopId);
    const live = new Set(await this.load<string[]>("eventConnections", []));
    for (const device of await devicesSeenOn(this.env.DB, shopId, live)) {
      const group = groups.get(device.id);
      if (group) applyIdleEvent(timers, { kind: "seen", ...group, ...(device.at === null ? {} : { at: device.at }) }, now);
    }
    return { timers, settings };
  }

  /** Taken seats hold a table's timer; the last one leaving starts it. */
  private async idleSeats(shopId: string, timers: IdleTimers, now: number): Promise<void> {
    const held = await heldResources(this.env.DB, shopId);
    const { groups } = await idleGroups(this.env.DB, shopId);
    for (const id of held) {
      const group = groups.get(id);
      if (group) applyIdleEvent(timers, { kind: "held", ...group, held: true }, now);
    }
    for (const [key, entry] of Object.entries(timers.entries)) {
      if (entry.held && !entry.ids.some((id) => held.has(id))) applyIdleEvent(timers, { kind: "held", key, ids: entry.ids, power: entry.power, held: false }, now);
    }
  }

  /**
   * Carry out whatever has run out: say the warnings, switch off what is past
   * its warning, the air conditioners after the last device, and set the alarm
   * for the next step.
   */
  private async idleSettle(shopId: string, timers: IdleTimers, settings: IdleSettings, now: number): Promise<void> {
    const lead = await this.reminderLead(shopId);
    const due = dueIdle(timers, settings, now, lead);
    timers.wakeAt = nextIdleWake(timers, settings, now, lead);
    // Kept before anything is said or switched: a second run must not warn again.
    await this.ctx.storage.put("idle", timers);
    if (due.warn.length || due.off.length) {
      const { names } = await idleGroups(this.env.DB, shopId);
      const named = (ids: string[]) => ids.map((id) => ({ id, name: names.get(id) ?? id }));
      const notices: IdleNotice[] = due.warn.map((warning) => ({
        reason: warning.reason,
        at: warning.at,
        devices: named([...new Set(warning.keys.flatMap((key) => timers.entries[key]?.ids ?? []))]),
      }));
      if (notices.length) await this.notify(notices).catch((error) => log.error("could not send the idle power-off warning", { shopId, error }));
      for (const { key } of due.off) {
        const ids = timers.entries[key]?.ids ?? [];
        if (!ids.length) continue;
        // Shared bindings get one command. Its event tells the bots and releases the device's
        // watch, as any power-off does; the others on the same switch are released here.
        const ok = await switchOff(this.env, shopId, ids[0]!, "power.off", this);
        settleIdleOff(timers, key, ok, Date.now());
        if (!ok) continue;
        for (const id of ids.slice(1)) await this.poweredOff(shopId, id).catch((error) => log.error(`could not release idle machine ${id}`, { shopId, machineId: id, error }));
      }
    }
    if (due.shopOff || (timers.climateDue && !idleBusy(timers, settings))) {
      delete timers.climateDue;
      for (const id of await climatesToSwitchOff(this.env.DB, shopId, settings)) await switchOff(this.env, shopId, id, "climate.off", this);
    }
    timers.wakeAt = nextIdleWake(timers, settings, Date.now(), lead);
    await this.ctx.storage.put("idle", timers);
    await this.schedule();
    // What moves a timer is what moves who is on a resource and when it switches off: the boards read both again.
    this.toBoards({ type: "changed", what: "occupancy" });
  }

  async alarm(): Promise<void> {
    const now = Date.now();
    // What is due is settled before anything calls `schedule()`. It would otherwise find the work still
    // pending and set an alarm in the past, which fires again at once, and a runtime may drop an alarm
    // set to the time of the one that is running, leaving nothing to wake for the next lease.
    const idle = await this.ctx.storage.get<IdleTimers>("idle");
    const idleDue = typeof idle?.wakeAt === "number" && idle.wakeAt <= now;
    const watchers = await this.load<Watchers>("watchers", {});
    let lost = false;
    for (const watcher of Object.values(watchers)) {
      if (watcher.leaseUntil > now) continue;
      await this.bench(watcher.machineId);
      delete watchers[watcher.machineId];
      lost = true;
    }
    if (lost) await this.ctx.storage.put("watchers", watchers);
    if (await this.settleObservations()) await this.fill();
    if (idleDue) {
      const shopId = await this.shopId();
      // Settling sets the alarm for the timers; `schedule()` below sets it again for everything.
      if (shopId) await this.idleEvents(shopId, []);
    }
    await this.retryLines();
    // Also retries a slot that was open because every IO had just failed.
    await this.fill();
    await this.schedule();
  }

  /** When the idle rules will switch devices off, by device, for the board. Times already past are left out. */
  async idleSchedule(): Promise<Record<string, number>> {
    const timers = await this.ctx.storage.get<IdleTimers>("idle");
    const settings = await this.ctx.storage.get<IdleSettings>("idleSettings");
    if (!timers?.entries || !settings) return {};
    return idleScheduleOf(timers, parseIdleSettings(settings), Date.now());
  }

  /** How long before a power-off the shop's bots want to hear about it; null without one. */
  /** The shop's news, said in each place a commands bot announces in. */
  private sayTo(ws: WebSocket, channels: string[], message: BotMessage | undefined) {
    if (!Array.isArray(message)) return;
    for (const to of channels) tellBot(ws, sayFrame(message, { to }));
  }

  private async qqOfficialReminderLead(shopId: string): Promise<number | null> {
    if (!this.env.DB) return null;
    try {
      const rows = (
        await this.env.DB.prepare(
          "SELECT config_json, secret_json FROM shop_bots WHERE shop_id = ? AND enabled = 1 AND adapter = 'qq_official'",
        )
          .bind(shopId)
          .all<{ config_json: string; secret_json: string }>()
      ).results;
      const leads: number[] = [];
      for (const row of rows) {
        let rawConfig: unknown;
        let rawSecrets: Record<string, unknown>;
        try {
          rawConfig = JSON.parse(row.config_json || "{}");
          rawSecrets = JSON.parse(row.secret_json || "{}") as Record<string, unknown>;
        } catch {
          continue;
        }
        const config = parseBotConfigV2(rawConfig);
        if (!config.connection.qqOfficial?.appId?.trim()) continue;
        const secret = typeof rawSecrets.qqOfficialSecret === "string" ? rawSecrets.qqOfficialSecret.trim() : "";
        if (!secret) continue;
        if (config.broadcasts.idleReminderMinutes <= 0) continue;
        if (resolveBotV2AnnouncementDeliveries(config, { key: "idle.reminder", via: "system" }).length === 0) continue;
        leads.push(config.broadcasts.idleReminderMinutes * 60_000);
      }
      return leads.length ? Math.max(...leads) : null;
    } catch {
      return null;
    }
  }

  private async reminderLead(shopId?: string): Promise<number | null> {
    const leads = this.bots()
      .map((ws) => (ws.deserializeAttachment() as BotAttachment | null)?.reminderLeadMs)
      .filter((lead): lead is number => typeof lead === "number");
    const resolvedShopId = shopId ?? (await this.shopId()) ?? "";
    if (resolvedShopId && this.env.DB) {
      const qqLead = await this.qqOfficialReminderLead(resolvedShopId);
      if (typeof qqLead === "number") leads.push(qqLead);
    }
    return leads.length ? Math.max(...leads) : null;
  }

  /**
   * A deployment ahead or over, said where each bot's rules send
   * `platform.maintenance`. Bots lose their connection while the platform is
   * replaced, so `done` is also kept a while and said to each bot when it says
   * hello again, once.
   */
  async maintenance(notice: MaintenanceNotice): Promise<void> {
    if (notice.stage === "done") await this.ctx.storage.put("maintenanceDone", { at: Date.now(), told: [] } satisfies MaintenanceDone);
    else await this.ctx.storage.delete("maintenanceDone");
    for (const ws of this.bots()) await this.sayMaintenance(ws, notice);
  }

  /** Say a maintenance notice to one bot, by its rules. Returns the bot's id when it was one the shop knows. */
  private async sayMaintenance(ws: WebSocket, notice: MaintenanceNotice): Promise<string | null> {
    const attachment = ws.deserializeAttachment() as BotAttachment | null;
    if (!attachment?.commands) return null;
    try {
      const found = await this.botOf((await this.shopId()) ?? "", attachment.token);
      if (!found) return null;
      if (notice.stage === "done") {
        const done = await this.ctx.storage.get<MaintenanceDone>("maintenanceDone");
        if (!done || done.told.includes(found.bot.id)) return found.bot.id;
        await this.ctx.storage.put("maintenanceDone", { ...done, told: [...done.told, found.bot.id] } satisfies MaintenanceDone);
      }
      for (const { to, templates } of resolveBotV2AnnouncementDeliveries(found.bot.config, { key: "platform.maintenance", via: "system" })) {
        this.sayTo(ws, to, maintenanceMessage(notice, templates));
      }
      return found.bot.id;
    } catch {
      // A bot that left misses it.
      return null;
    }
  }

  /** An idle power-off ahead: an announcement like any other, said where each bot's rules send `idle.reminder`. */
  private async notify(notices: IdleNotice[]): Promise<void> {
    const shopId = (await this.shopId()) ?? "";
    for (const notice of notices) {
      for (const ws of this.bots()) {
        const attachment = ws.deserializeAttachment() as BotAttachment | null;
        if (!attachment?.commands) continue;
        try {
          const found = await this.botOf(shopId, attachment.token);
          if (!found) continue;
          for (const { to, templates } of resolveBotV2AnnouncementDeliveries(found.bot.config, { key: "idle.reminder", via: "system" })) {
            this.sayTo(ws, to, idleReminderMessage(notice, templates));
          }
        } catch {
          // A bot that left misses it; the power-off happens regardless.
        }
      }
    }
    if (shopId && notices.length) {
      await deliverQqOfficialIdleReminders(this.env, shopId, notices).catch((error) =>
        log.error("failed to deliver QQ Official idle reminders", {
          event: "qq_bot_idle_reminder_failed",
          shopId,
          error,
        }),
      );
    }
  }

  private async bench(machineId: string) {
    const candidates = await this.load<Candidates>("candidates", {});
    if (!candidates[machineId]) return;
    candidates[machineId] = { ...candidates[machineId]!, benchedUntil: Date.now() + BENCH_MS };
    await this.ctx.storage.put("candidates", candidates);
  }

  /**
   * Who may watch, best first:
   * 1. Not benched (one that just failed goes last unless watching fine right now)
   * 2. Dedicated always-on IoT hardware (`iot`)
   * 3. Shop bots (`bot:*`)
   * 4. Trusted HINATA IOs (proven to survive their own machine's power-off)
   * 5. Launchers, then other HINATA IOs, longest online first
   */
  private ranked(candidates: Candidates, watchers: Watchers, now: number, reliabilities: Reliabilities = {}): Candidate[] {
    const benched = (candidate: Candidate) =>
      (candidate.benchedUntil ?? 0) > now &&
      !Object.values(watchers[candidate.machineId]?.links ?? {}).some((link) => link.connected);
    const tier = (candidate: Candidate): number => {
      if (candidate.kind === "iot") return 0;
      if (isBot(candidate.machineId)) return 1;
      if (reliabilities[candidate.machineId]?.trusted) return 2;
      // It runs as long as the PC does; an IO only as long as its game.
      return candidate.kind === "launcher" ? 3 : 4;
    };
    return Object.values(candidates)
      .sort(
        (a, b) =>
          Number(benched(a)) - Number(benched(b)) ||
          tier(a) - tier(b) ||
          a.since - b.since,
      );
  }

  /** Forget bots whose connection is gone without a close (a deploy drops them silently). True if anything changed. */
  private pruneBots(candidates: Candidates, watchers: Watchers): boolean {
    const live = new Set(
      this.bots()
        .map((ws) => ws.deserializeAttachment() as BotAttachment | null)
        .filter((attachment): attachment is BotAttachment & { id: string } => !!attachment?.ha && !!attachment.id)
        .map((attachment) => botKey(attachment.id)),
    );
    let changed = false;
    for (const key of Object.keys(candidates)) {
      if (isBot(key) && !live.has(key)) {
        delete candidates[key];
        changed = true;
      }
    }
    for (const key of Object.keys(watchers)) {
      if (isBot(key) && !live.has(key)) {
        delete watchers[key];
        changed = true;
      }
    }
    return changed;
  }

  /**
   * Make the watchers match the ranking: the first `limit` candidates watch, bots ahead of IOs. One
   * that cannot be told is ranked last for a while and the next is tried. A watcher that is no
   * longer among them (a bot came online, the number came down) is sent home, but only once the ones
   * that stay hold a full state for every connection announced as watched; until then it keeps going,
   * so a handover has no gap, and the next snapshot that arrives calls this again.
   */
  private async fill(): Promise<void> {
    const watchers = await this.load<Watchers>("watchers", {});
    const candidates = await this.load<Candidates>("candidates", {});
    const shopId = await this.shopId();
    let changed = this.pruneBots(candidates, watchers);
    const limit = await this.limit();
    const now = Date.now();
    // Keep pending assignments so their original heartbeat can restore them,
    // but refill their slots even if an earlier replacement also went dark.
    const held = Object.values(watchers).filter((watcher) => watcher.held !== undefined);
    const kept = new Set(held.map((watcher) => watcher.machineId));
    let built = false;
    let watch: Watch | null = null;
    const clientLines = async (kind: Line["kind"]) =>
      Object.values(await this.load<Lines>("lines", {})).some((line) => !line.onGateway && line.kind === kind);
    // Before this object has looked at the shop it cannot say; building the watch looks.
    const unknown = (await this.load<LineHost | null>("lineHost", null)) === null;
    const slots = unknown || (await clientLines("ha")) ? limit : 0;
    if (shopId) {
      for (const candidate of this.ranked(candidates, watchers, now, await this.load<Reliabilities>("reliability", {}))) {
        if (kept.size >= slots + held.length) break;
        if (kept.has(candidate.machineId)) continue;
        if (watchers[candidate.machineId]) {
          kept.add(candidate.machineId);
          continue;
        }
        if (!built) {
          watch = await this.buildWatch(shopId);
          built = true;
        }
        if (!watch) {
          // Nothing to watch: no Home Assistant has a read-only account yet.
          await this.release(watchers);
          return;
        }
        const watcher = watcherOf(candidate);
        if (await this.reassign(watcher, watch, false)) {
          watchers[candidate.machineId] = watcher;
          kept.add(candidate.machineId);
        } else {
          candidates[candidate.machineId] = { ...candidate, benchedUntil: Date.now() + BENCH_MS };
        }
        changed = true;
      }
      if (await this.giveMijia(shopId, watchers, candidates, kept, await clientLines("mijia"), watch)) changed = true;
      if (await this.retire(watchers, kept)) changed = true;
    }
    if (changed) {
      await this.ctx.storage.put("candidates", candidates);
      await this.ctx.storage.put("watchers", watchers);
    }
    await this.schedule();
    await this.publish(watchers);
  }

  /**
   * See that one client keeps the shop's Mijia accounts: one that already watches, else one more
   * than the shop's number. Whoever has them keeps them while it is here, even when its machine
   * went dark: two connections of one account would end each other in turn. A bot takes them from a
   * machine all the same, since it does not go off with one, unless it has failed since it connected.
   * True if anything changed.
   */
  private async giveMijia(shopId: string, watchers: Watchers, candidates: Candidates, kept: Set<string>, wanted: boolean, built: Watch | null): Promise<boolean> {
    const holder = Object.values(watchers).find((watcher) => watcher.mijia);
    const bot = Object.values(candidates).some((candidate) => isBot(candidate.machineId) && candidate.lines && candidate.benchedUntil === undefined);
    const handOver = !!holder && !isBot(holder.machineId) && bot;
    if (holder && wanted && !handOver) {
      kept.add(holder.machineId);
      return false;
    }
    if (holder) delete holder.mijia;
    if (!wanted) return !!holder;
    const watch = built ?? await this.buildWatch(shopId);
    if (!watch?.mijia.length) return !!holder;
    // It lets go of the account before the bot takes it up.
    if (handOver) await this.reassign(holder, watch, true);
    const now = Date.now();
    const order = this.ranked(candidates, watchers, now, await this.load<Reliabilities>("reliability", {})).filter((candidate) => candidate.lines);
    // A bot that has not failed first, then one that watches already, as long as it is not in question.
    const last = (candidate: Candidate) => (isBot(candidate.machineId) && candidate.benchedUntil === undefined ? 0 : kept.has(candidate.machineId) ? 1 : 2);
    order.sort((a, b) => last(a) - last(b));
    for (const candidate of order) {
      const watcher = watchers[candidate.machineId] ?? watcherOf(candidate);
      if (watcher.held !== undefined) continue;
      watcher.mijia = true;
      if (await this.reassign(watcher, watch, true)) {
        watchers[candidate.machineId] = watcher;
        kept.add(candidate.machineId);
        return true;
      }
      delete watcher.mijia;
      candidates[candidate.machineId] = { ...candidate, benchedUntil: Date.now() + BENCH_MS };
    }
    return true;
  }

  /** Send outranked watchers home when the ones that stay already hold everything announced as watched. */
  private async retire(watchers: Watchers, kept: ReadonlySet<string>): Promise<boolean> {
    const excess = Object.keys(watchers).filter((key) => !kept.has(key));
    if (!excess.length) return false;
    const now = Date.now();
    // One watcher alone carries the Mijia accounts, and it is never sent home for its rank.
    const announced = (await this.load<string[]>("eventConnections", [])).filter((id) => !isMijiaConnection(id));
    const covered = announced.every((connection) =>
      [...kept].some((key) => {
        const link = watchers[key]?.links[connection];
        return !!watchers[key] && watchers[key]!.held === undefined && watchers[key]!.leaseUntil > now && !!link?.connected && link.snapshot;
      }),
    );
    if (!covered) return false;
    for (const key of excess) {
      await this.tell(watchers[key]!, null);
      delete watchers[key];
    }
    return true;
  }

  /**
   * Send the watch to one watcher under a new term. False when it could not be told.
   * With `keepSnapshots` the connections it already delivered stay announced
   * while its new term catches up; they are dropped if they left the watch.
   */
  private async reassign(watcher: Watcher, watch: Watch, keepSnapshots: boolean): Promise<boolean> {
    const term = (await this.load<number>("term", 0)) + 1;
    await this.ctx.storage.put("term", term);
    if (!(await this.tell(watcher, { ...watch, term }))) return false;
    const wanted = new Set([...watch.connections, ...(watcher.mijia ? watch.mijia : [])].map((connection) => connection.id));
    // A line's report has to find that it was asked for.
    if (watcher.lines) for (const id of wanted) watcher.links[id] ??= { connected: false, snapshot: false };
    watcher.links = Object.fromEntries(
      Object.entries(watcher.links)
        .filter(([id]) => wanted.has(id))
        .map(([id, link]) => [id, { connected: link.connected, snapshot: keepSnapshots && link.snapshot }]),
    );
    watcher.term = term;
    // It has one lease period to report; its first report is the full state.
    watcher.leaseUntil = Date.now() + LEASE_MS;
    return true;
  }

  /** Storing a report failed: have the IO subscribe again so a full state arrives to store. */
  private async resync(machineId: string, term: number, connection: string) {
    const now = Date.now();
    if (now - this.lastResync < RESYNC_MS) return;
    this.lastResync = now;
    const shopId = await this.shopId();
    const watchers = await this.load<Watchers>("watchers", {});
    const watcher = watchers[machineId];
    if (!shopId || !watcher || watcher.term !== term) return;
    if (watcher.links[connection]) watcher.links[connection]!.snapshot = false;
    const watch = await this.buildWatch(shopId);
    if (!watch || !(await this.reassign(watcher, watch, true))) return;
    await this.ctx.storage.put("watchers", watchers);
    await this.publish(watchers);
  }

  /** Work on the lines shares the queue of the watchers' reports: both write what a device shows. */
  private lineWork<T>(work: () => Promise<T>): Promise<T> {
    const turn = this.reports.then(work);
    this.reports = turn.catch(() => undefined);
    return turn;
  }

  private mijiaToken(shopId: string, accountId: string, rejected?: string): Promise<OpenMijiaAccount | null> {
    const run = this.renewals.then(() => {
      const key = this.env.URL_ENCRYPTION_KEY;
      return key ? mijiaToken(this.env.DB, shopId, accountId, key, rejected === undefined ? {} : { rejected }) : null;
    });
    this.renewals = run.catch(() => undefined);
    return run;
  }
  private renewals: Promise<unknown> = Promise.resolve();

  /**
   * A new token for an account whose token was rejected. It has its own queue,
   * not the reports': a power-off made while a report is handled may need one.
   */
  async mijiaRenew(shopId: string, accountId: string, rejected?: string): Promise<string | null> {
    const open = await this.mijiaToken(shopId, accountId, rejected);
    const line = (await this.load<Lines>("lines", {}))[accountId];
    // The connection that is open stays; the new token is for the next time it has to connect.
    // A client is given it when the broker refuses the old one.
    if (open && line?.onGateway) await this.openLine(shopId, accountId, this.mijiaLineRecipe(shopId, open, line), false);
    return open?.accessToken ?? null;
  }

  private mijiaLineRecipe(shopId: string, { account, accessToken }: OpenMijiaAccount, line: Line): Recipe {
    return mijiaRecipe({
      owner: platformGateway(this.env)?.owner ?? "",
      tag: lineTag(shopId, account.id),
      region: "cn",
      clientUuid: account.uuid,
      accessToken,
      properties: shownBy(line),
      devices: [...new Set(line.bindings.map((binding) => didOf(binding.entityId)))],
    });
  }

  /** Who keeps the lines now. An answer that cannot be read changes nothing. */
  private async lineHost(): Promise<LineHost> {
    try {
      return (await readLineHost(this.env.DB)).host === "gateway" && platformGateway(this.env) ? "gateway" : "clients";
    } catch {
      return this.load<LineHost>("lineHost", "clients");
    }
  }

  /** Have the gateway keep a line. False when it could not be asked, or is not to keep any. */
  private async openLine(shopId: string, id: string, recipe: Recipe, restart: boolean): Promise<boolean> {
    const gateway = platformGateway(this.env);
    // Asked again here, so that nothing late can wake a gateway that was let go of.
    if (!gateway || (await this.lineHost()) !== "gateway") return false;
    try {
      await gateway.api.open(lineId(gateway.owner, shopId, id), recipe, { restart });
      return true;
    } catch (error) {
      log.error("could not have the gateway open a line", { shopId, connectionId: id, error });
      return false;
    }
  }

  private async closeLine(shopId: string, id: string) {
    const gateway = platformGateway(this.env);
    await gateway?.api.close(lineId(gateway.owner, shopId, id))
      .catch((error) => log.error("could not have the gateway close a line", { shopId, connectionId: id, error }));
  }

  /** The entities and devices the shop's enabled resources are bound to, and what each drives, kept for `apply`. */
  private async boundEntities(shopId: string): Promise<Array<{ connectionId: string; binding: MijiaBinding }>> {
    const rows = (await this.env.DB.prepare(
      `SELECT c.device_id, c.capability, c.config_json FROM device_capabilities c JOIN machines m ON m.shop_id = c.shop_id AND m.id = c.device_id
       WHERE c.shop_id = ? AND c.capability IN ('power', 'climate') AND m.enabled = 1 ORDER BY c.device_id, c.capability`,
    ).bind(shopId).all<{ device_id: string; capability: "power" | "climate"; config_json: string }>()).results;
    const targets: Targets = {};
    const bound = [];
    for (const row of rows) {
      const config = JSON.parse(row.config_json) as HaEntityConfig;
      if (!config.connectionId || !config.entityId) continue;
      (targets[entityKey(config.connectionId, config.entityId)] ??= []).push({ deviceId: row.device_id, capability: row.capability });
      bound.push({ connectionId: config.connectionId, binding: { capability: row.capability, entityId: config.entityId, ...(config.mijia ? { climate: config.mijia } : {}) } });
    }
    await this.ctx.storage.put("targets", targets);
    return bound;
  }

  /** The Home Assistants a line can be kept to, with the token for it. The clients are only given one that switches nothing. */
  private async haLines(shopId: string, bound: Awaited<ReturnType<ShopHub["boundEntities"]>>, host: LineHost): Promise<HaWatch["connections"]> {
    const key = this.env.URL_ENCRYPTION_KEY;
    if (!key) return [];
    const connections: HaWatch["connections"] = [];
    for (const connection of await listHaConnections(this.env.DB, shopId)) {
      const entities = [...new Set(bound.filter((one) => one.connectionId === connection.id).map((one) => one.binding.entityId))];
      if (!entities.length) continue;
      if (!connection.readToken && host === "clients") {
        // Saved before read-only accounts existed, so nobody ever tried; nothing else would.
        if (connection.readAccess === null) this.makeReadAccess(shopId, connection.id);
        continue;
      }
      let token: string;
      try {
        token = await decryptSecret(connection.readToken ?? connection.token, key);
      } catch {
        continue;
      }
      // Inside the shop the local address is usually the one that works; the gateway is not inside.
      const urls = host === "gateway" ? [connection.url] : [...new Set([connection.internalUrl, connection.url].filter((url): url is string => !!url))];
      connections.push({ id: connection.id, urls, token, entities });
    }
    return connections;
  }

  /**
   * Bring the lines in order with the shop: one for each account and Home
   * Assistant some enabled device is on. With the gateway as host it is told of
   * each; with the clients, `fill` hands them out, and whatever the gateway
   * still had is taken from it first, since two of the same Mijia client would
   * push each other out.
   */
  private syncLines(shopId: string): Promise<void> {
    return this.lineWork(() => this.bringLines(shopId));
  }

  private async bringLines(shopId: string): Promise<void> {
    const host = await this.lineHost();
    const bound = await this.boundEntities(shopId);
    const before = await this.load<Lines>("lines", {});
    const lines: Lines = {};
    const opened: string[] = [];
    const keep = async (id: string, kind: Line["kind"], subscribed: string, bindings: MijiaBinding[], recipe: ((line: Line) => Promise<Recipe | null>)) => {
      const old = before[id];
      const same = old?.subscribed === subscribed;
      const line: Line = same ? { ...old!, bindings } : { kind, subscribed, bindings, onGateway: false, live: false, values: {}, offline: [], entities: {} };
      if (host === "gateway") {
        const wanted = await recipe(line);
        // Kept as not subscribed when the gateway could not be asked, so the next check asks again.
        if (!wanted || !(await this.openLine(shopId, id, wanted, !same || !old!.onGateway))) Object.assign(line, { subscribed: "", live: false });
        else if (!same || !old!.onGateway) line.live = false;
        // It may have it either way; closing what it does not have does no harm.
        line.onGateway = true;
        if (line.live) opened.push(id);
      } else {
        line.live = false;
        if (old?.onGateway) await this.closeLine(shopId, id);
        line.onGateway = false;
      }
      lines[id] = line;
    };

    const accounts = new Map((await listMijiaAccounts(this.env.DB, shopId)).map((account) => [account.id, account]));
    for (const id of new Set(bound.map((one) => one.connectionId))) {
      const account = accounts.get(id);
      if (!account || account.signInNeeded) continue;
      // Resources on the same switch show the same thing.
      const bindings = [...new Map(bound.filter((one) => one.connectionId === id).map((one) => [`${one.binding.capability}|${one.binding.entityId}`, one.binding])).values()];
      // Signing in again makes another client of it, which has to connect as itself.
      const subscribed = JSON.stringify([account.uuid, shownBy({ bindings }).map(propertyKey).sort()]);
      await keep(id, "mijia", subscribed, bindings, async (line) => {
        const open = await this.mijiaToken(shopId, id).catch(() => openMijiaAccount(account, this.env.URL_ENCRYPTION_KEY));
        return open && this.mijiaLineRecipe(shopId, open, line);
      });
    }
    for (const connection of await this.haLines(shopId, bound, host)) {
      const subscribed = await sha256Hex(JSON.stringify([connection.urls, connection.token, [...connection.entities].sort()]));
      await keep(connection.id, "ha", subscribed, [], async () => haRecipe({
        owner: platformGateway(this.env)!.owner, tag: lineTag(shopId, connection.id), url: connection.urls[0]!, token: connection.token, entityIds: connection.entities,
      }));
    }
    await this.ctx.storage.put("lines", lines);
    await this.ctx.storage.put("lineHost", host);
    for (const id of Object.keys(before)) if (!lines[id] && before[id]!.onGateway) await this.closeLine(shopId, id);
    // `refresh` forgot what was applied, and nobody will say again what a connection that stayed has said.
    for (const id of opened) {
      if (lines[id]!.kind === "mijia") await this.readMijia(shopId, id, null);
      else await this.apply(id, Object.entries(lines[id]!.entities).map(([entityId, entity]) => entityState(entityId, entity)), false);
    }
    await this.settleLines();
  }

  /** After a line changed: say which connections are live, and wake for one still to be read. */
  private async settleLines() {
    await this.publish(await this.load<Watchers>("watchers", {}));
    await this.schedule();
  }

  private async putLine(id: string, change: (line: Line) => void): Promise<Line | null> {
    const lines = await this.load<Lines>("lines", {});
    const line = lines[id];
    if (!line) return null;
    change(line);
    await this.ctx.storage.put("lines", lines);
    return line;
  }

  /** Change what one watcher is known to have of a connection, unless its assignment is over. */
  private async putLink(from: LineSource, id: string, change: (link: Link) => void): Promise<void> {
    const watchers = await this.load<Watchers>("watchers", {});
    const watcher = watchers[from.machineId];
    if (!watcher || watcher.term !== from.term) return;
    watcher.leaseUntil = Date.now() + LEASE_MS;
    change((watcher.links[id] ??= { connected: false, snapshot: false }));
    await this.ctx.storage.put("watchers", watchers);
  }

  /** What was heard on a line, from the gateway or, with `from`, from the client that keeps it. */
  async lineHeard(shopId: string, id: string, heard: LineReading, from?: LineSource): Promise<void> {
    await this.rememberShop(shopId);
    const arrivedAt = this.reportTime();
    return this.lineWork(async () => {
      const line = (await this.load<Lines>("lines", {}))[id];
      if (from) {
        const watcher = (await this.load<Watchers>("watchers", {}))[from.machineId];
        // An earlier assignment, or a client that is no watcher: not ours to trust.
        if (!line || line.onGateway || watcher?.term !== from.term || !watcher.links[id]) return;
      } else if (!line?.onGateway) {
        // It is not to keep this any more, and was not told.
        await this.closeLine(shopId, id);
        return;
      }
      const { reading } = heard;
      const refused = heard.kind === "ha" ? heard.reading.subscriptionRefused : heard.reading.subscriptionsRefused;
      if (refused) log.warn("a line's subscription was refused", { shopId, connectionId: id, refused });
      if (reading.down) {
        if (from) await this.putLink(from, id, (link) => Object.assign(link, { connected: false, snapshot: false, awaiting: false }));
        else await this.putLine(id, (one) => { one.live = false; one.awaiting = false; });
        await this.putLine(id, (one) => { delete one.retryAt; });
        await this.settleLines();
        if (heard.kind === "mijia" && reading.tokenRefused) await this.reviveMijia(shopId, id);
        return;
      }
      if (heard.kind === "mijia") await this.takeMijia(shopId, id, heard.reading, from);
      else await this.takeHa(shopId, id, heard.reading, from, arrivedAt);
      await this.settleLines();
    });
  }

  // Home Assistant.

  private async takeHa(shopId: string, id: string, reading: HaReading, from: LineSource | undefined, arrivedAt: number): Promise<void> {
    if (reading.gap) {
      // Some of what changed was never heard: only a new subscription says how things are.
      await this.restartLine(shopId, id, from);
      return;
    }
    if (reading.opened) {
      if (from) await this.putLink(from, id, (link) => Object.assign(link, { connected: true, snapshot: false, awaiting: true }));
      else await this.putLine(id, (line) => { line.live = false; line.awaiting = true; });
    }
    if (!reading.changes.length) return;
    const awaiting = from
      ? !!(await this.load<Watchers>("watchers", {}))[from.machineId]?.links[id]?.awaiting
      : !!(await this.load<Lines>("lines", {}))[id]?.awaiting;
    const full = awaiting && reading.changes.some((change) => change.whole);
    const said = new Set<string>();
    const line = await this.putLine(id, (one) => {
      for (const change of reading.changes) {
        const known = one.entities[change.entityId];
        // Two clients tell the same story, and the slower one must not take it back.
        const stale = known?.updated !== undefined && change.updated !== undefined && change.updated < known.updated;
        // A first report says every entity, whatever is known of it.
        if (!stale || change.whole) said.add(change.entityId);
        if (stale) continue;
        const attributes = change.whole ? change.attributes : { ...known?.attributes, ...change.attributes };
        for (const name of change.dropped) delete attributes[name];
        const changed = change.changed ?? (change.state !== undefined && change.state !== known?.state ? change.updated : known?.changed);
        const updated = change.updated ?? known?.updated;
        one.entities[change.entityId] = {
          state: change.state ?? known?.state ?? "unknown", attributes, ...(changed === undefined ? {} : { changed }), ...(updated === undefined ? {} : { updated }),
        };
      }
    });
    if (!line) return;
    const states = [...said].map((entityId) => entityState(entityId, line.entities[entityId]!));
    if (from) {
      if (full) await this.putLink(from, id, (link) => { link.awaiting = false; });
      await this.takeReport(shopId, from.machineId, { method: "ha.states", params: { term: from.term, connection: id, full, states } }, arrivedAt);
      return;
    }
    if (await this.apply(id, states, line.live && !full) === "failed") {
      await this.restartLine(shopId, id, undefined);
      return;
    }
    if (full) await this.putLine(id, (one) => { one.live = true; one.awaiting = false; });
  }

  /** Connect again for a full state. */
  private async restartLine(shopId: string, id: string, from: LineSource | undefined): Promise<void> {
    if (from) {
      await this.resync(from.machineId, from.term, id);
      return;
    }
    await this.putLine(id, (line) => { line.live = false; line.subscribed = ""; });
    await this.bringLines(shopId);
  }

  // Mijia.

  private async takeMijia(shopId: string, id: string, reading: MijiaReading, from: LineSource | undefined): Promise<void> {
    const link = from && (await this.load<Watchers>("watchers", {}))[from.machineId]?.links[id];
    const wasLive = from ? !!link?.connected && link.snapshot : !!(await this.load<Lines>("lines", {}))[id]?.live;
    if (from) await this.putLink(from, id, (one) => { one.connected = true; });
    if (reading.readAll) await this.readMijia(shopId, id, reading.since);
    await this.takeMijiaChanges(shopId, id, reading, wasLive);
  }

  /** The broker refused the token: connect with a new one, or give up until someone signs in again. */
  private async reviveMijia(shopId: string, accountId: string) {
    const account = (await listMijiaAccounts(this.env.DB, shopId)).find((one) => one.id === accountId) ?? null;
    const used = await openMijiaAccount(account, this.env.URL_ENCRYPTION_KEY);
    let open: OpenMijiaAccount | null;
    try {
      open = await this.mijiaToken(shopId, accountId, used?.accessToken);
    } catch (error) {
      // Xiaomi cannot be reached: the line goes on trying, and its next refusal comes back here.
      log.warn("could not renew a refused Mijia token", { shopId, accountId, error });
      return;
    }
    if (!open) log.warn("a Mijia account has to sign in again", { shopId, accountId });
    const line = (await this.load<Lines>("lines", {}))[accountId];
    if (line?.onGateway) {
      if (open) await this.openLine(shopId, accountId, this.mijiaLineRecipe(shopId, open, line), true);
      else await this.closeLine(shopId, accountId);
      return;
    }
    const watchers = await this.load<Watchers>("watchers", {});
    const holder = Object.values(watchers).find((watcher) => watcher.mijia);
    if (!holder) return;
    const watch = await this.buildWatch(shopId);
    if (!watch) await this.release(watchers);
    else if (await this.reassign(holder, watch, true)) await this.ctx.storage.put("watchers", watchers);
  }

  /**
   * Read every property and store what the devices show; the account is live
   * from then on. `since` is when the connection opened: what was pushed after
   * it is applied after this, so an order by time holds. Null for a read of our
   * own, which counts as older than any push still on its way.
   */
  private async readMijia(shopId: string, accountId: string, since: number | null): Promise<void> {
    const line = (await this.load<Lines>("lines", {}))[accountId];
    if (!line) return;
    const properties = shownBy(line);
    const at = since ?? Date.now() - 10_000;
    const live = async (value: boolean) => {
      if (line.onGateway) await this.putLine(accountId, (one) => { one.live = value; });
      const watchers = await this.load<Watchers>("watchers", {});
      const link = Object.values(watchers).find((watcher) => watcher.mijia)?.links[accountId];
      if (!line.onGateway && link) {
        link.snapshot = value && link.connected;
        await this.ctx.storage.put("watchers", watchers);
      }
    };
    try {
      let open = await this.mijiaToken(shopId, accountId);
      if (!open) throw new MijiaError("the account has to sign in again", true);
      const read = await readMijiaProperties(open.accessToken, properties).catch(async (error) => {
        if (!(error instanceof MijiaError) || !error.unauthorized) throw error;
        open = await this.mijiaToken(shopId, accountId, open!.accessToken);
        if (!open) throw error;
        return readMijiaProperties(open.accessToken, properties);
      });
      const offline = [...new Set(read.filter((item) => item.code === DEVICE_OFFLINE).map((item) => item.did))];
      const values = Object.fromEntries(read.filter((item) => item.code === 0).map((item) => [propertyKey(item), item.value]));
      const stamp = new Date(at).toISOString();
      const applied = await this.apply(accountId, line.bindings.map((binding) => ({
        entity_id: binding.entityId, last_changed: null, last_updated: stamp, ...mijiaState(binding, values, offline.includes(didOf(binding.entityId))),
      })), false, "mijia");
      if (applied === "failed") throw new Error("the state could not be stored");
      await this.putLine(accountId, (one) => { one.values = values; one.offline = offline; delete one.retryAt; });
      await live(true);
    } catch (error) {
      log.warn("could not read a Mijia account's devices", { shopId, accountId, error });
      await this.putLine(accountId, (one) => { one.retryAt = Date.now() + LINE_RETRY_MS; });
      await live(false);
    }
  }

  /** Apply what was pushed, in order. `announce`: it was live already, so a switch that moved is news. */
  private async takeMijiaChanges(shopId: string, accountId: string, reading: MijiaReading, announce: boolean): Promise<void> {
    if (!reading.changes.length) return;
    let back: number | null = null;
    const reports: HaEntityState[] = [];
    await this.putLine(accountId, (line) => {
      for (const change of reading.changes) {
        const offline = new Set(line.offline);
        if (change.kind === "property") {
          line.values[propertyKey(change)] = change.value;
          // It spoke, so it is online, whatever was said before.
          offline.delete(change.did);
        } else if (change.state === "offline") offline.add(change.did);
        else if (change.state === "online" && offline.delete(change.did)) back = change.at;
        line.offline = [...offline];
        // What it was before it went away is not what it is now; the read below says.
        if (change.kind === "state" && change.state !== "offline") continue;
        const at = new Date(change.at).toISOString();
        for (const binding of line.bindings) {
          if (didOf(binding.entityId) !== change.did) continue;
          if (change.kind === "property" && !propertiesOf(binding).some((one) => propertyKey(one) === propertyKey(change))) continue;
          reports.push({ entity_id: binding.entityId, last_changed: at, last_updated: at, ...mijiaState(binding, line.values, offline.has(change.did)) });
        }
      }
    });
    const stored = await this.apply(accountId, reports, announce, "mijia");
    // What was pushed is lost to storage, or a device that was away may have changed meanwhile: read it all.
    if (stored === "failed" || back !== null) await this.readMijia(shopId, accountId, stored === "failed" ? null : back);
  }

  /** Accounts whose devices could not be read when their connection opened. */
  private async retryLines(): Promise<void> {
    const shopId = await this.shopId();
    const now = Date.now();
    if (!shopId || !Object.values(await this.load<Lines>("lines", {})).some((line) => line.retryAt !== undefined && line.retryAt <= now)) return;
    await this.lineWork(async () => {
      for (const [id, line] of Object.entries(await this.load<Lines>("lines", {})))
        if (line.retryAt !== undefined && line.retryAt <= now) await this.readMijia(shopId, id, null);
      await this.settleLines();
    });
  }

  /**
   * The hourly check. `open` are this shop's lines the gateway has open; null
   * when it was not or could not be asked, which says nothing about them.
   */
  async linesCheck(shopId: string, open: readonly string[] | null): Promise<void> {
    await this.rememberShop(shopId);
    for (const account of await listMijiaAccounts(this.env.DB, shopId)) {
      if (!account.signInNeeded && mijiaRenewalDue(account)) await this.mijiaRenew(shopId, account.id).catch((error) => log.warn("could not renew a Mijia token", { shopId, accountId: account.id, error }));
    }
    const lines = await this.ctx.storage.get<Lines>("lines");
    // A shop that was not told of the change of host, or that nobody ever told of its lines.
    if (!lines || (await this.lineHost()) !== (await this.load<LineHost>("lineHost", "clients"))) {
      await this.refresh(shopId);
      return;
    }
    if (!open) return;
    const missing = Object.entries(lines).filter(([id, line]) => line.onGateway && (!open.includes(id) || !line.subscribed));
    if (!missing.length) return;
    await this.lineWork(async () => {
      for (const [id] of missing) await this.putLine(id, (line) => { line.live = false; line.subscribed = ""; });
      await this.bringLines(shopId);
    });
  }

  /** What the clients are to keep: null when that is nothing, or the gateway does it. */
  private async buildWatch(shopId: string): Promise<Watch | null> {
    const host = await this.load<LineHost | null>("lineHost", null);
    // This object has not looked at the shop yet.
    if (host === null) await this.bringLines(shopId);
    if ((await this.load<LineHost>("lineHost", "clients")) === "gateway") return null;
    const connections = await this.haLines(shopId, await this.boundEntities(shopId), "clients");
    const mijia: ClientLine[] = [];
    for (const [id, line] of Object.entries(await this.load<Lines>("lines", {}))) {
      if (line.kind !== "mijia") continue;
      const open = await this.mijiaToken(shopId, id).catch(() => null);
      if (open) mijia.push(clientLine(id, this.mijiaLineRecipe(shopId, open, line)));
    }
    return connections.length || mijia.length ? { connections, mijia } : null;
  }

  /** Connections a read-only account is being made for right now. */
  private makingReadAccess = new Set<string>();
  /** What makes the account; a test replaces it. */
  private provision: typeof provisionReadAccess = provisionReadAccess;

  /**
   * Make the read-only account for a connection that never had one, once an IO is here to use it,
   * and start the watch when it is ready. Done here and not in a request because this object is
   * the one place per shop that can see it already running: two runs would each create a user in
   * Home Assistant and leave the first with a token that still works. A connection that ends up
   * `needs_admin` or `failed` is not tried again; the board's editor says why.
   */
  private makeReadAccess(shopId: string, connectionId: string) {
    const key = this.env.URL_ENCRYPTION_KEY;
    const origin = this.env.APP_ORIGIN;
    if (!key || !origin || this.makingReadAccess.has(connectionId)) return;
    this.makingReadAccess.add(connectionId);
    const run = this.provision(this.env.DB, shopId, connectionId, key, { origin })
      .then((result) => (result.access === "ready" ? this.refresh(shopId) : undefined))
      .catch((error) => log.error(`could not set up read access for Home Assistant connection ${connectionId}`, { shopId, connectionId, error }))
      .finally(() => this.makingReadAccess.delete(connectionId));
    this.ctx.waitUntil?.(run);
  }

  /**
   * Store what a watcher reported and push it to the pages of the devices it
   * drives. A report that is a repeat, or older than what is already applied (the
   * second watcher saw the same event, or saw it later), changes nothing. False
   * when the facts could not be stored.
   */
  private async apply(connectionId: string, reported: HaEntityState[], announcePower: boolean, channel: "ha" | "mijia" = "ha"): Promise<"stored" | "failed" | "power-off"> {
    const shopId = await this.shopId();
    if (!shopId) return "stored";
    const states = await this.load<Record<string, WatchedState>>("states", {});
    const targets = await this.load<Targets>("targets", {});
    const applied: Record<string, WatchedState> = {};
    const writes: StateWrite[] = [];
    const pushes: Array<[string, Record<string, unknown>]> = [];
    /** What the report says of each device's power, for the idle timers. */
    const idleSignals: IdleSignal[] = [];
    /** Machines this report says lost power: their watch is released, as on any power-off. */
    const lostPower: string[] = [];
    for (const item of reported) {
      const key = entityKey(connectionId, item.entity_id);
      const previous = applied[key] ?? states[key];
      const stamp = stampOf(item);
      if (previous && superseded(previous, item, stamp)) continue;
      const next: WatchedState = { state: item.state, attributes: item.attributes, lastChanged: item.last_changed, stamp };
      applied[key] = next;
      const at = item.last_changed ? new Date(item.last_changed) : undefined;
      for (const target of targets[key] ?? []) {
        // A switch between off and on that a current watcher saw happen: the change says so, and
        // that is what the bots are told. A first snapshot, a held watcher, or a device coming back
        // from `unavailable` stores the state without it.
        const before = !previous ? null : target.capability === "climate" ? climatePower(previous.state)
          : previous.state === "on" || previous.state === "off" ? previous.state : null;
        const after = target.capability === "climate" ? climatePower(next.state)
          : next.state === "on" || next.state === "off" ? next.state : null;
        const switched = announcePower && before && after && before !== after ? { payload: { switched: { from: before, to: after } } } : {};
        const device = { id: target.deviceId };
        if (target.capability === "power") {
          // A repeat of the same state (an attribute-only update) has nothing new to say.
          if (previous?.state === next.state) continue;
          const power = next.state === "on" || next.state === "off" ? next.state : null;
          writes.push({ device, capability: "power", key: "power", value: power, ...(at ? { at } : {}), ...switched });
          pushes.push([target.deviceId, { type: "state", power }]);
          // Off to on restarts the timer; anything else that reads `on` (a first
          // report, back from `unavailable`) only says the device is on.
          if (power === "on") {
            const when = at ? { at: at.getTime() } : {};
            if (previous?.state === "off") idleSignals.push({ kind: "on", deviceId: target.deviceId, ...when });
            idleSignals.push({ kind: "seen", deviceId: target.deviceId, ...when });
          } else if (power === "off") idleSignals.push({ kind: "off", deviceId: target.deviceId });
          // Only a real on-to-off move: `unavailable` reads as null, and a Home
          // Assistant hiccup must not release a working watch.
          if (power === "off" && previous?.state === "on") lostPower.push(target.deviceId);
        } else {
          const known = next.state !== "unavailable" && next.state !== "unknown";
          const view = known ? climateState(next.state, next.attributes) : null;
          // The page shows room temperature too, so it gets every change and the
          // log only gets the setting.
          writes.push({ device, capability: "climate", key: "view", value: view, quiet: true, ...(at ? { at } : {}) });
          if (!previous || JSON.stringify(settingOf(previous)) !== JSON.stringify(settingOf(next))) {
            // HA leaves last_changed alone when only temperature or fan settings change.
            const settingAt = previous?.state === next.state && stamp !== null ? new Date(stamp) : at;
            writes.push({ device, capability: "climate", key: "climate", value: known ? settingOf(next) : null, ...(settingAt ? { at: settingAt } : {}), ...switched });
          }
          pushes.push([target.deviceId, { type: "state", climate: view }]);
        }
      }
    }
    if (writes.length) {
      const bus = createRuntimeBus({ db: this.env.DB, env: this.env, shopId, hub: this, via: { channel, resourceId: null } });
      try {
        for (let start = 0; start < writes.length; start += WRITE_CHUNK) await bus.reportMany(writes.slice(start, start + WRITE_CHUNK));
      } catch (error) {
        log.error(`could not write ${writes.length} state changes`, { shopId, writes: writes.length, error });
        return "failed";
      }
    }
    if (Object.keys(applied).length) await this.ctx.storage.put("states", { ...states, ...applied });
    // Pages and boards are told of a device's change only while the device is live, that is while
    // every Home Assistant connection it uses is announced. Until then a report is not yet the
    // device's state (a first snapshot, a held watcher); the announcement brings it once it is.
    const announced = new Set(await this.load<string[]>("eventConnections", []));
    const connectionsOf = new Map<string, string[]>();
    for (const [key, list] of Object.entries(targets))
      for (const target of list) connectionsOf.set(target.deviceId, [...(connectionsOf.get(target.deviceId) ?? []), connectionOf(key)]);
    const live = (deviceId: string) => (connectionsOf.get(deviceId) ?? []).every((id) => announced.has(id));
    for (const [deviceId, frame] of pushes) {
      if (!live(deviceId)) continue;
      this.toPages(deviceId, frame);
      this.toBoards({ ...frame, deviceId });
    }
    // Switched on starts a device's idle timer; switched off ends it.
    if (idleSignals.length) await this.idleEvents(shopId, idleSignals);
    // Home Assistant confirming the machine is off: the same observation the
    // platform's own power-off opened, now with the machine's state as evidence
    // rather than only the command having been accepted.
    for (const deviceId of lostPower) await this.poweredOff(shopId, deviceId, { confirmed: true });
    return lostPower.length ? "power-off" : "stored";
  }

  /**
   * Make `ha_event_connections` match the watchers and the gateway's lines: a
   * connection is in it when a live watcher has it subscribed and has delivered
   * its full state, or the gateway has it open and it was read. Called after
   * every change; the table is only written, and pages only told, when the set
   * moved. A failed write is retried by the next call.
   */
  private async publish(watchers: Watchers) {
    // Who is watching is told to the boards on its own: it changes without a connection starting or stopping.
    await this.announceWatchers(watchers);
    const shopId = await this.shopId();
    if (!shopId) return;
    const now = Date.now();
    const live = new Set<string>();
    for (const watcher of Object.values(watchers)) {
      if (watcher.leaseUntil <= now) continue;
      // Held: the machine is off and this IO has not yet proved it is not. Its
      // subscription is still running, but its last snapshot is from before the
      // power-off, so the connection is not announced live on its say-so alone.
      if (watcher.held) continue;
      for (const [id, link] of Object.entries(watcher.links)) if (link.connected && link.snapshot) live.add(id);
    }
    for (const [id, line] of Object.entries(await this.load<Lines>("lines", {}))) if (line.onGateway && line.live) live.add(id);
    const previous = new Set(await this.load<string[]>("eventConnections", []));
    const add = [...live].filter((id) => !previous.has(id));
    const remove = [...previous].filter((id) => !live.has(id));
    if (!add.length && !remove.length) return;
    try {
      await writeEventConnections(this.env.DB, shopId, { add, remove });
    } catch (error) {
      log.error("could not record which machines are watched live", { shopId, added: add, removed: remove, error });
      return;
    }
    await this.ctx.storage.put("eventConnections", [...live]);
    // A read from before the change may say a device is not live when it now is.
    this.reading.clear();
    await this.announce(live, new Set([...add, ...remove]));
    await this.announceBoards(new Set(remove));
  }

  /** Wake for the earliest thing that needs checking. */
  private async schedule() {
    const now = Date.now();
    const watchers = await this.load<Watchers>("watchers", {});
    const idle = await this.ctx.storage.get<IdleTimers>("idle");
    const candidates = await this.load<Candidates>("candidates", {});
    // An open slot is retried when a benched candidate becomes eligible again.
    const retry = Object.values(watchers).filter((watcher) => watcher.held === undefined).length < (await this.limit())
      ? Object.values(candidates)
          .filter((candidate) => !watchers[candidate.machineId])
          .map((candidate) => candidate.benchedUntil)
          .filter((at): at is number => typeof at === "number" && at > now)
      : [];
    // An open power-off needs waking when its window closes, or nothing settles it.
    const observations = await this.load<Observations>("observations", {});
    const closing = Object.values(observations)
      .filter((entry) => entry.result === undefined)
      .map((entry) => entry.startedAt + OBSERVE_MS);
    const unread = Object.values(await this.load<Lines>("lines", {})).map((line) => line.retryAt);
    const due = [...unread, ...Object.values(watchers).map((watcher) => watcher.leaseUntil), idle?.wakeAt ?? undefined, ...retry, ...closing]
      .filter((at): at is number => typeof at === "number")
      .reduce<number | null>((earliest, at) => (earliest === null || at < earliest ? at : earliest), null);
    const getAlarm = this.ctx.storage.getAlarm?.bind(this.ctx.storage);
    const current = getAlarm ? await getAlarm() : null;
    if (due === null) {
      if (current !== null) await this.ctx.storage.deleteAlarm?.();
      return;
    }
    // A heartbeat only pushes the lease later, so an earlier alarm is left to fire
    // and set the next one: that is one wake per lease period, not one per report.
    if (current === null || current > due) await this.ctx.storage.setAlarm(due);
  }
}
