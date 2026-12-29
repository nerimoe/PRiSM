/**
 * A shop's Home Assistant as a line: the recipe for the connection, and a
 * reading of what whoever keeps it hands back.
 *
 * It subscribes with `subscribe_entities` to the entities the shop uses. The
 * first event is all of their states, and each one after says what changed, so
 * nothing has to be asked over HTTP. Home Assistant also tells of attributes
 * the platform does not show; those are left out here, before the shop hub is
 * troubled with them.
 */
import type { Delivery, Recipe } from "@prism/gateway";
import { haWebSocketUrl } from "../hardware/home-assistant-ws.js";

/** The attributes the platform shows of an air conditioner. */
const KEPT = new Set(["hvac_modes", "fan_modes", "min_temp", "max_temp", "target_temp_step", "temperature", "current_temperature", "fan_mode"]);
const SUBSCRIPTION = 1;

export function haRecipe(input: {
  owner: string;
  tag: string;
  /** The address to reach Home Assistant at, as for its REST API. */
  url: string;
  /** A token that may read. */
  token: string;
  entityIds: string[];
}): Recipe {
  return {
    owner: input.owner,
    tag: input.tag,
    transport: { kind: "websocket", url: haWebSocketUrl(input.url) },
    opening: [
      { await: { includes: '"auth_required"' }, send: JSON.stringify({ type: "auth", access_token: input.token }) },
      {
        await: { includes: '"auth_ok"' },
        // Whoever keeps the line numbers what it sends; Home Assistant wants each id larger than the last.
        send: `{"id":$seq,"type":"subscribe_entities","entity_ids":${JSON.stringify(input.entityIds)}}`,
      },
    ],
    keepAlive: { everyMs: 30_000, send: '{"id":$seq,"type":"ping"}' },
    silentMs: 75_000,
    ignore: [{ includes: '"type":"pong"' }],
    gatherMs: 1_000,
  };
}

/** What was said of one entity. `whole`: this is all of it; otherwise only what differs from before. */
export type HaChange = {
  entityId: string;
  whole: boolean;
  state?: string;
  attributes: Record<string, unknown>;
  dropped: string[];
  /** Unix seconds, as Home Assistant counts. */
  changed?: number;
  updated?: number;
};

export type HaReading = {
  changes: HaChange[];
  /** The connection is newly up: the next whole states are everything there is. */
  opened: boolean;
  /** Frames were left out, and what they changed is unknown: connect again. */
  gap: boolean;
  down: boolean;
  /** Home Assistant refused the token. */
  tokenRefused: boolean;
  /** Home Assistant refused the subscription, and why if it said. */
  subscriptionRefused: string | null;
};

const kept = (attributes: unknown): Record<string, unknown> =>
  attributes && typeof attributes === "object" ? Object.fromEntries(Object.entries(attributes).filter(([name]) => KEPT.has(name))) : {};
const seconds = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : undefined);
const times = (from: { lc?: unknown; lu?: unknown }) => {
  const changed = seconds(from.lc), updated = seconds(from.lu) ?? changed;
  return { ...(changed === undefined ? {} : { changed }), ...(updated === undefined ? {} : { updated }) };
};

export function readHaDelivery(delivery: Delivery): HaReading {
  const reading: HaReading = { changes: [], opened: false, gap: delivery.dropped > 0, down: false, tokenRefused: false, subscriptionRefused: null };
  for (const event of delivery.events) {
    if (event.type === "open") {
      reading.opened = true;
      reading.down = false;
      // What was left out belonged to the connection before.
      reading.gap = false;
      reading.changes = [];
      continue;
    }
    if (event.type === "closed") {
      reading.down = true;
      continue;
    }
    if (event.type === "refused") {
      reading.down = true;
      if (typeof event.frame === "string" && event.frame.includes('"auth_invalid"')) reading.tokenRefused = true;
      continue;
    }
    if (typeof event.frame !== "string") continue;
    let message: any;
    try {
      message = JSON.parse(event.frame);
    } catch {
      continue;
    }
    if (message?.type === "result" && message.success === false) {
      if (message.id === SUBSCRIPTION) reading.subscriptionRefused = String(message.error?.message ?? message.error?.code ?? "refused");
    } else if (message?.type === "event" && message.id === SUBSCRIPTION) {
      for (const [entityId, item] of Object.entries<any>(message.event?.a ?? {})) {
        reading.changes.push({ entityId, whole: true, state: typeof item?.s === "string" ? item.s : "unknown", attributes: kept(item?.a), dropped: [], ...times(item ?? {}) });
      }
      for (const [entityId, item] of Object.entries<any>(message.event?.c ?? {})) {
        const plus = item?.["+"] ?? {};
        const attributes = kept(plus.a);
        const dropped = (Array.isArray(item?.["-"]?.a) ? item["-"].a : []).filter((name: unknown): name is string => typeof name === "string" && KEPT.has(name));
        const state = typeof plus.s === "string" ? plus.s as string : undefined;
        if (state === undefined && !Object.keys(attributes).length && !dropped.length) continue;
        reading.changes.push({ entityId, whole: false, ...(state === undefined ? {} : { state }), attributes, dropped, ...times(plus) });
      }
      for (const entityId of Array.isArray(message.event?.r) ? message.event.r : []) {
        if (typeof entityId === "string") reading.changes.push({ entityId, whole: true, state: "unavailable", attributes: {}, dropped: [], changed: event.at / 1000, updated: event.at / 1000 });
      }
    }
  }
  return reading;
}
