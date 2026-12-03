/**
 * Flat scoped display names for a player identity, stored in `player_identities.names_json`
 * as a canonical JSON object keyed by scope, e.g.:
 *   `{"default":"全局昵称","group:<groupOpenId>":"群名片","guild:<guildId>":"服务器昵称"}`
 *
 * Every scope lives at the same flat level rather than hardcoding "group" or splitting
 * default and scoped names into separate columns.
 */

export const DEFAULT_IDENTITY_NAME_SCOPE = "default";

export type IdentityNames = Record<string, string>;

/** Convenience helper to build the scope key for a chat group's member card. */
export function groupIdentityNameScope(groupId: string): string {
  return `group:${groupId.trim()}`;
}

function cleanEntry(scope: unknown, value: unknown): [string, string] | null {
  if (typeof scope !== "string" || typeof value !== "string") return null;
  const k = scope.trim().slice(0, 160);
  const v = value.trim().slice(0, 100);
  if (!k || !v) return null;
  return [k, v];
}

function canonicalRecord(byScope: ReadonlyMap<string, string>): IdentityNames {
  const out: IdentityNames = {};
  const keys = [...byScope.keys()].sort((a, b) => {
    if (a === DEFAULT_IDENTITY_NAME_SCOPE) return -1;
    if (b === DEFAULT_IDENTITY_NAME_SCOPE) return 1;
    return a.localeCompare(b);
  });
  for (const key of keys) {
    out[key] = byScope.get(key)!;
  }
  return out;
}

/**
 * Parse `player_identities.names_json` into a normalized `{ [scope]: name }` record.
 * Also tolerates a legacy plain-text string by mapping it to `{ default: value }`.
 */
export function parseIdentityNames(raw: string | null | undefined): IdentityNames {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return {};
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const byScope = new Map<string, string>();
        for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
          const cleaned = cleanEntry(k, v);
          if (cleaned) byScope.set(cleaned[0], cleaned[1]);
        }
        return canonicalRecord(byScope);
      }
      return {};
    } catch {
      return {};
    }
  }
  const legacy = cleanEntry(DEFAULT_IDENTITY_NAME_SCOPE, trimmed);
  return legacy ? { [legacy[0]]: legacy[1] } : {};
}

/** Serialize normalized flat scoped names to canonical JSON (or `null` when empty). */
export function serializeIdentityNames(names: Readonly<Record<string, string>> | null | undefined): string | null {
  if (!names) return null;
  const byScope = new Map<string, string>();
  for (const [k, v] of Object.entries(names)) {
    const cleaned = cleanEntry(k, v);
    if (cleaned) byScope.set(cleaned[0], cleaned[1]);
  }
  return byScope.size ? JSON.stringify(canonicalRecord(byScope)) : null;
}

/** Merge partial `{ [scope]: name }` updates into an existing `names_json` column value. */
export function mergeIdentityNames(
  existing: string | null | undefined,
  updates: Readonly<Record<string, string>>,
): string | null {
  const byScope = new Map<string, string>(Object.entries(parseIdentityNames(existing)));
  for (const [k, v] of Object.entries(updates)) {
    const cleaned = cleanEntry(k, v);
    if (cleaned) byScope.set(cleaned[0], cleaned[1]);
  }
  return byScope.size ? JSON.stringify(canonicalRecord(byScope)) : null;
}

/**
 * Resolve the best display name from a flat scoped-names map:
 * - `preferScope = true` (default): `names[scope]` -> `names.default` -> first non-empty value
 * - `preferScope = false`: `names.default` -> `names[scope]` -> first non-empty value
 */
export function resolveIdentityName(
  names: Readonly<Record<string, string>> | null | undefined,
  options: { scope?: string; preferScope?: boolean } = {},
): string | undefined {
  if (!names) return undefined;
  const defaultName = names[DEFAULT_IDENTITY_NAME_SCOPE]?.trim() || undefined;
  const scope = options.scope?.trim() || undefined;
  const scopeHit = scope ? names[scope]?.trim() || undefined : undefined;
  const firstAny = Object.values(names).find((v) => v.trim().length > 0)?.trim();
  if (options.preferScope === false) {
    return defaultName ?? scopeHit ?? firstAny;
  }
  return scopeHit ?? defaultName ?? firstAny;
}

/** Collect an identity's default name and deduplicated additional scoped names for UI display. */
export function collectIdentityNames(
  names: Readonly<Record<string, string>> | null | undefined,
): { defaultName?: string; extraNames: string[] } {
  if (!names) return { extraNames: [] };
  const defaultName = names[DEFAULT_IDENTITY_NAME_SCOPE]?.trim() || undefined;
  const seen = new Set<string>(defaultName ? [defaultName] : []);
  const extraNames: string[] = [];
  for (const [scope, raw] of Object.entries(names)) {
    if (scope === DEFAULT_IDENTITY_NAME_SCOPE) continue;
    const cleaned = raw.trim();
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    extraNames.push(cleaned);
  }
  return { ...(defaultName ? { defaultName } : {}), extraNames };
}
