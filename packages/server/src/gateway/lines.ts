/**
 * Lines: the connections the platform needs kept to somebody else's service, a
 * Mijia account's push broker or a shop's Home Assistant.
 *
 * What is said on a line and what it means is known only here in the Worker
 * (`mijia-line.ts`, `ha-line.ts`). Keeping one takes a recipe and nothing else,
 * and there are two hosts that can: the platform gateway, one object that is
 * always awake, or the clients inside the shop (PRiSM Launcher and HINATA IO,
 * which follow the same recipe). Which of them does is one setting for the
 * platform (`line-host.ts`). Either way a `Delivery` comes back and is read here.
 */
import type { Delivery } from "@prism/gateway";
import { isMijiaConnection } from "../resources/capabilities/mijia-accounts.js";
import { readHaDelivery, type HaReading } from "./ha-line.js";
import { readMijiaDelivery, type MijiaReading } from "./mijia-line.js";

export type LineReading = { kind: "mijia"; reading: MijiaReading } | { kind: "ha"; reading: HaReading };

/** A delivery, read by the protocol of its connection; null when it says nothing of a device or of the connection. */
export function readLine(connectionId: string, delivery: Delivery): LineReading | null {
  if (isMijiaConnection(connectionId)) {
    const reading = readMijiaDelivery(delivery);
    return reading.readAll || reading.down || reading.changes.length || reading.subscriptionsRefused ? { kind: "mijia", reading } : null;
  }
  const reading = readHaDelivery(delivery);
  return reading.opened || reading.gap || reading.down || reading.changes.length || reading.subscriptionRefused ? { kind: "ha", reading } : null;
}
