/**
 * A shop's Mijia accounts. Like a Home Assistant connection, each is its own
 * `app_settings` row (`devices.mijia_account:<id>`), and a power or
 * air-conditioner capability names it as its `connectionId`; ids start with
 * `mi_`, which is how the two are told apart. The capability's `entityId` is
 * `<did>/<siid>/<piid>` for a switch and `<did>` for an air conditioner, whose
 * properties are in its config's `mijia`.
 *
 * Both tokens are replaced every time they are renewed, so only the shop hub
 * renews them, one at a time (`mijiaToken`). Anyone else reads the access token
 * from the row and asks the hub when it is not good.
 */
import type { D1DatabaseLike } from "@prism/adapter-d1";
import { decryptSecret, encryptSecret, sha256Hex } from "../../crypto.js";
import { configRemoval, configUpsert, type ConfigEffect } from "../../events/config-events.js";
import type { HaEntityState } from "../../hardware/aimeio-relay.js";
import { MijiaError, refreshMijiaTokens, type MijiaClimateMap, type MijiaPropertyRef, type MijiaSignIn, type MijiaTokens } from "../../hardware/mijia.js";

export const MIJIA_ACCOUNT_PREFIX = "devices.mijia_account:";
const ID_PREFIX = "mi_";

export const isMijiaConnection = (id: unknown): id is string => typeof id === "string" && id.startsWith(ID_PREFIX);

export type StoredMijiaAccount = {
  id: string;
  /** The account's nickname at sign-in. */
  name: string;
  /** Who the push broker and the sign-in take the platform for; 32 hex digits. */
  uuid: string;
  /** The address the sign-in was made with; a renewal has to name it. */
  redirect: string;
  /** Sealed; empty in a restored backup, which has to sign in again. */
  accessToken: string;
  refreshToken: string;
  expiresAt: string;
  /** Xiaomi no longer renews it: someone has to sign in again. */
  signInNeeded: boolean;
  updatedAt: string;
};

function parse(value: string): StoredMijiaAccount | null {
  try {
    const row = JSON.parse(value) as Partial<StoredMijiaAccount>;
    if (!isMijiaConnection(row.id) || typeof row.uuid !== "string" || typeof row.redirect !== "string") return null;
    const text = (field: unknown) => (typeof field === "string" ? field : "");
    return {
      id: row.id, name: text(row.name), uuid: row.uuid, redirect: row.redirect,
      accessToken: text(row.accessToken), refreshToken: text(row.refreshToken), expiresAt: text(row.expiresAt),
      signInNeeded: row.signInNeeded === true || !row.accessToken || !row.refreshToken, updatedAt: text(row.updatedAt),
    };
  } catch {
    return null;
  }
}

export async function listMijiaAccounts(db: D1DatabaseLike, shopId: string): Promise<StoredMijiaAccount[]> {
  const rows = await db.prepare("SELECT value_json FROM app_settings WHERE shop_id = ? AND key LIKE ? ORDER BY key")
    .bind(shopId, `${MIJIA_ACCOUNT_PREFIX}%`).all<{ value_json: string }>();
  return rows.results.map((row) => parse(row.value_json)).filter((row): row is StoredMijiaAccount => !!row);
}

const readRow = (db: D1DatabaseLike, shopId: string, id: string) =>
  db.prepare("SELECT value_json FROM app_settings WHERE shop_id = ? AND key = ?")
    .bind(shopId, MIJIA_ACCOUNT_PREFIX + id).first<{ value_json: string }>();

export async function getMijiaAccount(db: D1DatabaseLike, shopId: string, id: string): Promise<StoredMijiaAccount | null> {
  const row = await readRow(db, shopId, id);
  return row ? parse(row.value_json) : null;
}

/** Every shop with an account, for the hourly check. */
export async function shopsWithMijia(db: D1DatabaseLike): Promise<string[]> {
  const rows = await db.prepare("SELECT DISTINCT shop_id FROM app_settings WHERE key LIKE ?")
    .bind(`${MIJIA_ACCOUNT_PREFIX}%`).all<{ shop_id: string }>();
  return rows.results.map((row) => row.shop_id);
}

/** The row of an account someone just signed in to. The same Xiaomi account gets the same id, so signing in again keeps its devices. */
export async function newMijiaAccount(
  input: { openId: string; name: string; signIn: MijiaSignIn; tokens: MijiaTokens },
  key: string,
  now = new Date(),
): Promise<StoredMijiaAccount> {
  return {
    id: ID_PREFIX + (await sha256Hex(input.openId)).slice(0, 20),
    name: input.name,
    uuid: input.signIn.uuid,
    redirect: input.signIn.redirect,
    accessToken: await encryptSecret(input.tokens.accessToken, key),
    refreshToken: await encryptSecret(input.tokens.refreshToken, key),
    expiresAt: input.tokens.expiresAt,
    signInNeeded: false,
    updatedAt: now.toISOString(),
  };
}

