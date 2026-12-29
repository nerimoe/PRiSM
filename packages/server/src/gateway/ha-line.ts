/**
 * A shop's Home Assistant, watched through the platform gateway: the recipe
 * for the connection, and a reading of what the gateway hands back.
 *
 * The subscription is a state trigger on the entities a shop uses, with `to`
 * set to null: Home Assistant then tells of a change of state and not of a
 * change of attributes, so an air conditioner's drifting room temperature says
 * nothing. A trigger tells no current state, so the states are read once
 * whenever the connection comes up. This has been run against a stand-in for
 * Home Assistant only, not against a real one yet.
 */
import type { Delivery, Recipe } from "@prism/gateway";
import { haWebSocketUrl } from "../hardware/home-assistant-ws.js";

export function haRecipe(input: {
  owner: string;
  tag: string;
  /** The address the platform reaches Home Assistant at, as for its REST API. */
  url: string;
  /** A token that may read; the gateway keeps it to connect again. */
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
        // The gateway numbers what it sends; Home Assistant wants each id larger than the last.
        send: `{"id":$seq,"type":"subscribe_trigger","trigger":${JSON.stringify({ platform: "state", entity_id: input.entityIds, to: null })}}`,
      },
    ],
    keepAlive: { everyMs: 30_000, send: '{"id":$seq,"type":"ping"}' },
    silentMs: 75_000,
    ignore: [{ includes: '"type":"pong"' }],
    gatherMs: 1_000,
  };
}

export type HaReading = {
  /** The newest state told of each entity, in the order first told. */
  states: Array<{ entityId: string; state: string }>;
  /** The connection is newly up, or frames were left out: read the states once. */
  readAll: boolean;
  down: boolean;
  /** Home Assistant refused the token. */
  tokenRefused: boolean;
  /** Home Assistant refused the subscription, and why if it said. */
  subscriptionRefused: string | null;
};

export function readHaDelivery(delivery: Delivery): HaReading {
  const states = new Map<string, string>();
  const reading: HaReading = { states: [], readAll: delivery.dropped > 0, down: false, tokenRefused: false, subscriptionRefused: null };
  for (const event of delivery.events) {
    if (event.type === "open") {
      reading.readAll = true;
      reading.down = false;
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
      reading.subscriptionRefused = String(message.error?.message ?? message.error?.code ?? "refused");
    } else if (message?.type === "event") {
      const to = message.event?.variables?.trigger?.to_state;
      if (typeof to?.entity_id === "string" && typeof to.state === "string") states.set(to.entity_id, to.state);
    }
  }
  reading.states = [...states].map(([entityId, state]) => ({ entityId, state }));
  return reading;
}
