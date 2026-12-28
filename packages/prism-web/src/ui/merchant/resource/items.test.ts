import { describe, expect, it } from "vitest";
import type { Resource } from "../../../api";
import { allItems, firstItem, resourceItems, resourcePath, type Access } from "./items";

const resource = (over: Partial<Resource>): Resource => ({
  id: "m1", publicId: "p1", shopId: "s1", shopPublicId: "shop", name: "1 号机", aliases: [], enabled: true, kind: "machine",
  hasHinata: false, hinataUrl: null, homeAssistant: null, ttlockLockId: null, table: null, relayConnection: "external", coinAfterSwipe: false, coinKey: 0,
  ...over,
} as Resource);
const owner: Access = { manage: true, owner: true };
const manager: Access = { manage: true, owner: false };
const staff: Access = { manage: false, owner: false };
const power = { url: "http://ha", entityId: "switch.a" };
const host = (...names: string[]) => ({ nodeId: "ln", defaultProgram: null, programs: names.map((name) => ({ name, path: `D:\\${name}.exe` })) });
const machine = (over: Partial<Resource> = {}) => resource({
  relayConnection: "embedded", hasKeys: true, keys: [{ id: "f3", name: "投币", key: 114 }], coin: { keyId: "f3" }, homeAssistant: power, host: host("mai", "ong"), ...over,
});
const ids = (device: Resource, access: Access) => allItems(resourceItems(device, access));

describe("what a resource's page lists", () => {
  it("lists a machine's games and leaves coins and buttons to them", () => {
    expect(ids(machine(), owner)).toEqual([
      "game:mai", "game:ong", "game:+", "power", "windows", "kiosk", "reader", "files", "downloads", "terminal", "setup", "qr", "records", "add",
    ]);
  });

  it("is itself the one game without a game list", () => {
    expect(ids(machine({ host: null }), owner)).toEqual(["play", "power", "reader", "setup", "qr", "records", "add"]);
    expect(ids(machine({ host: host() }), manager)).toEqual(["game:+", "play", "power", "windows", "reader", "files", "downloads", "terminal", "setup", "qr", "records", "add"]);
  });

  it("shows staff what they operate, and nothing that is set up", () => {
    expect(ids(machine(), manager)).not.toContain("kiosk");
    expect(ids(machine(), staff)).toEqual(["game:mai", "game:ong", "power", "reader", "qr", "records"]);
    expect(ids(resource({ ttlockLockId: 1 }), staff)).toEqual(["door", "door-hours", "door-log", "qr", "records"]);
  });

  it("lists a shop's products, a table's seats, and no code for a controller nobody scans", () => {
    const product = { id: "cola", name: "可乐", costs: [], delivery: { kind: "physical" as const, instructions: "" } };
    expect(ids(resource({ shop: { products: [product] } }), manager)).toEqual(["product:cola", "product:+", "setup", "qr", "records", "add"]);
    expect(ids(resource({ table: { capacity: 4, pricingConfigIds: [] }, homeAssistant: power }), staff)).toEqual(["table", "power", "qr", "records"]);
    expect(ids(resource({ iot: { nodeId: "iot" } as Resource["iot"] }), staff)).toEqual(["iot", "records"]);
  });
});

describe("where the page opens", () => {
  const first = (device: Resource, access = owner) => firstItem(device, resourceItems(device, access));
  it("opens at the game that runs, or what comes first", () => {
    expect(first(machine({ hostProgram: "ong" }))).toBe("game:ong");
    expect(first(machine({ hostProgram: "removed" }))).toBe("game:mai");
    expect(first(machine({ host: null }))).toBe("play");
  });
  it("offers the first thing to add where there is none yet, and the code where there is nothing at all", () => {
    expect(first(resource({ shop: { products: [] } }))).toBe("product:+");
    expect(first(resource({ shop: { products: [] } }), staff)).toBe("qr");
    expect(first(resource({}))).toBe("qr");
  });
  it("addresses an item", () => {
    expect(resourcePath("a b", "m1", "game:g-1")).toBe("/merchant/a%20b/resources/m1?at=game%3Ag-1");
  });
});
