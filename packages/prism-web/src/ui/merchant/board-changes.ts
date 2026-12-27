import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";

/**
 * How many times the shop hub has said each kind of thing changed since the
 * board opened. A part of the page that shows something the hub cannot send
 * (a launcher's connection, its tasks) reads again when its count moves,
 * instead of asking on a timer.
 *
 * - `nodes`: a node connected, left, or connected again.
 * - `tasks`: a launcher finished a download or an unpacking, or needs a captcha.
 * - `devices`: anything else about a resource (the game running, maintenance, a setting).
 *
 * The hub says which resource a change is about when there is one, and the
 * counts are kept for each: a page about one machine does not read because
 * another machine of the shop started. A change that names no resource counts
 * for all of them.
 *
 * All three move for every resource when the connection to the hub comes
 * back, and on each fallback read while it is down: what changed meanwhile
 * was never said.
 *
 * One event is often several changes: a machine that connects is a new
 * connection, its old one closing, and the version it then reports. What is
 * heard within `BURST_MS` of the first is gathered, and each count moves once.
 */
export type BoardChanges = { nodes: number; tasks: number; devices: number };

type Kind = keyof BoardChanges;

export const noBoardChanges: BoardChanges = { nodes: 0, tasks: 0, devices: 0 };

/** What a board has heard: of no resource in particular, and of each resource the hub named. */
export type HeardChanges = { shop: BoardChanges; byDevice: Readonly<Record<string, BoardChanges>> };

export const nothingHeard: HeardChanges = { shop: noBoardChanges, byDevice: {} };

/** The counts for the parts of a page that show `deviceId`. */
export function changesFor(heard: HeardChanges, deviceId: string): BoardChanges {
  const own = heard.byDevice[deviceId] ?? noBoardChanges;
  return {
    nodes: heard.shop.nodes + own.nodes,
    tasks: heard.shop.tasks + own.tasks,
    devices: heard.shop.devices + own.devices,
  };
}

/** How long the first change of a burst waits for the ones that follow it. */
export const BURST_MS = 300;

/** Which count `what` moves; `occupancy` is who is on a resource, which none of these parts show. */
function kindOf(what: string): Kind | null {
  if (what === "occupancy") return null;
  return what === "nodes" || what === "tasks" ? what : "devices";
}

export type ChangeGatherer = {
  /** The hub said `what` changed, of `deviceId` when it named one. */
  heard(what: string, deviceId?: string): void;
  /** The hub could not be heard for a stretch. */
  missed(): void;
  stop(): void;
};

type GathererOptions = {
  waitMs?: number;
  setTimer?: (run: () => void, ms: number) => unknown;
  clearTimer?: (timer: unknown) => void;
};

/** What was heard of no resource in particular is kept under this key. */
const SHOP = "";

const moved = (counts: BoardChanges, kinds: ReadonlySet<Kind>): BoardChanges => {
  const next = { ...counts };
  for (const kind of kinds) next[kind] += 1;
  return next;
};

/**
 * Gathers what is heard into one move of the counts per burst. The wait runs
 * from the first change and is not put off by the ones that follow, so a shop
 * in which something always changes is still told.
 */
export function createChangeGatherer(
  move: (apply: (heard: HeardChanges) => HeardChanges) => void,
  options: GathererOptions = {},
): ChangeGatherer {
  const waitMs = options.waitMs ?? BURST_MS;
  const setTimer = options.setTimer ?? ((run, ms) => setTimeout(run, ms));
  const clearTimer = options.clearTimer ?? ((timer) => clearTimeout(timer as ReturnType<typeof setTimeout>));
  let gathered = new Map<string, Set<Kind>>();
  let timer: unknown;
  let stopped = false;
  const tell = () => {
    const burst = gathered;
    gathered = new Map();
    if (stopped) return;
    move((heard) => {
      const byDevice = { ...heard.byDevice };
      let shop = heard.shop;
      for (const [deviceId, kinds] of burst) {
        if (deviceId === SHOP) shop = moved(shop, kinds);
        else byDevice[deviceId] = moved(byDevice[deviceId] ?? noBoardChanges, kinds);
      }
      return { shop, byDevice };
    });
  };
  const gather = (deviceId: string, kinds: readonly Kind[]) => {
    if (stopped) return;
    const waiting = gathered.size > 0;
    const known = gathered.get(deviceId) ?? new Set<Kind>();
    for (const kind of kinds) known.add(kind);
    gathered.set(deviceId, known);
    if (!waiting) timer = setTimer(tell, waitMs);
  };
  return {
    heard(what, deviceId) {
      const kind = kindOf(what);
      if (kind) gather(deviceId || SHOP, [kind]);
    },
    missed() {
      gather(SHOP, ["nodes", "tasks", "devices"]);
    },
    stop() {
      stopped = true;
      if (gathered.size) clearTimer(timer);
    },
  };
}

/** What a board has heard, and what tells it of a change. */
export function useGatheredChanges(): { changes: HeardChanges; heard(what: string, deviceId?: string): void; missed(): void } {
  const [changes, setChanges] = useState(nothingHeard);
  const gatherer = useRef<ChangeGatherer | null>(null);
  useEffect(() => {
    const created = createChangeGatherer(setChanges);
    gatherer.current = created;
    return () => {
      created.stop();
      gatherer.current = null;
    };
  }, []);
  const heard = useCallback((what: string, deviceId?: string) => gatherer.current?.heard(what, deviceId), []);
  const missed = useCallback(() => gatherer.current?.missed(), []);
  return { changes, heard, missed };
}

/** The counts for the resource the page is about. */
export const BoardChangesContext = createContext<BoardChanges>(noBoardChanges);

export const useBoardChanges = (): BoardChanges => useContext(BoardChangesContext);
