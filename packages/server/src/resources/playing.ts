/**
 * A resource as the game now running on it makes it.
 *
 * A machine with a launcher runs one of several games, and what a coin is belongs to
 * the game: which button drops it, how many credits it may hold, whether a card brings
 * one. `playing` gives the resource with its running game's rules in place of its own,
 * so whatever reads a resource's coin reads the right one without knowing of games.
 */
import type { D1DatabaseLike } from "@prism/adapter-d1";
import type { Env } from "../bindings.js";
import { machineRelayNamespace } from "../gateway/machine-relay-gateway.js";
import type { LauncherProgram } from "../hardware/node-protocol.js";
import type { CapabilityId, CoinConfig, HinataConfig, HostConfig, KeysConfig } from "./capabilities/catalog.js";
import { capabilities } from "./capabilities/catalog.js";
import { readNodePresence } from "./node-presence.js";
import { resolveNodeChannel } from "./nodes.js";
import { coinConfigOf, hostConfigOf, type BoundCapability, type Resource } from "./resource.js";

/** Whether a reading or a rule can belong to one game rather than another on this machine. */
export const hasSeveralGames = (device: Resource) => (hostConfigOf(device)?.programs.length ?? 0) > 1;

/** The resource while `program` runs; null for one that is unknown or not listed. */
export function playing(device: Resource, program: string | null): Resource {
  const game = hostConfigOf(device)?.programs.find((one) => one.name === program) ?? null;
  const view: Resource = { ...device, playing: game?.name ?? null };
  if (!game?.coin) return view;
  const config: CoinConfig = { ...(coinConfigOf(device) ?? capabilities.coin.config.parse({})), ...game.coin };
  const bound = device.capabilities.get("coin") ?? { id: "coin" as const, secretNames: new Set<string>(), credentialHash: null };
  return { ...view, capabilities: new Map<CapabilityId, BoundCapability>([...device.capabilities, ["coin", { ...bound, config }]]) };
}

/** The game the launcher says is running, when it can be asked and the shop listed it. */
export async function runningGame(db: D1DatabaseLike, env: Env, device: Resource): Promise<string | null> {
  const host = hostConfigOf(device);
  if (!host) return null;
  const target = await resolveNodeChannel(db, device.shopId, host.nodeId);
  // What the launcher's relay last stored: it writes the game whenever it changes, so nothing has to ask it.
  const live = target?.enabled && machineRelayNamespace(env) ? await readNodePresence(db, target.channel).catch(() => null) : null;
  const program = live?.online ? live.program : null;
  return host.programs.some((one) => one.name === program) ? program : null;
}

/** The resource as it stands now. A machine with one game or none is not asked anything. */
export async function atPlay(db: D1DatabaseLike, env: Env, device: Resource): Promise<Resource> {
  const programs = hostConfigOf(device)?.programs ?? [];
  if (!programs.length || device.playing !== undefined) return device;
  if (programs.length === 1) return playing(device, programs[0]!.name);
  return playing(device, await runningGame(db, env, device) ?? await reportingGame(db, device));
}

/** With the launcher out of reach, the game whose IO is connected is the one that runs. */
async function reportingGame(db: D1DatabaseLike, device: Resource): Promise<string | null> {
  const row = await db.prepare(
    `SELECT json_extract(c.value_json, '$.game') AS game FROM device_state c
     JOIN device_state l ON l.shop_id = c.shop_id AND l.device_id = c.device_id AND l.capability = 'hinata_io' AND l.key = 'link'
     WHERE c.shop_id = ? AND c.device_id = ? AND c.capability = 'hinata_io' AND c.key = 'cabinet' AND l.value_json = '"online"'`,
  ).bind(device.shopId, device.id).first<{ game: string | null }>();
  return row?.game ?? null;
}

/**
 * A launcher config as it may be saved beside the resource's other capabilities: a
 * game's coin names a button that exists, and what needs the cabinet's books is kept
 * only where a directly connected IO reports them. The machine's own coin follows the
 * same rules.
 */
export function settledGameCoins(host: HostConfig, keys: KeysConfig | undefined, io: HinataConfig | undefined): HostConfig {
  const direct = io?.transport === "embedded";
  const settle = (coin: NonNullable<LauncherProgram["coin"]>) => {
    const keyId = keys?.buttons.some((button) => button.id === coin.keyId) ? coin.keyId : null;
    const cap = direct ? coin.cap : null;
    return { keyId, cap, afterSwipe: !!keyId && cap !== null && coin.afterSwipe };
  };
  return { ...host, programs: host.programs.map((program) => program.coin ? { ...program, coin: settle(program.coin) } : program) };
}
