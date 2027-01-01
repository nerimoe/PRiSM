/**
 * Calling the shop hub. Kept apart from the Durable Object class so modules the
 * class itself imports can use it without an import cycle.
 */
import type { Env } from "../bindings.js";
import type { LineReading } from "../gateway/lines.js";
import type { HaReport } from "../hardware/aimeio-relay.js";
import type { IdleSignal } from "../resources/capabilities/idle-power.js";
import type { MaintenanceNotice } from "../deployment-gate.js";
import { logger } from "../log.js";

const log = logger("shop-hub");

type ShopHubNamespace = {
  getByName(name: string): {
    relayOnline(
      shopId: string,
      machineId: string,
      channel: string,
      options?: { session?: string; restart?: boolean; kind?: "iot" | "hinata_io" | "launcher"; label?: string; lines?: boolean; deviceId?: string },
    ): Promise<void>;
    relayOffline(shopId: string, machineId: string, options?: { session?: string }): Promise<void>;
    relayBeat(
      shopId: string,
      machineId: string,
      channel: string,
      options: { session?: string; restart?: boolean; kind?: "iot" | "hinata_io" | "launcher"; label?: string; lines?: boolean; deviceId?: string },
      reports: readonly HaReport[],
    ): Promise<void>;
    poweredOff(shopId: string, machineId: string): Promise<void>;
    deviceRead(shopId: string, deviceId: string, view: Record<string, unknown>): Promise<void>;
    refresh(shopId: string): Promise<void>;
    watching(): Promise<Array<{ machineId: string; leaseUntil: number }>>;
    haReport(shopId: string, machineId: string, report: HaReport): Promise<void>;
    lineHeard(shopId: string, connectionId: string, heard: LineReading, from?: { machineId: string; term: number }): Promise<void>;
    linesCheck(shopId: string, open: readonly string[] | null): Promise<void>;
    mijiaRenew(shopId: string, accountId: string, rejected?: string): Promise<string | null>;
    idleEvents(shopId: string, signals: readonly IdleSignal[]): Promise<void>;
    notifyUser(userId: string, frame: Record<string, unknown>): Promise<void>;
    botsChanged(): Promise<void>;
    pagesChanged(scope: PageScope, reason: string): Promise<void>;
    boardsChanged(what: string, deviceId?: string): Promise<void>;
    cardRead(userId: string, deviceId: string): Promise<void>;
    connectedBots(): Promise<string[]>;
    shopEvent(event: Record<string, unknown>): Promise<void>;
    idleSchedule(): Promise<Record<string, number>>;
    maintenance(notice: MaintenanceNotice): Promise<void>;
  };
};

/**
 * What the platform's listeners ask of a shop's hub. Outside the hub they go
 * through its Durable Object; for events written inside the hub (its idle
 * rule, its watchers' reports), the hub hands itself, so nothing calls the hub
 * back through its own object.
 */
export type HubCalls = Pick<ShopHubNamespace["getByName"] extends (name: string) => infer Stub ? Stub : never,
  "shopEvent" | "idleEvents" | "poweredOff" | "pagesChanged" | "mijiaRenew">;

export function shopHub(env: Env, shopId: string) {
  return (env.SHOP_HUB as unknown as ShopHubNamespace | undefined)?.getByName(shopId) ?? null;
}

/** null means the hub could not be asked, rather than that every bot is offline. */
export async function connectedBots(env: Env, shopId: string): Promise<string[] | null> {
  try {
    return (await shopHub(env, shopId)?.connectedBots()) ?? null;
  } catch (error) {
    log.error("could not ask the shop hub which bots are connected", { shopId, error });
    return null;
  }
}

/** When the idle rules will switch each device off. Empty when the hub cannot be asked. */
export async function idleSchedule(env: Env, shopId: string): Promise<Record<string, number>> {
  try {
    return (await shopHub(env, shopId)?.idleSchedule()) ?? {};
  } catch (error) {
    log.error("could not read the idle power-off schedule", { shopId, error });
    return {};
  }
}

/** Ask the hub to rebuild what is watched. Failures only cost freshness, so they are logged. */
export async function refreshShopHub(env: Env, shopId: string): Promise<void> {
  try {
    await shopHub(env, shopId)?.refresh(shopId);
  } catch (error) {
    log.error("could not tell the shop hub to refresh", { shopId, error });
  }
}

/**
 * A new access token for a Mijia account whose token was rejected; null when
 * someone has to sign in again. The hub alone renews, because each renewal
 * replaces both tokens.
 */
export async function renewMijiaToken(env: Env, shopId: string, accountId: string, rejected: string, hub?: HubCalls): Promise<string | null> {
  return (await (hub ?? shopHub(env, shopId))?.mijiaRenew(shopId, accountId, rejected)) ?? null;
}

/**
 * What the backend just read of a device that is not live, for the hub to pass
 * to the device's pages and the boards. A live device's changes come from its
 * watcher, so the hub ignores this for one. Never throws.
 */
