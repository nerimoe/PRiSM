/**
 * This Worker's side of the platform gateway: reaching it, and naming what it
 * keeps so that a delivery finds its shop. Null while the Worker has no gateway
 * bound; nothing is live through it then, and devices are asked when needed.
 */
import type { GatewayApi } from "@prism/gateway";
import type { Env } from "../bindings.js";

/** The gateway is one object for the whole account. */
const GATEWAY_NAME = "gateway";

export type BoundGateway = { api: GatewayApi; /** Which of the gateway's owners this Worker is. */ owner: string };

export function platformGateway(env: Env): BoundGateway | null {
  const namespace = env.PLATFORM_GATEWAY as unknown as { getByName(name: string): GatewayApi } | undefined;
  if (!namespace || !env.PLATFORM_GATEWAY_OWNER) return null;
  return { api: namespace.getByName(GATEWAY_NAME), owner: env.PLATFORM_GATEWAY_OWNER };
}

/** Beta and production share the gateway, and a restored copy of a shop has the same ids, so the owner is part of the name. */
export const lineId = (owner: string, shopId: string, connectionId: string) => `${owner}/${shopId}/${connectionId}`;

export const lineTag = (shopId: string, connectionId: string) => JSON.stringify([shopId, connectionId]);

export function readLineTag(tag: string | undefined): { shopId: string; connectionId: string } | null {
  try {
    const [shopId, connectionId] = JSON.parse(tag ?? "") as unknown[];
    return typeof shopId === "string" && typeof connectionId === "string" ? { shopId, connectionId } : null;
  } catch {
    return null;
  }
}
