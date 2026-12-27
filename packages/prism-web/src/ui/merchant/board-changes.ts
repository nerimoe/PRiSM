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
 * All three move when the connection to the hub comes back, and on each
 * fallback read while it is down: what changed meanwhile was never said.
 *
 * One event is often several changes: a machine that connects is a new
 * connection, its old one closing, and the version it then reports. What is
 * heard within `BURST_MS` of the first is gathered, and each count moves once.
 */
export type BoardChanges = { nodes: number; tasks: number; devices: number };

type Kind = keyof BoardChanges;

export const noBoardChanges: BoardChanges = { nodes: 0, tasks: 0, devices: 0 };

/** How long the first change of a burst waits for the ones that follow it. */
export const BURST_MS = 300;

/** Which count `what` moves; `occupancy` is who is on a resource, which none of these parts show. */
function kindOf(what: string): Kind | null {
  if (what === "occupancy") return null;
  return what === "nodes" || what === "tasks" ? what : "devices";
}

/** The counts after the hub said `what` changed. */
export function countBoardChange(counts: BoardChanges, what: string): BoardChanges {
  const kind = kindOf(what);
  return kind ? { ...counts, [kind]: counts[kind] + 1 } : counts;
}

/** The counts after a stretch in which the hub could not be heard. */
export function countMissedChanges(counts: BoardChanges): BoardChanges {
  return { nodes: counts.nodes + 1, tasks: counts.tasks + 1, devices: counts.devices + 1 };
}

export type ChangeGatherer = {
  /** The hub said `what` changed. */
  heard(what: string): void;
  /** The hub could not be heard for a stretch. */
  missed(): void;
  stop(): void;
};

type GathererOptions = {
  waitMs?: number;
  setTimer?: (run: () => void, ms: number) => unknown;
  clearTimer?: (timer: unknown) => void;
};

/**
 * Gathers what is heard into one move of the counts per burst. The wait runs
 * from the first change and is not put off by the ones that follow, so a shop
 * in which something always changes is still told.
 */
export function createChangeGatherer(
  move: (apply: (counts: BoardChanges) => BoardChanges) => void,
  options: GathererOptions = {},
): ChangeGatherer {
  const waitMs = options.waitMs ?? BURST_MS;
  const setTimer = options.setTimer ?? ((run, ms) => setTimeout(run, ms));
  const clearTimer = options.clearTimer ?? ((timer) => clearTimeout(timer as ReturnType<typeof setTimeout>));
  let gathered = new Set<Kind>();
  let timer: unknown;
  let stopped = false;
  const tell = () => {
    const kinds = gathered;
    gathered = new Set();
    if (stopped) return;
    move((counts) => {
      const next = { ...counts };
      for (const kind of kinds) next[kind] += 1;
      return next;
    });
  };
  const gather = (kinds: readonly Kind[]) => {
    if (stopped || !kinds.length) return;
    const waiting = gathered.size > 0;
    for (const kind of kinds) gathered.add(kind);
    if (!waiting) timer = setTimer(tell, waitMs);
  };
  return {
    heard(what) {
      const kind = kindOf(what);
      if (kind) gather([kind]);
    },
    missed() {
      gather(["nodes", "tasks", "devices"]);
    },
    stop() {
      stopped = true;
      if (gathered.size) clearTimer(timer);
    },
  };
}

/** The counts for a board, and what tells them of a change. */
export function useGatheredChanges(): { changes: BoardChanges; heard(what: string): void; missed(): void } {
  const [changes, setChanges] = useState(noBoardChanges);
  const gatherer = useRef<ChangeGatherer | null>(null);
  useEffect(() => {
    const created = createChangeGatherer(setChanges);
    gatherer.current = created;
    return () => {
      created.stop();
      gatherer.current = null;
    };
  }, []);
  const heard = useCallback((what: string) => gatherer.current?.heard(what), []);
  const missed = useCallback(() => gatherer.current?.missed(), []);
  return { changes, heard, missed };
}

export const BoardChangesContext = createContext<BoardChanges>(noBoardChanges);

export const useBoardChanges = (): BoardChanges => useContext(BoardChangesContext);
