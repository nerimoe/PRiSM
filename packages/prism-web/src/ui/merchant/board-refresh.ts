import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ResourceOccupancyView } from "../../api";

/**
 * Reading the board again when the hub says something changed.
 *
 * The board keeps no timer of its own: it reads when it opens, when the hub
 * says something changed, and when its connection to the hub comes back. A
 * burst of changes is one read, and a tab nobody is looking at reads nothing
 * until it is shown again.
 *
 * The page also reads for reasons of its own: after an action, on the refresh
 * button. The hub says a change once it is stored, so such a read shows what
 * every change heard before it was about, and those ask for no read of their
 * own (`answered`). The page that starts a game hears of it from the hub as
 * well as from the command's answer, and reads its list once.
 */

export type Refresher = {
  /** Something changed: read soon, or once the tab is shown again. */
  ask(): void;
  /** The tab was shown again: read now if something changed meanwhile. */
  shown(): void;
  /** A read is being made for another reason: the changes heard so far need none of their own. */
  answered(): void;
  stop(): void;
};

type RefresherOptions = {
  /** How long the first change of a burst waits for the ones that follow it. */
  soonMs?: number;
  /** The least time between two reads, however much changes. */
  everyMs?: number;
  visible?: () => boolean;
  now?: () => number;
  setTimer?: (run: () => void, ms: number) => unknown;
  clearTimer?: (timer: unknown) => void;
};

export function createRefresher(read: () => void, options: RefresherOptions = {}): Refresher {
  const soonMs = options.soonMs ?? 300;
  const everyMs = options.everyMs ?? 10_000;
  const visible = options.visible ?? (() => typeof document === "undefined" || document.visibilityState !== "hidden");
  const now = options.now ?? Date.now;
  const setTimer = options.setTimer ?? ((run, ms) => setTimeout(run, ms));
  const clearTimer = options.clearTimer ?? ((timer) => clearTimeout(timer as ReturnType<typeof setTimeout>));
  let timer: unknown;
  let waiting = false;
  let asked = false;
  let readAt = Number.NEGATIVE_INFINITY;
  let stopped = false;
  const run = () => {
    waiting = false;
    if (stopped || !asked || !visible()) return;
    asked = false;
    readAt = now();
    read();
  };
  const plan = () => {
    if (stopped || waiting || !asked || !visible()) return;
    waiting = true;
    timer = setTimer(run, Math.max(soonMs, readAt + everyMs - now()));
  };
  return {
    ask() {
      asked = true;
      plan();
    },
    shown: plan,
    answered() {
      // The timer, if one waits, finds nothing asked. The least interval is not moved: what is
      // heard after this read is about something newer and is read as soon as ever.
      asked = false;
    },
    stop() {
      stopped = true;
      if (waiting) clearTimer(timer);
    },
  };
}

/**
 * `ask` for a read that follows the hub's changes: bursts are one read, a hidden tab waits until
 * it is shown. `answered` is for the reads the page makes for other reasons.
 */
export function useRefresher(read: () => void, everyMs?: number): Pick<Refresher, "ask" | "answered"> {
  const latest = useRef(read);
  latest.current = read;
  const refresher = useRef<Refresher | null>(null);
  useEffect(() => {
    const created = createRefresher(() => latest.current(), everyMs === undefined ? {} : { everyMs });
    refresher.current = created;
    const shown = () => {
      if (document.visibilityState === "visible") created.shown();
    };
    document.addEventListener("visibilitychange", shown);
    return () => {
      document.removeEventListener("visibilitychange", shown);
      created.stop();
      refresher.current = null;
    };
  }, [everyMs]);
  const ask = useCallback(() => refresher.current?.ask(), []);
  const answered = useCallback(() => refresher.current?.answered(), []);
  return useMemo(() => ({ ask, answered }), [ask, answered]);
}

/**
 * Reads on a timer only while the hub cannot be reached and the tab is shown:
 * the hub's pushes are what keeps the board current, and this is what is left
 * when there are none.
 */
export function useFallbackReads(active: boolean, read: () => void, everyMs = 30_000): void {
  const latest = useRef(read);
  latest.current = read;
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => {
      if (document.visibilityState !== "hidden") latest.current();
    }, everyMs);
    return () => clearInterval(timer);
  }, [active, everyMs]);
}

/**
 * Who is on each resource at `now`: a stay that has run out is no longer there.
 * The backend ends it when it is next read; the board does not read to find out.
 */
export function occupancyAt(
  occupancy: Readonly<Record<string, ResourceOccupancyView>>,
  now: number,
): Record<string, ResourceOccupancyView> {
  let changed = false;
  const next: Record<string, ResourceOccupancyView> = {};
  for (const [id, resource] of Object.entries(occupancy)) {
    const occupants = resource.occupants.filter((occupant) => !occupant.expiresAt || Date.parse(occupant.expiresAt) > now);
    if (occupants.length !== resource.occupants.length) changed = true;
    next[id] = occupants.length === resource.occupants.length ? resource : { ...resource, occupants };
  }
  return changed ? next : (occupancy as Record<string, ResourceOccupancyView>);
}

/** When the next stay in `occupancy` runs out, or null when none does. */
export function nextExpiry(occupancy: Readonly<Record<string, ResourceOccupancyView>>, now: number): number | null {
  let next: number | null = null;
  for (const resource of Object.values(occupancy)) {
    for (const occupant of resource.occupants) {
      const at = occupant.expiresAt ? Date.parse(occupant.expiresAt) : Number.NaN;
      if (Number.isFinite(at) && at > now && (next === null || at < next)) next = at;
    }
  }
  return next;
}

/** `occupancy` without the stays that have run out, kept so by a local timer and no read. */
export function useCurrentOccupancy(
  occupancy: Record<string, ResourceOccupancyView>,
): Record<string, ResourceOccupancyView> {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const at = nextExpiry(occupancy, Date.now());
    if (at === null) return;
    // A day is the longest a browser timer is trusted to hold.
    const timer = setTimeout(() => setNow(Date.now()), Math.min(at - Date.now() + 250, 86_400_000));
    return () => clearTimeout(timer);
  }, [occupancy, now]);
  // `now` is in the list so the stays are judged again when the timer fires.
  return useMemo(() => occupancyAt(occupancy, Date.now()), [occupancy, now]);
}
