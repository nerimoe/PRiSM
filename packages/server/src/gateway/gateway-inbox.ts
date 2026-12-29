/**
 * Where the platform gateway hands over what it heard (its `OWNER_…` binding
 * points here). It reads the protocol and passes what matters to the shop's hub.
 */
import type { WorkerEntrypoint } from "cloudflare:workers";
import type { Delivery, GatewayOwner } from "@prism/gateway";
import type { Env } from "../bindings.js";
import { isDeploymentMaintenance } from "../deployment-gate.js";
import { shopHub } from "../durable-objects/shop-hub-client.js";
import { logger } from "../log.js";
import { readLine } from "./lines.js";
import { readLineTag } from "./platform-gateway.js";

const log = logger("gateway");

let BaseEntrypoint: typeof WorkerEntrypoint;
try {
  // @ts-ignore
  BaseEntrypoint = (await import("cloudflare:workers")).WorkerEntrypoint;
} catch {
  BaseEntrypoint = class {
    constructor(public ctx: unknown, public env: unknown) {}
  } as unknown as typeof WorkerEntrypoint;
}

/** Take one delivery. Throwing makes the gateway keep it and offer it again. */
export async function takeDelivery(env: Env, delivery: Delivery): Promise<void> {
  // Nothing may be written now; what waits is offered again when the deployment is over.
  if (await isDeploymentMaintenance(env)) throw new Error("the platform is being deployed");
  const line = readLineTag(delivery.tag);
  if (!line) {
    log.warn("the gateway handed over something nobody here opened", { id: delivery.id });
    return;
  }
  const heard = readLine(line.connectionId, delivery);
  if (heard) await shopHub(env, line.shopId)?.lineHeard(line.shopId, line.connectionId, heard);
}

export class GatewayInbox extends BaseEntrypoint<Env> implements GatewayOwner {
  async deliver(delivery: Delivery): Promise<void> {
    await takeDelivery(this.env, delivery);
  }
}