export const mijiaAccountEffect = (db: D1DatabaseLike, shopId: string, account: StoredMijiaAccount): Promise<ConfigEffect | null> =>
  configUpsert(db, shopId, "mijia_account", { key: MIJIA_ACCOUNT_PREFIX + account.id }, account.name, { value_json: JSON.stringify(account) });

export const mijiaAccountRemoval = (db: D1DatabaseLike, shopId: string, account: StoredMijiaAccount): Promise<ConfigEffect | null> =>
  configRemoval(db, shopId, "mijia_account", { key: MIJIA_ACCOUNT_PREFIX + account.id }, account.name);

/** An account's row in a backup: without its tokens. Two shops renewing the same ones would sign each other out. */
export const withoutMijiaTokens = (value: Record<string, unknown>) => ({ ...value, accessToken: "", refreshToken: "", signInNeeded: true });

/** Renewed once less than this is left of the three days a token lasts, which leaves a day and a half of hourly tries. */
const RENEW_BEFORE_MS = 36 * 3600_000;

export const mijiaRenewalDue = (account: StoredMijiaAccount, now = Date.now()) => !(Date.parse(account.expiresAt) - now > RENEW_BEFORE_MS);

export type OpenMijiaAccount = { account: StoredMijiaAccount; accessToken: string };

/** Null when the key cannot open it or it has to sign in again. */
export async function openMijiaAccount(account: StoredMijiaAccount | null, key: string | undefined): Promise<OpenMijiaAccount | null> {
  if (!account || !key || account.signInNeeded) return null;
  try {
    return { account, accessToken: await decryptSecret(account.accessToken, key) };
  } catch {
    return null;
  }
}

/**
 * The account with a token that is good. Renews it when `rejected` is the token
 * it has, or when it is close to its end. The shop hub calls this, one call at
 * a time; see the note at the top. Null when someone has to sign in again.
 * Throws when Xiaomi cannot be reached and the token in hand is no use.
 */
export async function mijiaToken(
  db: D1DatabaseLike,
  shopId: string,
  id: string,
  key: string,
  options: { rejected?: string; fetcher?: typeof fetch; now?: Date } = {},
): Promise<OpenMijiaAccount | null> {
  const now = options.now ?? new Date();
  const row = await readRow(db, shopId, id);
  const open = await openMijiaAccount(row ? parse(row.value_json) : null, key);
  if (!row || !open) return null;
  const rejected = options.rejected === open.accessToken;
  if (!rejected && !mijiaRenewalDue(open.account, now.getTime())) return open;
  /** Whether it was still the row that was read; a sign-in meanwhile is newer and wins. */
  const write = async (next: StoredMijiaAccount) => {
    const result = await db.prepare("UPDATE app_settings SET value_json = ?, updated_at = ? WHERE shop_id = ? AND key = ? AND value_json = ?")
      .bind(JSON.stringify(next), now.toISOString(), shopId, MIJIA_ACCOUNT_PREFIX + id, row.value_json).run();
    return Number((result as { meta?: { changes?: number } }).meta?.changes ?? 0) > 0;
  };
  let tokens: MijiaTokens;
  try {
    tokens = await refreshMijiaTokens(open.account.redirect, await decryptSecret(open.account.refreshToken, key), options.fetcher, now);
  } catch (error) {
    const spent = rejected || Date.parse(open.account.expiresAt) <= now.getTime();
    // While the token in hand still works, a refusal may be a passing one: the next check tries again.
    if (!spent) return open;
    if (!(error instanceof MijiaError)) throw error;
    await write({ ...open.account, signInNeeded: true, updatedAt: now.toISOString() });
    return null;
  }
  const next: StoredMijiaAccount = {
    ...open.account,
    accessToken: await encryptSecret(tokens.accessToken, key),
    refreshToken: await encryptSecret(tokens.refreshToken, key),
    expiresAt: tokens.expiresAt,
    updatedAt: now.toISOString(),
  };
  if (await write(next)) return { account: next, accessToken: tokens.accessToken };
  return openMijiaAccount(await getMijiaAccount(db, shopId, id), key);
}

// What a capability is bound to.

export type MijiaBinding = { capability: "power" | "climate"; entityId: string; climate?: MijiaClimateMap };

