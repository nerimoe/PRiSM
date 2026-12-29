/**
 * How a recipe and what is heard on a line travel to and from a client in a
 * shop, as JSON. It knows no protocol, and is imported by the node protocol, so
 * it imports next to nothing itself.
 */
import type { Delivery, Frame, GatewayEvent, Recipe } from "@prism/gateway";
import { fromBase64Url, toBase64Url } from "../crypto.js";

/** Text as it is; bytes as `{ b64 }`, in the URL-safe alphabet without padding. */
type WireFrame = string | { b64: string };
/** A recipe for a client. Only the client may be able to reach a local address, so a WebSocket may have several, tried in order. */
export type ClientLine = { id: string; recipe: Record<string, unknown> };
export type ClientLines = { term: number; lines: ClientLine[] };

const toWire = (frame: Frame): WireFrame => (typeof frame === "string" ? frame : { b64: toBase64Url(frame) });

export function clientLine(id: string, recipe: Recipe, urls?: string[]): ClientLine {
  const { owner: _owner, tag: _tag, transport, opening, keepAlive, ...rest } = recipe;
  return {
    id,
    recipe: {
      ...rest,
      transport: transport.kind === "websocket" ? { kind: "websocket", urls: urls?.length ? urls : [transport.url] } : transport,
      opening: opening.map((step) => ({ ...(step.await ? { await: step.await } : {}), ...(step.send === undefined ? {} : { send: toWire(step.send) }) })),
      ...(keepAlive ? { keepAlive: { everyMs: keepAlive.everyMs, send: toWire(keepAlive.send) } } : {}),
    },
  };
}

const isRecord = (value: unknown): value is Record<string, any> => typeof value === "object" && value !== null && !Array.isArray(value);

function fromWire(value: unknown): Frame | undefined {
  if (typeof value === "string") return value;
  if (!isRecord(value) || typeof value.b64 !== "string") return undefined;
  try {
    return fromBase64Url(value.b64);
  } catch {
    return undefined;
  }
}

/**
 * `line.heard` from a client. Its clock is its own, and a cabinet's may be off
 * by hours: `now` in the message is what it reads as it sends, and every time
 * is moved by the difference.
 */
export function parseLineHeard(value: unknown, receivedAt = Date.now()): { term: number; delivery: Delivery } | null {
  if (!isRecord(value) || value.method !== "line.heard" || !isRecord(value.params)) return null;
  const { term, line, now, events, dropped } = value.params;
  if (typeof term !== "number" || typeof line !== "string" || typeof now !== "number" || !Array.isArray(events)) return null;
  const shift = receivedAt - now;
  const heard: GatewayEvent[] = [];
  for (const event of events) {
    if (!isRecord(event) || typeof event.at !== "number") continue;
    const at = Math.min(receivedAt, Math.round(event.at + shift));
    const frame = fromWire(event.frame);
    const reason = typeof event.reason === "string" ? event.reason.slice(0, 200) : "";
    if (event.type === "open") heard.push({ type: "open", at });
    else if (event.type === "closed") heard.push({ type: "closed", at, reason });
    else if (event.type === "refused") heard.push({ type: "refused", at, step: typeof event.step === "number" ? event.step : 0, reason, ...(frame === undefined ? {} : { frame }) });
    else if (event.type === "frame" && frame !== undefined) heard.push({ type: "frame", at, frame });
  }
  return { term, delivery: { id: line, events: heard, dropped: typeof dropped === "number" && dropped > 0 ? dropped : 0 } };
}
