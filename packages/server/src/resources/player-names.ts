/**
 * What chat platforms call a shop's players.
 *
 * All names bound to an identity live in a single flat scoped map on
 * `player_identities.names_json` (e.g. `{"default":"昵称","group:<id>":"群名片"}`),
 * so a player bound on multiple platforms or chat groups is never renamed back
 * and forth: a bot speaks of them by the name for its own scope/platform.
 * The player's own name is filled from an identity only while it is still a
 * stand-in (an imported "Player 75", `isPlaceholderPlayerName`); after that it
 * is the shop's or the player's, and no chat changes it.
 */
import type { D1DatabaseLike } from "@prism/adapter-d1";
import {
  DEFAULT_IDENTITY_NAME_SCOPE,
  PLAYER_DISPLAY_NAME_RULE_KEY,
  chatName,
  groupIdentityNameScope,
  mergeIdentityNames,
  normalizePlayerDisplayNameRule,
  parseIdentityNames,
  resolveIdentityName,
  type EventEffect,
  type PlayerDisplayNameRule,
} from "@prism/core";
import type { Env } from "../bindings.js";
import { shopRepositories } from "../events/shop-repositories.js";
import { logger } from "../log.js";
import { mergeQqKnownGroups, readQqBotGroupsState } from "./qq-bot/store.js";

const log = logger("player-names");

export type ChatName = {
  provider: string;
  subject: string;
  /** Convenience shorthand for `{ default: name }`. */
  name?: string;
  /** Flat scoped names to merge into `player_identities.names_json` (e.g. `{ default, "group:<id>", "guild:<id>" }`). */
  names?: Readonly<Record<string, string>>;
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
    if (!/^[a-z][a-z0-9_-]{0,63}$/.test(provider) || !subject || subject.length > 256) continue;
    const name = chatName(record.name);
    const scoped: Record<string, string> = {};
    if (record.names && typeof record.names === "object" && !Array.isArray(record.names)) {
      for (const [scope, rawVal] of Object.entries(record.names as Record<string, unknown>)) {
        const cleanScope = scope.trim().slice(0, 160);
        const cleanVal = chatName(rawVal);
        if (cleanScope && cleanVal) scoped[cleanScope] = cleanVal;
      }
    }
    const hasScoped = Object.keys(scoped).length > 0;
    if (!name && !hasScoped) continue;
    const key = `${provider}\u0000${subject}`;
    const prev = seen.get(key);
    if (!prev) {
      seen.set(key, {
        provider,
        subject,
        ...(name ? { name } : {}),
        ...(hasScoped ? { names: scoped } : {}),
      });
    } else {
      const mergedNames = { ...(prev.names ?? {}), ...scoped };
      const hasMerged = Object.keys(mergedNames).length > 0;
      seen.set(key, {
        provider,
        subject,
        ...(name ? { name } : prev.name ? { name: prev.name } : {}),
        ...(hasMerged ? { names: mergedNames } : {}),
      });
    }
  }
  return [...seen.values()];
}

/** Events written in one batch: a first report of a large group renames hundreds. */
const RENAMES_PER_BATCH = 40;