export async function deviceRead(env: Env, shopId: string, deviceId: string, view: Record<string, unknown>): Promise<void> {
  try {
    await shopHub(env, shopId)?.deviceRead(shopId, deviceId, view);
  } catch (error) {
    log.error(`could not pass device ${deviceId}'s state to the shop hub`, { shopId, deviceId, error });
  }
}

/**
 * A machine lost power: the hub starts watching what its IO does about it.
 * Never throws.
 */
export async function machinePoweredOff(env: Env, shopId: string, machineId: string, hub?: HubCalls): Promise<void> {
  try {
    await (hub ?? shopHub(env, shopId))?.poweredOff(shopId, machineId);
  } catch (error) {
    log.error(`could not start watching machine ${machineId} power off`, { shopId, machineId, error });
  }
}

/**
 * Tell a user's open device pages that something they show changed (for
 * example a bot just confirmed their binding), so they read it now instead of
 * waiting for a poll. Never throws; run after the response when an execution
 * context is at hand.
 */
export function notifyUserPages(
  env: Env,
  shopId: string,
  userId: string,
  frame: Record<string, unknown>,
  ctx?: { waitUntil(promise: Promise<unknown>): void } | null,
): void {
  const task = (async () => {
    try {
      await shopHub(env, shopId)?.notifyUser(userId, frame);
    } catch (error) {
      log.error(`could not send a ${String(frame.type ?? "")} frame to a player's pages`, { shopId, userId, frameType: frame.type ?? null, error });
    }
  })();
  if (ctx) ctx.waitUntil(task);
}

/** Whose scanned pages are affected by a change. */
export type PageScope = { device: string } | { player: string } | { shop: true };

/**
 * Something a scanned page shows changed: the hub tells the pages that show it,
 * and they read themselves again. `reason` is only for logs. Never throws; a page
 * that misses this reads on its next focus or within a minute.
 */
export async function pagesChanged(env: Env, shopId: string, scope: PageScope, reason: string, hub?: HubCalls): Promise<void> {
  try {
    await (hub ?? shopHub(env, shopId))?.pagesChanged(scope, reason);
  } catch (error) {
    log.error(`could not tell pages (${reason}) that something changed`, { shopId, scope, reason, error });
  }
}

/**
 * Something the merchants' device boards list changed (a node connected or fell
 * silent, its version, the game it runs): open boards read their list again.
 * `deviceId` is the resource it is about, when there is one: the parts of a
 * page that show one resource read only for theirs. Never throws.
 */
export async function boardsChanged(env: Env, shopId: string, what: string, deviceId?: string): Promise<void> {
  try {
    await shopHub(env, shopId)?.boardsChanged(what, deviceId);
  } catch (error) {
    log.error(`could not tell the boards (${what}) that something changed`, { shopId, what, error });
  }
}

/** A player waiting to add a card at this device: the reader has one. Never throws. */
export async function cardRead(env: Env, shopId: string, userId: string, deviceId: string): Promise<void> {
  try {
    await shopHub(env, shopId)?.cardRead(userId, deviceId);
  } catch (error) {
    log.error(`could not pass a card read on device ${deviceId} to the shop hub`, { shopId, userId, deviceId, error });
  }
}

/** The same, after the response. */
export function pagesChangedAfter(c: { env: Env; executionCtx: { waitUntil(promise: Promise<unknown>): void } }, shopId: string, scope: PageScope, reason: string): void {
  try {
    c.executionCtx.waitUntil(pagesChanged(c.env, shopId, scope, reason));
  } catch {
    // Local server and tests: nothing would keep the call alive.
  }
}

/**
 * Tell the shop's connected bots to reread their configuration. Never throws;
 * run after the response when an execution context is at hand.
 */
export function notifyBotsChanged(env: Env, shopId: string, ctx?: { waitUntil(promise: Promise<unknown>): void } | null): void {
  const task = (async () => {
    try {
      await shopHub(env, shopId)?.botsChanged();
    } catch (error) {
      log.error("could not tell the bots their settings changed", { shopId, error });
    }
  })();
  if (ctx) ctx.waitUntil(task);
}

/** `notifyBotsChanged` from a Hono handler, after the response. */
export function notifyBotsChangedAfter(c: { env: Env; executionCtx: { waitUntil(promise: Promise<unknown>): void } }, shopId: string): void {
  let ctx: { waitUntil(promise: Promise<unknown>): void } | null = null;
  try {
    ctx = c.executionCtx;
  } catch {
    // Local server and tests: nothing would keep the call alive.
    return;
  }
  notifyBotsChanged(c.env, shopId, ctx);
}

/** Hand a shop event to the hub for its bots to announce. Never throws: an event is best effort. */
export async function sendShopEvent(env: Env, shopId: string, event: Record<string, unknown>, hub?: HubCalls): Promise<void> {
  try {
    await (hub ?? shopHub(env, shopId))?.shopEvent(event);
  } catch (error) {
    log.error(`could not send a ${String(event.type ?? "shop")} event to the shop hub`, { shopId, eventType: event.type ?? null, error });
  }
}