const SWITCH = /^([^/\s]{1,80})\/(\d{1,5})\/(\d{1,5})$/;
export const isMijiaSwitch = (entityId: string) => SWITCH.test(entityId);
export const isMijiaDid = (entityId: string) => /^[^/\s]{1,80}$/.test(entityId);

export function mijiaSwitch(entityId: string): MijiaPropertyRef | null {
  const match = SWITCH.exec(entityId);
  return match ? { did: match[1]!, siid: Number(match[2]), piid: Number(match[3]) } : null;
}

export const didOf = (entityId: string) => entityId.split("/")[0]!;

/** Every property that says something of what the binding shows. */
export function propertiesOf(binding: MijiaBinding): MijiaPropertyRef[] {
  if (binding.capability === "power") {
    const at = mijiaSwitch(binding.entityId);
    return at ? [at] : [];
  }
  const map = binding.climate;
  if (!map) return [];
  return [map.on, map.mode, map.target, map.fan, map.room]
    .filter((at): at is NonNullable<typeof at> => !!at)
    .map(({ siid, piid }) => ({ did: binding.entityId, siid, piid }));
}

export const propertyKey = ({ did, siid, piid }: MijiaPropertyRef) => `${did}/${siid}/${piid}`;

/**
 * What a binding's device shows, in the words the hub already takes from Home
 * Assistant: `on` and `off` for a switch, the mode and the attributes for an air
 * conditioner, `unavailable` when it is offline and `unknown` when it did not say.
 */
export function mijiaState(
  binding: MijiaBinding,
  values: Readonly<Record<string, unknown>>,
  offline: boolean,
): Pick<HaEntityState, "state" | "attributes"> {
  if (offline) return { state: "unavailable", attributes: {} };
  const read = (at: { siid: number; piid: number } | undefined, did: string) => (at ? values[propertyKey({ did, ...at })] : undefined);
  if (binding.capability === "power") {
    const at = mijiaSwitch(binding.entityId);
    const on = at ? values[propertyKey(at)] : undefined;
    return { state: on === true ? "on" : on === false ? "off" : "unknown", attributes: {} };
  }
  const map = binding.climate;
  const on = read(map?.on, binding.entityId);
  if (!map || typeof on !== "boolean") return { state: "unknown", attributes: {} };
  const named = (at: { siid: number; piid: number; values: Array<[number, string]> } | undefined) => {
    const value = read(at, binding.entityId);
    return at?.values.find(([one]) => one === value)?.[1];
  };
  const fan = named(map.fan);
  return {
    // Without a mode it can name, all that is known is that it runs.
    state: on ? named(map.mode) ?? "auto" : "off",
    attributes: {
      hvac_modes: ["off", ...(map.mode ? map.mode.values.map(([, name]) => name) : [])],
      ...(map.target ? { temperature: read(map.target, binding.entityId), min_temp: map.target.min, max_temp: map.target.max, target_temp_step: map.target.step } : {}),
      ...(map.room ? { current_temperature: read(map.room, binding.entityId) } : {}),
      ...(map.fan ? { fan_modes: map.fan.values.map(([, name]) => name), ...(fan === undefined ? {} : { fan_mode: fan }) } : {}),
    },
  };
}

/** The properties a service sets, by Home Assistant's name for it; null when the device has nothing for it. */
export function mijiaCommand(binding: MijiaBinding, service: string, data: Record<string, unknown> = {}): Array<MijiaPropertyRef & { value: unknown }> | null {
  const switched = service === "turn_on" ? true : service === "turn_off" ? false : null;
  if (binding.capability === "power") {
    const at = mijiaSwitch(binding.entityId);
    return at && switched !== null ? [{ ...at, value: switched }] : null;
  }
  const map = binding.climate;
  if (!map) return null;
  const set = ({ siid, piid }: { siid: number; piid: number }, value: unknown) => ({ did: binding.entityId, siid, piid, value });
  if (switched !== null) return [set(map.on, switched)];
  if (service === "set_hvac_mode") {
    if (data.hvac_mode === "off") return [set(map.on, false)];
    const value = map.mode?.values.find(([, name]) => name === data.hvac_mode)?.[0];
    return map.mode && value !== undefined ? [set(map.on, true), set(map.mode, value)] : null;
  }
  if (service === "set_temperature")
    return map.target && typeof data.temperature === "number" && data.temperature >= map.target.min && data.temperature <= map.target.max
      ? [set(map.target, data.temperature)] : null;
  if (service === "set_fan_mode") {
    const value = map.fan?.values.find(([, name]) => name === data.fan_mode)?.[0];
    return map.fan && value !== undefined ? [set(map.fan, value)] : null;
  }
  return null;
}
