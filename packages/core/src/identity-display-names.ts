/**
 * Structured per-identity display names stored as a JSON KV object in
 * `player_identities.display_name`, e.g.:
 * `{"default":"月","group:<groupOpenId>":"群名片"}`
 *
 * Legacy plain-text strings (e.g. `"小明"`) and KV arrays are transparently
 * parsed so existing data and single-name platforms (such as Koishi / OneBot)
 * remain 100% compatible.
 */

export type IdentityDisplayNameEntry = {
  key: string;
  value: string;
};

export const DEFAULT_IDENTITY_NAME_KEY = "default";

/** Build the per-group KV key for a chat group's member card. */
export function groupIdentityNameKey(groupId: string): string {
  return `group:${groupId.trim()}`;
}

function cleanEntry(key: unknown, value: unknown): IdentityDisplayNameEntry | null {
  if (typeof key !== "string" || typeof value !== "string") return null;
  const k = key.trim().slice(0, 160);
  const v = value.trim().slice(0, 100);
  if (!k || !v || v.startsWith("未绑定QQ用户")) return null;
  return { key: k, value: v };
}

/** Parse `player_identities.display_name` (JSON KV object, legacy KV array, or plain text) into normalized entries. */
export function parseIdentityDisplayNames(raw: string | null | undefined): IdentityDisplayNameEntry[] {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return [];
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const byKey = new Map<string, string>();
        for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
          const entry = cleanEntry(k, v);
          if (entry) byKey.set(entry.key, entry.value);
        }
        return sortEntries(byKey);
      }
      if (Array.isArray(parsed)) {
        const byKey = new Map<string, string>();
        for (const item of parsed) {
          if (!item || typeof item !== "object") continue;
          const rec = item as Record<string, unknown>;
          const entry = cleanEntry(rec.key, rec.value);
          if (entry) byKey.set(entry.key, entry.value);
        }
        return sortEntries(byKey);
      }
    } catch {
      // Fall through to legacy plain-string handling.
    }
  }
  const single = cleanEntry(DEFAULT_IDENTITY_NAME_KEY, trimmed);
  return single ? [single] : [];
}

function sortEntries(byKey: ReadonlyMap<string, string>): IdentityDisplayNameEntry[] {
  const entries: IdentityDisplayNameEntry[] = [];
  const defaultVal = byKey.get(DEFAULT_IDENTITY_NAME_KEY);
  if (defaultVal) entries.push({ key: DEFAULT_IDENTITY_NAME_KEY, value: defaultVal });
  const restKeys = [...byKey.keys()].filter((k) => k !== DEFAULT_IDENTITY_NAME_KEY).sort();
  for (const key of restKeys) {
    entries.push({ key, value: byKey.get(key)! });
  }
  return entries;
}

function entriesToRecord(entries: readonly IdentityDisplayNameEntry[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const entry of entries) {
    out[entry.key] = entry.value;
  }
  return out;
}

/** Serialize normalized KV entries as a canonical JSON object string (or `null` when empty). */
export function serializeIdentityDisplayNames(entries: readonly IdentityDisplayNameEntry[]): string | null {
  const byKey = new Map<string, string>();
  for (const item of entries) {
    const cleaned = cleanEntry(item.key, item.value);
    if (cleaned) byKey.set(cleaned.key, cleaned.value);
  }
  const sorted = sortEntries(byKey);
  return sorted.length ? JSON.stringify(entriesToRecord(sorted)) : null;
}

/** Merge new `{ key, value }` updates into an existing `display_name` column value. */
export function mergeIdentityDisplayNames(
  existing: string | null | undefined,
  updates: readonly IdentityDisplayNameEntry[],
): string | null {
  const byKey = new Map<string, string>();
  for (const entry of parseIdentityDisplayNames(existing)) {
    byKey.set(entry.key, entry.value);
  }
  for (const item of updates) {
    const cleaned = cleanEntry(item.key, item.value);
    if (cleaned) byKey.set(cleaned.key, cleaned.value);
  }
  const sorted = sortEntries(byKey);
  return sorted.length ? JSON.stringify(entriesToRecord(sorted)) : null;
}

/**
 * Resolve the best display name from a stored value or pre-parsed entries, checking
 * `preferredKeys` in priority order, then `"default"`, then the first available entry.
 */
export function resolveIdentityDisplayName(
  source: string | readonly IdentityDisplayNameEntry[] | null | undefined,
  preferredKeys: readonly string[] = [DEFAULT_IDENTITY_NAME_KEY],
): string | undefined {
  const entries = typeof source === "string" || source == null
    ? parseIdentityDisplayNames(source)
    : source;
  if (!entries.length) return undefined;
  const byKey = new Map(entries.map((e) => [e.key, e.value]));
  for (const key of preferredKeys) {
    const hit = byKey.get(key);
    if (hit) return hit;
  }
  return byKey.get(DEFAULT_IDENTITY_NAME_KEY) ?? entries[0]?.value;
}

/** Format stored KV display names into a concise human-readable label for merchant UI lists. */
export function formatIdentityDisplayNamesSummary(raw: string | null | undefined): string | undefined {
  const entries = parseIdentityDisplayNames(raw);
  if (!entries.length) return undefined;
  const defaultName = entries.find((e) => e.key === DEFAULT_IDENTITY_NAME_KEY)?.value;
  const groupNames = [...new Set(entries.filter((e) => e.key !== DEFAULT_IDENTITY_NAME_KEY).map((e) => e.value))]
    .filter((v) => v !== defaultName);
  if (defaultName && groupNames.length === 0) return defaultName;
  if (defaultName && groupNames.length === 1) return `${defaultName} / ${groupNames[0]}`;
  if (defaultName && groupNames.length > 1) return `${defaultName} (+${groupNames.length} 个群名片)`;
  if (groupNames.length === 1) return groupNames[0];
  return `${groupNames[0]} (+${groupNames.length - 1} 个群名片)`;
}
