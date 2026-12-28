import type { HostProgram, Resource } from "../../../api";
import { hasResourceLink, resourceCapabilities } from "../resource-capabilities";
import { segment } from "../shared";

/** The address of a resource's own page, opened at one of its items. */
export const resourcePath = (shopCode: string, resourceId: string, at?: string) =>
  `/merchant/${segment(shopCode)}/resources/${segment(resourceId)}${at ? `?at=${segment(at)}` : ""}`;

/** What the page's list holds: `game:<name>` and `product:<id>` are one each, the rest are fixed. */
export type ItemId =
  | `game:${string}` | `product:${string}`
  | "play" | "power" | "climate" | "windows" | "kiosk" | "reader" | "files" | "downloads" | "terminal" | "iot"
  | "door" | "door-hours" | "door-keys" | "door-log" | "table"
  | "setup" | "qr" | "records" | "add";

export type ItemGroup = { title: string; items: ItemId[]; /** The item that adds another one to this group. */ add?: { id: ItemId; label: string } };

/** The page of a game or product that does not exist yet. */
export const NEW_GAME = "game:+" as const;
export const NEW_PRODUCT = "product:+" as const;

export type Access = { manage: boolean; owner: boolean };

export const gamesOf = (device: Resource): HostProgram[] => device.host?.programs ?? [];
export const gameItem = (name: string): ItemId => `game:${name}`;

/**
 * What a resource's page lists, by what the resource can do. A machine whose Launcher has games
 * lists them; coins and cabinet buttons are then part of each game. Without them the machine is
 * itself the one game, and those are an item of its own.
 */
export function resourceItems(device: Resource, access: Access): ItemGroup[] {
  const caps = resourceCapabilities(device);
  const games = gamesOf(device);
  const groups: ItemGroup[] = [];
  const launcher = caps.host && access.manage;

  if (caps.shop) groups.push({
    title: "商品",
    items: (device.shop?.products ?? []).map((product): ItemId => `product:${product.id}`),
    ...(access.manage ? { add: { id: NEW_PRODUCT, label: "添加商品" } } : {}),
  });
  if (caps.table) groups.push({ title: "桌子", items: ["table"] });
  if (caps.door) groups.push({ title: "门锁", items: ["door", "door-hours", ...(access.manage ? ["door-keys" as const] : []), "door-log"] });
  if (games.length || launcher) groups.push({
    title: "游戏",
    items: games.map((game) => gameItem(game.name)),
    ...(launcher ? { add: { id: NEW_GAME, label: "添加游戏" } } : {}),
  });
  const machine: ItemId[] = [
    ...(!games.length && (caps.hinata_io || caps.keys || caps.coin) ? ["play" as const] : []),
    ...(caps.power ? ["power" as const] : []),
    ...(caps.climate ? ["climate" as const] : []),
    ...(launcher ? ["windows" as const] : []),
    ...(launcher && access.owner ? ["kiosk" as const] : []),
    ...(caps.hinata_io ? ["reader" as const] : []),
    ...(caps.iot ? ["iot" as const] : []),
    ...(launcher ? ["files" as const, "downloads" as const, "terminal" as const] : []),
  ];
  if (machine.length) groups.push({ title: caps.hinata_io || caps.host || caps.keys ? "机台" : "设备", items: machine });
  groups.push({
    title: "资源",
    items: [...(access.manage ? ["setup" as const] : []), ...(hasResourceLink(caps) ? ["qr" as const] : []), "records"],
    ...(access.manage ? { add: { id: "add" as const, label: "添加能力" } } : {}),
  });
  return groups;
}

/** Every item of the list that can be opened, those that add something included. */
export const allItems = (groups: readonly ItemGroup[]): ItemId[] =>
  groups.flatMap((group) => [...group.items, ...(group.add ? [group.add.id] : [])]);

/** Where the page opens: the game that runs, or else what comes first. */
export function firstItem(device: Resource, groups: readonly ItemGroup[]): ItemId {
  const all = allItems(groups);
  const running = device.hostProgram ? gameItem(device.hostProgram) : null;
  if (running && all.includes(running)) return running;
  const first = groups.find((group) => group.title !== "资源" && group.items.length)?.items[0];
  return first ?? groups.find((group) => group.title !== "资源" && group.add)?.add?.id
    ?? (all.includes("qr") ? "qr" : "records");
}
