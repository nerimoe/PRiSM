import { createContext, useContext } from "react";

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
 */
export type BoardChanges = { nodes: number; tasks: number; devices: number };

export const noBoardChanges: BoardChanges = { nodes: 0, tasks: 0, devices: 0 };

/** The counts after the hub said `what` changed; `occupancy` is who is on a resource, which none of these parts show. */
export function countBoardChange(counts: BoardChanges, what: string): BoardChanges {
  if (what === "occupancy") return counts;
  if (what === "nodes") return { ...counts, nodes: counts.nodes + 1 };
  if (what === "tasks") return { ...counts, tasks: counts.tasks + 1 };
  return { ...counts, devices: counts.devices + 1 };
}

/** The counts after a stretch in which the hub could not be heard. */
export function countMissedChanges(counts: BoardChanges): BoardChanges {
  return { nodes: counts.nodes + 1, tasks: counts.tasks + 1, devices: counts.devices + 1 };
}

export const BoardChangesContext = createContext<BoardChanges>(noBoardChanges);

export const useBoardChanges = (): BoardChanges => useContext(BoardChangesContext);
