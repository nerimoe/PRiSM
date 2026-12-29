/**
 * Asking and switching a device on one of the shop's Mijia accounts. Its live
 * state arrives another way, through the platform gateway and the shop hub.
 */
import { MijiaError, readMijiaProperties, setMijiaProperties } from "../../hardware/mijia.js";
import type { HaEntityState } from "../../hardware/aimeio-relay.js";
import { renewMijiaToken } from "../../durable-objects/shop-hub-client.js";
import type { Resource } from "../resource.js";
import type { HaEntityConfig } from "./catalog.js";
import {
  didOf, getMijiaAccount, isMijiaConnection, mijiaCommand, mijiaState, openMijiaAccount, propertiesOf, propertyKey,
  type MijiaBinding,
} from "./mijia-accounts.js";
import type { DeviceRuntime } from "./runtime.js";

export type MijiaTarget = { accountId: string; binding: MijiaBinding };

/** The Mijia device a capability is bound to; null for one on a Home Assistant. */
export function mijiaTarget(device: Pick<Resource, "capabilities">, capability: "power" | "climate"): MijiaTarget | null {
  const config = device.capabilities.get(capability)?.config as HaEntityConfig | undefined;
  if (!isMijiaConnection(config?.connectionId) || !config?.entityId) return null;
  return { accountId: config.connectionId, binding: { capability, entityId: config.entityId, ...(config.mijia ? { climate: config.mijia } : {}) } };
}

/** Run something with the account's token, once more with a new one if Xiaomi says it is not good. */
async function withToken<T>(runtime: DeviceRuntime, accountId: string, run: (accessToken: string) => Promise<T>): Promise<T> {
  const open = await openMijiaAccount(await getMijiaAccount(runtime.db, runtime.shopId, accountId), runtime.env.URL_ENCRYPTION_KEY);
  if (!open) throw new MijiaError("米家账号需要重新登录", true);
  try {
    return await run(open.accessToken);
  } catch (error) {
    if (!(error instanceof MijiaError) || !error.unauthorized) throw error;
    const renewed = await renewMijiaToken(runtime.env, runtime.shopId, accountId, open.accessToken, runtime.hub);
    if (!renewed || renewed === open.accessToken) throw new MijiaError("米家账号需要重新登录", true);
    return run(renewed);
  }
}

export async function askMijia(runtime: DeviceRuntime, { accountId, binding }: MijiaTarget): Promise<Pick<HaEntityState, "state" | "attributes">> {
  const read = await withToken(runtime, accountId, (token) => readMijiaProperties(token, propertiesOf(binding), runtime.fetcher));
  const did = didOf(binding.entityId);
  const good = read.filter((item) => item.did === did && item.code === 0);
  return mijiaState(binding, Object.fromEntries(good.map((item) => [propertyKey(item), item.value])), false);
}

/** In the shape a Home Assistant service call answers in: `status` 0 means it may or may not have taken effect. */
export async function commandMijia(
  runtime: DeviceRuntime,
  { accountId, binding }: MijiaTarget,
  service: string,
  data?: Record<string, unknown>,
): Promise<{ ok: boolean; status: number; error?: string }> {
  const properties = mijiaCommand(binding, service, data);
  if (!properties) return { ok: false, status: 422, error: "这台米家设备不支持这个操作" };
  try {
    const refused = await withToken(runtime, accountId, (token) => setMijiaProperties(token, properties, runtime.fetcher));
    return refused ? { ok: false, status: 409, error: refused } : { ok: true, status: 200 };
  } catch (error) {
    if (error instanceof MijiaError) return { ok: false, status: 502, error: error.message };
    return { ok: false, status: 0, error: "小米未响应" };
  }
}
