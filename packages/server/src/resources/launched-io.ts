/**
 * What the HINATA IO of a game started by the Launcher connects with.
 *
 * The Launcher hands each game it starts a token of the machine's own IO, so nothing has
 * to be written into any game's INI. The token is worked out rather than stored: it names
 * the machine and is signed with the platform's key over the IO's channel and the Launcher's
 * own credential. Installing the Launcher again, or removing either of the two, ends it.
 */
import type { D1DatabaseLike } from "@prism/adapter-d1";
import { fromBase64Url, toBase64Url } from "../crypto.js";

const PREFIX = "prism_iol_";
const encoder = new TextEncoder();

type LaunchedIo = { nodeId: string; name: string; channel: string; launcherHash: string };

/** The machine's directly connected IO, while the machine is on and has an installed Launcher. */
async function launchedIo(db: D1DatabaseLike, shopId: string, machineId: string): Promise<LaunchedIo | null> {
  return db.prepare(
    `SELECT io.id AS nodeId, io.name, io.channel, ln.credential_hash AS launcherHash
     FROM machines m
     JOIN device_capabilities h ON h.shop_id = m.shop_id AND h.device_id = m.id AND h.capability = 'host'
     JOIN shop_nodes ln ON ln.shop_id = m.shop_id AND ln.id = json_extract(h.config_json, '$.nodeId')
       AND ln.kind = 'launcher' AND ln.enabled = 1 AND ln.credential_hash IS NOT NULL
     JOIN device_capabilities c ON c.shop_id = m.shop_id AND c.device_id = m.id AND c.capability = 'hinata_io'
       AND json_extract(c.config_json, '$.transport') = 'embedded'
     JOIN shop_nodes io ON io.shop_id = m.shop_id AND io.id = COALESCE(json_extract(c.config_json, '$.nodeId'), 'io_' || m.id)
       AND io.kind = 'hinata_io' AND io.enabled = 1
     WHERE m.shop_id = ? AND m.id = ? AND m.enabled = 1`,
  ).bind(shopId, machineId).first<LaunchedIo>();
}

async function signature(secret: string, shopId: string, machineId: string, io: LaunchedIo): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signed = JSON.stringify(["launched-io", shopId, machineId, io.nodeId, io.channel, io.launcherHash]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(signed)));
}

/** The token for the games of this machine; null where they have no IO that connects here. */
export async function launchedIoToken(
  db: D1DatabaseLike, secret: string | undefined, shopId: string, machineId: string,
): Promise<string | null> {
  const io = secret ? await launchedIo(db, shopId, machineId) : null;
  if (!io) return null;
  const named = toBase64Url(encoder.encode(JSON.stringify([shopId, machineId])));
  return `${PREFIX}${named}.${toBase64Url(await signature(secret!, shopId, machineId, io))}`;
}

export const isLaunchedIoToken = (token: string) => token.startsWith(PREFIX);

/** Whose IO a token is, or null for one that was never given out or has ended. */
export async function verifyLaunchedIoToken(
  db: D1DatabaseLike, secret: string | undefined, token: string,
): Promise<{ shopId: string; machineId: string; nodeId: string; name: string; channel: string } | null> {
  if (!secret || !isLaunchedIoToken(token)) return null;
  const [named, given] = token.slice(PREFIX.length).split(".");
  if (!named || !given) return null;
  let machine: unknown;
  let presented: Uint8Array;
  try {
    machine = JSON.parse(new TextDecoder().decode(fromBase64Url(named)));
    presented = fromBase64Url(given);
  } catch {
    return null;
  }
  if (!Array.isArray(machine) || typeof machine[0] !== "string" || typeof machine[1] !== "string") return null;
  const [shopId, machineId] = machine as [string, string];
  const io = await launchedIo(db, shopId, machineId);
  if (!io) return null;
  const expected = await signature(secret, shopId, machineId, io);
  if (presented.length !== expected.length) return null;
  let difference = 0;
  for (let index = 0; index < expected.length; index++) difference |= expected[index]! ^ presented[index]!;
  return difference === 0 ? { shopId, machineId, nodeId: io.nodeId, name: io.name, channel: io.channel } : null;
}
