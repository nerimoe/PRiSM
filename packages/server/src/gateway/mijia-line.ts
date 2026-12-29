/**
 * A Mijia account's push connection, as a recipe for the platform gateway and
 * as a reading of what the gateway hands back.
 *
 * Xiaomi pushes property changes over MQTT 5 on `<region>-ha.mqtt.io.mi.com:8883`.
 * The user name is the OAuth client id of Xiaomi's Home Assistant integration,
 * the password the account's access token, the client id `ha.` and 32 hex
 * digits; a broker reached from Cloudflare answers a wrong token with reason
 * 0x87, as it does from anywhere else. It grants subscriptions at level 0. What
 * it says of a device going on and off line has not been seen with a real
 * account yet, so that is read tolerantly below.
 */
import type { Delivery, Recipe } from "@prism/gateway";
import { PINGREQ, PINGRESP_TYPE, connectPacket, pubackPacket, pubcompPacket, pubrecPacket, readPacket, subscribePacket } from "./mqtt.js";

/** The OAuth client of Xiaomi's own Home Assistant integration, which the push broker expects as user name. */
export const MIJIA_PUSH_USERNAME = "2882303761520251711";

const KEEP_ALIVE_SECONDS = 60;

/** One property of one device: the on/off of a plug is `{ did, siid: 2, piid: 1 }`. */
export type MijiaProperty = { did: string; siid: number; piid: number };

export function mijiaRecipe(input: {
  owner: string;
  tag: string;
  /** `cn`, `de`, `i2`, `ru`, `sg` or `us`. */
  region: string;
  /** 32 hex digits, kept for the account so the broker sees the same client each time. */
  clientUuid: string;
  accessToken: string;
  /** Only these are subscribed to, so a plug that meters power does not push every reading. */
  properties: MijiaProperty[];
  /** Devices whose going on and off line is wanted. */
  devices?: string[];
}): Recipe {
  const topics = [
    ...input.properties.map((property) => `device/${property.did}/up/properties_changed/${property.siid}/${property.piid}`),
    ...(input.devices ?? []).map((did) => `device/${did}/state/#`),
  ];
  return {
    owner: input.owner,
    tag: input.tag,
    transport: { kind: "tcp", host: `${input.region}-ha.mqtt.io.mi.com`, port: 8883, tls: true, framing: "mqtt" },
    opening: [
      { send: connectPacket({ clientId: `ha.${input.clientUuid}`, username: MIJIA_PUSH_USERNAME, password: input.accessToken, keepAliveSeconds: KEEP_ALIVE_SECONDS }) },
      // CONNACK with reason 0: its length fits one byte, so the reason is the fourth.
      { await: { bytes: [[0, 0x20], [3, 0]] }, ...(topics.length > 0 && { send: subscribePacket(1, topics, 0) }) },
    ],
    keepAlive: { everyMs: 45_000, send: PINGREQ },
    silentMs: KEEP_ALIVE_SECONDS * 2_000,
    ignore: [{ bytes: [[0, PINGRESP_TYPE]] }],
    gatherMs: 1_000,
  };
}

/** `at` is when the gateway heard it, in ms. */
export type MijiaChange = { at: number } & MijiaSaid;
type MijiaSaid =
  | { kind: "property"; did: string; siid: number; piid: number; value: unknown }
  /** As the broker says it; `online` and `offline` are the values Xiaomi's integration reads. */
  | { kind: "state"; did: string; state: string };

export type MijiaReading = {
  changes: MijiaChange[];
  /** The connection is newly up, or frames were left out: what was pushed meanwhile is unknown, so read every property once. */
  readAll: boolean;
  /** When the first of the events was heard, in ms; null for a delivery without any. */
  since: number | null;
  /** The connection ended or could not be made; the gateway is trying again. */
  down: boolean;
  /** The broker refused the token: get a new one and open the connection again. */
  tokenRefused: boolean;
  /** Topics the broker would not grant. */
  subscriptionsRefused: number;
  /** What the broker is owed for messages above level 0, to be sent back through the gateway. */
  replies: Uint8Array[];
};

const utf8 = new TextDecoder();

export function readMijiaDelivery(delivery: Delivery): MijiaReading {
  const reading: MijiaReading = { changes: [], readAll: delivery.dropped > 0, since: delivery.events[0]?.at ?? null, down: false, tokenRefused: false, subscriptionsRefused: 0, replies: [] };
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
      const answer = event.frame instanceof Uint8Array ? readPacket(event.frame) : null;
      // Bad user name or password, and not authorized.
      if (answer?.type === "connack" && (answer.reasonCode === 0x86 || answer.reasonCode === 0x87)) reading.tokenRefused = true;
      continue;
    }
    if (!(event.frame instanceof Uint8Array)) continue;
    const packet = readPacket(event.frame);
    if (packet.type === "suback") reading.subscriptionsRefused += packet.reasonCodes.filter((code) => code >= 0x80).length;
    else if (packet.type === "pubrel") reading.replies.push(pubcompPacket(packet.packetId));
    else if (packet.type === "publish") {
      if (packet.qos === 1) reading.replies.push(pubackPacket(packet.packetId!));
      if (packet.qos === 2) reading.replies.push(pubrecPacket(packet.packetId!));
      const change = readPush(packet.topic, packet.payload);
      if (change) reading.changes.push({ at: event.at, ...change });
    }
  }
  return reading;
}

function readPush(topic: string, payload: Uint8Array): MijiaSaid | null {
  const parts = topic.split("/");
  if (parts[0] !== "device" || !parts[1]) return null;
  let message: unknown;
  try {
    message = JSON.parse(utf8.decode(payload));
  } catch {
    return null;
  }
  if (!message || typeof message !== "object") return null;
  if (parts[2] === "up" && parts[3] === "properties_changed") {
    const params = (message as { params?: unknown }).params;
    if (!params || typeof params !== "object") return null;
    const { siid, piid } = params as { siid?: unknown; piid?: unknown };
    if (!Number.isInteger(siid) || !Number.isInteger(piid) || !("value" in params)) return null;
    return { kind: "property", did: parts[1], siid: siid as number, piid: piid as number, value: (params as { value: unknown }).value };
  }
  if (parts[2] === "state") {
    const { event, device_id: device } = message as { event?: unknown; device_id?: unknown };
    if (typeof event !== "string") return null;
    return { kind: "state", did: typeof device === "string" && device ? device : parts[1], state: event };
  }
  return null;
}
