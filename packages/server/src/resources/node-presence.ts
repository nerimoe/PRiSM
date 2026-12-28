/**
 * What each edge node's relay last knew of its connection.
 *
 * A relay (`MachineRelay`) is the only writer and writes when something changed:
 * a node connecting or falling silent, its version, the game it runs. Listings
 * read these rows, so showing a shop's nodes asks no relay and wakes none.
 */
import type { D1DatabaseLike } from "@prism/adapter-d1";

export type NodePresence = {
  online: boolean;
  e2ee: boolean;
  version: string | null;
  model: string | null;
  program: string | null;
};

/** A node no relay has written about: it has never connected. */
export const NEVER_CONNECTED: NodePresence = { online: false, e2ee: false, version: null, model: null, program: null };

type PresenceRow = { channel: string; online: number; e2ee: number; version: string | null; model: string | null; program: string | null };

const presenceOf = (row: PresenceRow): NodePresence => ({
  online: row.online === 1,
  e2ee: row.e2ee === 1,
  version: row.version,
  model: row.model,
  program: row.program,
});

export async function writeNodePresence(
  db: D1DatabaseLike,
  input: { shopId: string; channel: string; presence: NodePresence; now?: Date },
): Promise<void> {
  const { presence } = input;
  await db.prepare(
    `INSERT INTO node_presence (channel, shop_id, online, e2ee, version, model, program, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(channel) DO UPDATE SET
       shop_id = excluded.shop_id, online = excluded.online, e2ee = excluded.e2ee, version = excluded.version,
       model = excluded.model, program = excluded.program, updated_at = excluded.updated_at`,
  ).bind(
    input.channel, input.shopId, presence.online ? 1 : 0, presence.e2ee ? 1 : 0,
    presence.version, presence.model, presence.program, (input.now ?? new Date()).toISOString(),
  ).run();
}

/** Every node of the shop a relay has written about, by relay channel. */
export async function readShopNodePresence(db: D1DatabaseLike, shopId: string): Promise<Map<string, NodePresence>> {
  const rows = await db.prepare(
    "SELECT channel, online, e2ee, version, model, program FROM node_presence WHERE shop_id = ?",
  ).bind(shopId).all<PresenceRow>();
  return new Map(rows.results.map((row) => [row.channel, presenceOf(row)]));
}

/** One node by its relay channel; a node never written about has never connected. */
export async function readNodePresence(db: D1DatabaseLike, channel: string): Promise<NodePresence> {
  const row = await db.prepare(
    "SELECT channel, online, e2ee, version, model, program FROM node_presence WHERE channel = ?",
  ).bind(channel).first<PresenceRow>();
  return row ? presenceOf(row) : NEVER_CONNECTED;
}
