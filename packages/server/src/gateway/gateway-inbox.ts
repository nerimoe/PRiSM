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
import { isMijiaConnection, shopsWithMijia } from "../resources/capabilities/mijia-accounts.js";
import { readMijiaDelivery } from "./mijia-line.js";
import { platformGateway, readLineTag } from "./platform-gateway.js";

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
  if (!line || !isMijiaConnection(line.connectionId)) {
    log.warn("the gateway handed over something nobody here opened", { id: delivery.id });
    return;
  }
  const reading = readMijiaDelivery(delivery);
  if (reading.subscriptionsRefused) log.warn("Xiaomi refused some subscriptions", { ...line, refused: reading.subscriptionsRefused });
  if (reading.replies.length) await platformGateway(env)?.api.send(delivery.id, reading.replies);
  // Answers to a subscription and the like say nothing about a device.
  if (!reading.readAll && !reading.down && !reading.changes.length) return;
  await shopHub(env, line.shopId)?.mijiaHeard(line.shopId, line.connectionId, reading);
}

export class GatewayInbox extends BaseEntrypoint<Env> implements GatewayOwner {
  async deliver(delivery: Delivery): Promise<void> {
    await takeDelivery(this.env, delivery);
  }
}

/**
 * Once an hour: renew what is due, open again what the gateway lost, and stop
 * believing a connection the gateway does not have open. Everything else is
 * told as it happens, so this only matters when something was missed.
 */
export async function checkGatewayLines(env: Env): Promise<void> {
  const shops = await shopsWithMijia(env.DB);
  const gateway = platformGateway(env);
  let lines: Awaited<ReturnType<NonNullable<typeof gateway>["api"]["list"]>> | null = null;
  if (gateway) {
    lines = await gateway.api.list(gateway.owner).catch((error) => {
      log.error("could not ask the gateway what it keeps", { error });
      return null;
    });
  }
  const open = new Map<string, string[]>();
  const known = new Set(shops);
  for (const line of lines ?? []) {
    const at = readLineTag(line.tag);
    if (!at || !known.has(at.shopId)) {
      // A shop that was deleted or replaced: nobody else would close it.
      await gateway!.api.close(line.id).catch(() => undefined);
      continue;
    }
    if (line.state === "open") open.set(at.shopId, [...(open.get(at.shopId) ?? []), at.connectionId]);
  }
  for (const shopId of shops) {
    await shopHub(env, shopId)?.mijiaCheck(shopId, lines && (open.get(shopId) ?? []))
      .catch((error: unknown) => log.error("the hourly Mijia check failed", { shopId, error }));
  }
}


