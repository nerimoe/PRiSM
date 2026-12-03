/**
 * What chat platforms call a shop's players.
 *
 * Each platform's name stays on its own identity (`player_identities.display_name`),
 * so a player bound on two platforms is never renamed back and forth: a bot
 * speaks of them by the name on its own platform. The player's own name is
 * filled from an identity only while it is still a stand-in (an imported
 * "Player 75", `isPlaceholderPlayerName`); after that it is the shop's or the
 * player's, and no chat changes it.
 */
import {
  DEFAULT_IDENTITY_NAME_KEY,
  chatName,
  mergeIdentityDisplayNames,
  resolveIdentityDisplayName,
  type EventEffect,
  type IdentityDisplayNameEntry,
} from "@prism/core";
import type { Env } from "../bindings.js";
import { shopRepositories } from "../events/shop-repositories.js";
import { logger } from "../log.js";

const log = logger("player-names");

export type ChatName = {
  provider: string;
  subject: string;
  /** Default single name (maps to `{ key: "default", value: name }`). */
  name?: string;
  /** Optional multi-key entries (e.g. `default` + per-group `group:<groupOpenId>`). */
  entries?: readonly IdentityDisplayNameEntry[];
};

/** At most this many names are taken from one report; a bot sends a large group in several. */
export const CHAT_NAMES_PER_REPORT = 500;

/** The names in a bot's report that can be kept: well formed, one per identity. */
export function chatNames(value: unknown): ChatName[] {
  if (!Array.isArray(value)) return [];
  const seen = new Map<string, ChatName>();
  for (const raw of value.slice(0, CHAT_NAMES_PER_REPORT)) {
    if (!raw || typeof raw !== "object") continue;
    const record = raw as Record<string, unknown>;
    const provider = typeof record.provider === "string" ? record.provider.trim().toLowerCase() : "";
    const subject = typeof record.subject === "string" ? record.subject.trim() : "";
    const name = chatName(record.name);
    if (!/^[a-z][a-z0-9_-]{0,63}$/.test(provider) || !subject || subject.length > 256 || !name) continue;
    seen.set(`${provider}\u0000${subject}`, { provider, subject, name });
  }
  return [...seen.values()];
}

/** Events written in one batch: a first report of a large group renames hundreds. */
const RENAMES_PER_BATCH = 40;

function entriesOfChatName(item: ChatName): IdentityDisplayNameEntry[] {
  const out: IdentityDisplayNameEntry[] = [];
  if (item.name) {
    const cleaned = chatName(item.name);
    if (cleaned) out.push({ key: DEFAULT_IDENTITY_NAME_KEY, value: cleaned });
  }
  if (item.entries?.length) {
    for (const entry of item.entries) {
      const k = entry.key?.trim();
      const v = chatName(entry.value);
      if (k && v) out.push({ key: k, value: v });
    }
  }
  return out;
}

/**
 * Keep what the chat calls these people, on the shop's identities that are
 * theirs (anyone the shop does not know is left out), and give a player with
 * a stand-in name the default name of their earliest bound identity that has one.
 * Each player whose names actually change is one `player.renamed` event.
 * Returns how many identities' names changed.
 */