function cleanScopedUpdates(item: ChatName): Record<string, string> {
  const out: Record<string, string> = {};
  if (item.names) {
    for (const [scope, value] of Object.entries(item.names)) {
      const cleanScope = scope.trim().slice(0, 160);
      const cleanVal = chatName(value);
      if (cleanScope && cleanVal) out[cleanScope] = cleanVal;
    }
  }
  if (item.name) {
    const cleanDefault = chatName(item.name);
    if (cleanDefault) out[DEFAULT_IDENTITY_NAME_SCOPE] = cleanDefault;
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
  const keyOf = (row: { provider: string; subject: string }) => `${row.provider}\u0000${row.subject}`;
  const updatesByKey = new Map<string, Record<string, string>>();
  for (const item of names) {
    const cleaned = cleanScopedUpdates(item);
    if (!Object.keys(cleaned).length) continue;
    const k = keyOf(item);
    updatesByKey.set(k, { ...(updatesByKey.get(k) ?? {}), ...cleaned });
  }
  if (!updatesByKey.size) return 0;

  const db = env.DB;
  const lookupPayload = [...updatesByKey.keys()].map((k) => {
    const [provider, subject] = k.split("\u0000");
    return { provider, subject };
  });
  const currentRows = (await db.prepare(
    `SELECT i.player_id AS playerId, i.provider, i.subject, i.names_json AS currentNamesJson
     FROM json_each(?) n JOIN player_identities i ON i.shop_id = ?
       AND i.provider = json_extract(n.value, '$.provider') AND i.subject = json_extract(n.value, '$.subject')`,
  ).bind(JSON.stringify(lookupPayload), shopId).all<{
    playerId: string;
    provider: string;
    subject: string;
    currentNamesJson: string | null;
  }>()).results;

  type Renamed = {
    playerId: string;
    provider: string;
    subject: string;
    namesJson: string;
    displayName?: string;
  };
  const renamed: Renamed[] = [];
  for (const row of currentRows) {
    const incoming = updatesByKey.get(keyOf(row));
    if (!incoming) continue;
    const nextNamesJson = mergeIdentityNames(row.currentNamesJson, incoming);
    if (nextNamesJson && nextNamesJson !== row.currentNamesJson) {
      const displayName = resolveIdentityName(parseIdentityNames(nextNamesJson), { preferScope: false });
      renamed.push({
        playerId: row.playerId,
        provider: row.provider,
        subject: row.subject,
        namesJson: nextNamesJson,
        ...(displayName ? { displayName } : {}),
      });
    }
  }

  // A stand-in name: empty, generic, an imported "Player 75", or the chat id it was registered under.
  const standIns = (await db.prepare(
    `SELECT p.id AS playerId, p.display_name AS current, i.provider, i.subject, i.names_json AS namesJson
     FROM players p JOIN player_identities i ON i.shop_id = p.shop_id AND i.player_id = p.id
     WHERE p.shop_id = ?
       AND (COALESCE(TRIM(p.display_name), '') IN ('', '玩家', '用户')
         OR p.display_name GLOB 'Player [0-9]*'
         OR EXISTS (SELECT 1 FROM player_identities own WHERE own.shop_id = p.shop_id AND own.player_id = p.id
           AND p.display_name IN (own.subject, own.provider || ':' || own.subject, own.provider || ' ' || own.subject)))
     ORDER BY p.id, i.created_at, i.provider, i.subject`,
  ).bind(shopId).all<{
    playerId: string;
    current: string | null;
    provider: string;
    subject: string;
    namesJson: string | null;
  }>()).results;

  const newByKey = new Map(renamed.map((row) => [keyOf(row), row]));
  const filled = new Map<string, string>();
  const settled = new Set<string>();
  for (const row of standIns) {
    const updated = newByKey.get(keyOf(row));
    const resolved = resolveIdentityName(
      parseIdentityNames(updated ? updated.namesJson : row.namesJson),
      { preferScope: false },
    );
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
          .map((row) => ({
            kind: "player_identity" as const,
            action: "rename" as const,
            provider: row.provider,
            subject: row.subject,
            namesJson: row.namesJson,
            ...(row.displayName ? { displayName: row.displayName } : {}),
          })),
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

/** Read a shop's dynamic `defaultName` reference rule (`app_settings` key `player.display_name_rule`). */
export async function readPlayerDisplayNameRule(
  db: D1DatabaseLike,
  shopId: string,
): Promise<PlayerDisplayNameRule> {
  const row = await db
    .prepare("SELECT value_json FROM app_settings WHERE shop_id = ? AND key = ?")
    .bind(shopId, PLAYER_DISPLAY_NAME_RULE_KEY)
    .first<{ value_json: string }>();
  if (!row?.value_json) return normalizePlayerDisplayNameRule(null);
  try {
    return normalizePlayerDisplayNameRule(JSON.parse(row.value_json));
  } catch {
    return normalizePlayerDisplayNameRule(null);
  }
}

export type ShopIdentityNameSourceOption = {
  provider: string;
  scope: string;
  /** Optional human-readable label (e.g. QQ group remark name or fetched group name). */
  label?: string;
};

/**
 * Auto-discover selectable `{ provider, scope }` name reference options for a shop from:
 * 1. Configured and observed QQ Official Bot groups (`knownGroups` + `device_state` `bot/qq_groups`).
 * 2. Distinct `(provider, scope)` keys already stored in `player_identities.names_json`.
 */
export async function listShopIdentityNameSources(
  db: D1DatabaseLike,
  shopId: string,
): Promise<ShopIdentityNameSourceOption[]> {
  const byKey = new Map<string, ShopIdentityNameSourceOption>();
  const add = (provider: string, scope: string, label?: string) => {
    const cleanProvider = provider.trim().toLowerCase();
    const cleanScope = scope.trim();
    if (!cleanProvider || !cleanScope || cleanProvider === "web-account" || cleanProvider === "aime") return;
    const key = `${cleanProvider}\u0000${cleanScope}`;
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, { provider: cleanProvider, scope: cleanScope, ...(label ? { label } : {}) });
    } else if (!existing.label && label) {
      existing.label = label;
    }
  };

  const [identityRows, botRows] = await Promise.all([
    db
      .prepare(
        `SELECT provider, names_json FROM player_identities
         WHERE shop_id = ? AND provider NOT IN ('web-account', 'aime')`,
      )
      .bind(shopId)
      .all<{ provider: string; names_json: string | null }>(),
    db
      .prepare(
        `SELECT device_id, config_json FROM device_capabilities
         WHERE shop_id = ? AND capability = 'bot'`,
      )
      .bind(shopId)
      .all<{ device_id: string; config_json: string | null }>(),
  ]);

  // 1. QQ Official Bot known & observed groups (with merchant remarks / fetched group names).
  for (const row of botRows.results) {
    let rawConfig: Record<string, unknown> = {};
    try {
      rawConfig = JSON.parse(row.config_json || "{}") as Record<string, unknown>;
    } catch {
      continue;
    }
    const qqRaw = rawConfig.qqOfficial;
    if (!qqRaw || typeof qqRaw !== "object" || Array.isArray(qqRaw)) continue;
    add("qqbot", DEFAULT_IDENTITY_NAME_SCOPE);
    const configured = Array.isArray((qqRaw as { knownGroups?: unknown }).knownGroups)
      ? ((qqRaw as { knownGroups: Array<{ groupOpenId?: string; name?: string; showAdminCommands?: boolean }> }).knownGroups
          .filter((g) => typeof g?.groupOpenId === "string" && g.groupOpenId.trim())
          .map((g) => ({
            groupOpenId: g.groupOpenId!.trim(),
            ...(typeof g.name === "string" && g.name.trim() ? { name: g.name.trim() } : {}),
            showAdminCommands: Boolean(g.showAdminCommands),
          })))
      : [];
    const observed = await readQqBotGroupsState(db, shopId, row.device_id).catch(() => []);
    for (const group of mergeQqKnownGroups(configured, observed)) {
      add("qqbot", groupIdentityNameScope(group.groupOpenId), group.name);
    }
  }

  // 2. All providers and scopes observed on this shop's bound platform identities.
  for (const row of identityRows.results) {
    add(row.provider, DEFAULT_IDENTITY_NAME_SCOPE);
    const parsed = parseIdentityNames(row.names_json);
    for (const scope of Object.keys(parsed)) {
      add(row.provider, scope);
    }
  }

  return [...byKey.values()].sort((a, b) => {
    if (a.provider !== b.provider) return a.provider.localeCompare(b.provider);
    if (a.scope === DEFAULT_IDENTITY_NAME_SCOPE) return 1;
    if (b.scope === DEFAULT_IDENTITY_NAME_SCOPE) return -1;
    return a.scope.localeCompare(b.scope);
  });
}
