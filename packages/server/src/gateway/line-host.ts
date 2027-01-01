/**
 * Who keeps the platform's lines, one setting for this environment:
 *
 * - `clients`: the clients inside each shop. The gateway is told to let go of
 *   everything and is then not called again, not even to ask, because an
 *   object nobody calls and that has nothing to keep is not awake and costs
 *   nothing. It is one object for beta and production together, so that holds
 *   once both are here.
 * - `gateway`: the platform gateway, awake all month.
 */
import type { D1DatabaseLike } from "@prism/adapter-d1";
import type { Env } from "../bindings.js";
import { shopHub } from "../durable-objects/shop-hub-client.js";
import { logger } from "../log.js";
import { HA_CONNECTION_PREFIX } from "../resources/capabilities/ha-connections.js";
import { MIJIA_ACCOUNT_PREFIX } from "../resources/capabilities/mijia-accounts.js";
import { platformGateway, readLineTag } from "./platform-gateway.js";

const log = logger("lines");
const KEY = "lines.host";

export type LineHost = "clients" | "gateway";
export type LineHostSetting = {
  host: LineHost;
  /** With `clients`: the gateway was seen to keep nothing of this environment's. */
  drained: boolean;
  /** How many lines the other environments had on the gateway when it was last asked; null when it never was. */
  others: number | null;
  changedAt: string | null;
};

/** Until someone chooses. Not known to be empty: the first hourly check looks, once. */
const UNSET: LineHostSetting = { host: "clients", drained: false, others: null, changedAt: null };

export async function readLineHost(db: D1DatabaseLike): Promise<LineHostSetting> {
  const row = await db.prepare("SELECT value_json FROM platform_settings WHERE key = ?").bind(KEY).first<{ value_json: string }>();
  if (!row) return UNSET;
  const value = JSON.parse(row.value_json) as Partial<LineHostSetting>;
  return {
    host: value.host === "gateway" ? "gateway" : "clients",
    drained: value.drained === true,
    others: typeof value.others === "number" ? value.others : null,
    changedAt: typeof value.changedAt === "string" ? value.changedAt : null,
  };
}

const writeLineHost = (db: D1DatabaseLike, setting: LineHostSetting) =>
  db.prepare("INSERT INTO platform_settings(key, value_json, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at")
    .bind(KEY, JSON.stringify(setting), new Date().toISOString()).run();

async function shopsWithLines(db: D1DatabaseLike): Promise<string[]> {
  const rows = await db.prepare("SELECT DISTINCT shop_id FROM app_settings WHERE key LIKE ? OR key LIKE ?")
    .bind(`${MIJIA_ACCOUNT_PREFIX}%`, `${HA_CONNECTION_PREFIX}%`).all<{ shop_id: string }>();
  return rows.results.map((row) => row.shop_id);
}

/** Runs `work` for every shop, a few at a time; answers how many failed. */
async function eachShop(shops: readonly string[], work: (shopId: string) => Promise<unknown>): Promise<number> {
  let next = 0, failed = 0;
  await Promise.all(Array.from({ length: Math.min(5, shops.length) }, async () => {
    while (next < shops.length) {
      const shopId = shops[next++]!;
      await work(shopId).catch((error) => {
        failed += 1;
        log.error("could not bring a shop's lines in order", { shopId, error });
      });
    }
  }));
  return failed;
}

/** Have the gateway let go of all of this environment's lines, and see that it did. */
async function drain(env: Env, setting: LineHostSetting): Promise<LineHostSetting> {
  const gateway = platformGateway(env);
  // Without a binding there is nothing this environment could have there.
  if (!gateway) return { ...setting, drained: true };
  try {
    for (const line of await gateway.api.list(gateway.owner)) await gateway.api.close(line.id);
    const left = await gateway.api.list();
    const mine = left.filter((line) => line.owner === gateway.owner).length;
    return { ...setting, drained: mine === 0, others: left.length - mine };
  } catch (error) {
    log.error("could not empty the gateway", { error });
    return { ...setting, drained: false };
  }
}

/** Hand every line over to the other host. Shops that could not be told are told by the hourly check. */
export async function setLineHost(env: Env, host: LineHost): Promise<{ setting: LineHostSetting; failed: number }> {
  let setting: LineHostSetting = { host, drained: false, others: null, changedAt: new Date().toISOString() };
  await writeLineHost(env.DB, setting);
  const failed = await eachShop(await shopsWithLines(env.DB), async (shopId) => shopHub(env, shopId)?.refresh(shopId));
  if (host === "clients") {
    setting = await drain(env, setting);
    await writeLineHost(env.DB, setting);
  }
  return { setting, failed };
}

/**
 * Once an hour: renew the tokens that are due and put right what was missed.
 * With the clients keeping the lines, the gateway is only called while it has
 * not been seen empty.
 */
export async function checkLines(env: Env): Promise<void> {
  const shops = await shopsWithLines(env.DB);
  const setting = await readLineHost(env.DB);
  const gateway = platformGateway(env);
  if (setting.host === "clients" || !gateway) {
    await eachShop(shops, async (shopId) => shopHub(env, shopId)?.linesCheck(shopId, null));
    if (!setting.drained) await writeLineHost(env.DB, await drain(env, setting));
    return;
  }
  const lines = await gateway.api.list(gateway.owner).catch((error) => {
    log.error("could not ask the gateway what it keeps", { error });
    return null;
  });
  const known = new Set(shops);
  const open = new Map<string, string[]>();
  for (const line of lines ?? []) {
    const at = readLineTag(line.tag);
    if (!at || !known.has(at.shopId)) {
      // A shop that was deleted or replaced: nobody else would close it.
      await gateway.api.close(line.id).catch(() => undefined);
      continue;
    }
    if (line.state === "open") open.set(at.shopId, [...(open.get(at.shopId) ?? []), at.connectionId]);
  }
  await eachShop(shops, async (shopId) => shopHub(env, shopId)?.linesCheck(shopId, lines && (open.get(shopId) ?? [])));
}