export async function recordChatNames(env: Env, shopId: string, names: readonly ChatName[]): Promise<number> {
  const normalized = names
    .map((item) => ({
      provider: item.provider,
      subject: item.subject,
      entries: entriesOfChatName(item),
    }))
    .filter((item) => item.entries.length > 0);
  if (!normalized.length) return 0;
  const db = env.DB;
  const keyOf = (row: { provider: string; subject: string }) => `${row.provider}\u0000${row.subject}`;
  const updatesByKey = new Map<string, IdentityDisplayNameEntry[]>();
  for (const item of normalized) {
    const k = keyOf(item);
    updatesByKey.set(k, [...(updatesByKey.get(k) ?? []), ...item.entries]);
  }
  const lookupPayload = [...updatesByKey.keys()].map((k) => {
    const [provider, subject] = k.split("\u0000");
    return { provider, subject };
  });
  const currentRows = (await db.prepare(
    `SELECT i.player_id AS playerId, i.provider, i.subject, i.display_name AS currentDisplayName
     FROM json_each(?) n JOIN player_identities i ON i.shop_id = ?
       AND i.provider = json_extract(n.value, '$.provider') AND i.subject = json_extract(n.value, '$.subject')`,
  ).bind(JSON.stringify(lookupPayload), shopId).all<{
    playerId: string;
    provider: string;
    subject: string;
    currentDisplayName: string | null;
  }>()).results;

  type Renamed = { playerId: string; provider: string; subject: string; name: string };
  const renamed: Renamed[] = [];
  for (const row of currentRows) {
    const incoming = updatesByKey.get(keyOf(row));
    if (!incoming?.length) continue;
    const merged = mergeIdentityDisplayNames(row.currentDisplayName, incoming);
    if (merged && merged !== row.currentDisplayName) {
      renamed.push({ playerId: row.playerId, provider: row.provider, subject: row.subject, name: merged });
    }
  }

  // A stand-in name: empty, generic, an imported "Player 75", or the chat id it was registered under.
  const standIns = (await db.prepare(
    `SELECT p.id AS playerId, p.display_name AS current, i.provider, i.subject, i.display_name AS name
     FROM players p JOIN player_identities i ON i.shop_id = p.shop_id AND i.player_id = p.id
     WHERE p.shop_id = ?
       AND (COALESCE(TRIM(p.display_name), '') IN ('', '玩家', '用户')
         OR p.display_name GLOB 'Player [0-9]*'
         OR EXISTS (SELECT 1 FROM player_identities own WHERE own.shop_id = p.shop_id AND own.player_id = p.id
           AND p.display_name IN (own.subject, own.provider || ':' || own.subject, own.provider || ' ' || own.subject)))
     ORDER BY p.id, i.created_at, i.provider, i.subject`,
  ).bind(shopId).all<{ playerId: string; current: string | null; provider: string; subject: string; name: string | null }>()).results;

  const newNames = new Map(renamed.map((row) => [keyOf(row), row.name]));
  const filled = new Map<string, string>();
  const settled = new Set<string>();
  for (const row of standIns) {
    const rawStored = newNames.get(keyOf(row)) ?? row.name;
    const resolved = resolveIdentityDisplayName(rawStored, [DEFAULT_IDENTITY_NAME_KEY]);
    if (!resolved || settled.has(row.playerId)) continue;
    // The earliest identity that has a name decides, whether or not it changes anything.
    settled.add(row.playerId);
    if (resolved !== row.current) filled.set(row.playerId, resolved);
  }

  const players = [...new Set([...renamed.map((row) => row.playerId), ...filled.keys()])];
  const store = shopRepositories({ db, env, shopId }).events;
  const at = new Date();
  for (let start = 0; start < players.length; start += RENAMES_PER_BATCH) {
    await store.commitAll!(players.slice(start, start + RENAMES_PER_BATCH).map((playerId) => {
      const displayName = filled.get(playerId);
      const effects: EventEffect[] = [
        ...renamed.filter((row) => row.playerId === playerId)
          .map((row) => ({ kind: "player_identity" as const, action: "rename" as const, provider: row.provider, subject: row.subject, displayName: row.name })),
        ...(displayName === undefined ? [] : [{ kind: "player_update" as const, displayName }]),
      ];
      return {
        event: { id: crypto.randomUUID(), name: "player.renamed", playerId, occurredAt: at, payload: { source: "chat", ...(displayName === undefined ? {} : { displayName }) } },
        effects,
      };
    }));
  }
  if (renamed.length) log.info(`kept ${renamed.length} chat name(s) of ${names.length} reported`, { shopId, reported: names.length, changed: renamed.length });
  return renamed.length;
}
