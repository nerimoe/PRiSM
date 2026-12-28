import { describe, expect, test } from "bun:test";
import type { ResourceOccupancyView } from "../src/api";
import { createRefresher, nextExpiry, occupancyAt } from "../src/ui/merchant/board-refresh";
import { applyBoardFrame, framedDevices, parseBoardFrame } from "../src/ui/merchant/board-state";

/** A clock and one-shot timers the test moves by hand. */
function clock() {
  let now = 0;
  let nextId = 1;
  const timers = new Map<number, { at: number; run: () => void }>();
  return {
    now: () => now,
    setTimer: (run: () => void, ms: number) => {
      const id = nextId++;
      timers.set(id, { at: now + ms, run });
      return id;
    },
    clearTimer: (id: unknown) => void timers.delete(id as number),
    pending: () => timers.size,
    advance(ms: number) {
      const until = now + ms;
      for (;;) {
        const due = [...timers.entries()].filter(([, timer]) => timer.at <= until).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        now = due[1].at;
        due[1].run();
      }
      now = until;
    },
  };
}

describe("reading the board again when the hub says something changed", () => {
  test("a burst of changes is one read", () => {
    const time = clock();
    let reads = 0;
    const refresher = createRefresher(() => reads++, { ...time, visible: () => true, soonMs: 300, everyMs: 15_000 });
    refresher.ask();
    refresher.ask();
    refresher.ask();
    expect(reads).toBe(0);
    time.advance(300);
    expect(reads).toBe(1);
  });

  test("however much changes, reads are no closer than the least interval", () => {
    const time = clock();
    let reads = 0;
    const refresher = createRefresher(() => reads++, { ...time, visible: () => true, soonMs: 300, everyMs: 15_000 });
    refresher.ask();
    time.advance(300);
    // A change every second for a minute.
    for (let second = 0; second < 60; second++) {
      refresher.ask();
      time.advance(1000);
    }
    // The first, then one per 15 s.
    expect(reads).toBe(5);
  });

  test("nothing changes, nothing is read", () => {
    const time = clock();
    let reads = 0;
    createRefresher(() => reads++, { ...time, visible: () => true });
    time.advance(3_600_000);
    expect(reads).toBe(0);
    expect(time.pending()).toBe(0);
  });

  test("a hidden tab reads nothing until it is shown, then once", () => {
    const time = clock();
    let reads = 0;
    let visible = false;
    const refresher = createRefresher(() => reads++, { ...time, visible: () => visible, soonMs: 300, everyMs: 15_000 });
    for (let minute = 0; minute < 60; minute++) {
      refresher.ask();
      time.advance(60_000);
    }
    expect(reads).toBe(0);
    expect(time.pending()).toBe(0);
    visible = true;
    refresher.shown();
    time.advance(300);
    expect(reads).toBe(1);
    // Shown again with nothing new: nothing to read.
    refresher.shown();
    time.advance(60_000);
    expect(reads).toBe(1);
  });

  test("a tab hidden before its read was due reads when it is shown", () => {
    const time = clock();
    let reads = 0;
    let visible = true;
    const refresher = createRefresher(() => reads++, { ...time, visible: () => visible, soonMs: 300, everyMs: 15_000 });
    refresher.ask();
    visible = false;
    time.advance(300);
    expect(reads).toBe(0);
    visible = true;
    refresher.shown();
    time.advance(300);
    expect(reads).toBe(1);
  });

  test("a read the page makes itself answers the changes heard before it", () => {
    const time = clock();
    let reads = 0;
    const refresher = createRefresher(() => reads++, { ...time, visible: () => true, soonMs: 300, everyMs: 15_000 });
    // The hub says a game started; the command that started it answers a moment later, and the page reads.
    refresher.ask();
    refresher.ask();
    time.advance(20);
    refresher.answered();
    time.advance(60_000);
    expect(reads).toBe(0);
    expect(time.pending()).toBe(0);
  });

  test("what is heard after such a read is read for as soon as ever", () => {
    const time = clock();
    let reads = 0;
    const refresher = createRefresher(() => reads++, { ...time, visible: () => true, soonMs: 300, everyMs: 15_000 });
    refresher.answered();
    time.advance(50);
    // Something newer than what the page just read: not held back by the least interval.
    refresher.ask();
    time.advance(300);
    expect(reads).toBe(1);
    // And a change while the hub's own read waits is still one read.
    refresher.ask();
    refresher.answered();
    refresher.ask();
    time.advance(15_000);
    expect(reads).toBe(2);
  });

  test("stops", () => {
    const time = clock();
    let reads = 0;
    const refresher = createRefresher(() => reads++, { ...time, visible: () => true });
    refresher.ask();
    refresher.stop();
    time.advance(60_000);
    refresher.ask();
    time.advance(60_000);
    expect(reads).toBe(0);
  });
});

describe("the hub's word that something changed", () => {
  test("is a frame that says what, and nothing about any device", () => {
    expect(parseBoardFrame(JSON.stringify({ type: "changed", what: "occupancy" }))).toEqual({ type: "changed", what: "occupancy" });
    expect(parseBoardFrame(JSON.stringify({ type: "changed" }))).toEqual({ type: "changed", what: "" });
    // Which resource it is about, when the hub names one; still no value.
    expect(parseBoardFrame(JSON.stringify({ type: "changed", what: "nodes", deviceId: "m1" }))).toEqual({ type: "changed", what: "nodes", deviceId: "m1" });
    expect(parseBoardFrame(JSON.stringify({ type: "changed", what: "nodes", deviceId: 7 }))).toEqual({ type: "changed", what: "nodes" });
    const states = { m1: { watching: true, power: "on" as const } };
    expect(applyBoardFrame(states, { type: "changed", what: "nodes" })).toBe(states);
    expect(framedDevices({ type: "changed", what: "nodes" })).toEqual([]);
  });
});

describe("who is on a resource, without reading to find out", () => {
  const at = (ms: number) => new Date(ms).toISOString();
  const occupant = (playerId: string, expiresAt: number | null) => ({
    playerId, displayName: null, startedAt: at(0), lastSeenAt: at(0), expiresAt: expiresAt === null ? null : at(expiresAt),
  });
  const occupancy: Record<string, ResourceOccupancyView> = {
    cabinet: { resourceId: "cabinet", capacity: 2, source: "hinata_io", occupants: [occupant("a", 60_000), occupant("b", 120_000)] },
    table: { resourceId: "table", capacity: 4, source: "table", occupants: [occupant("c", null)] },
  };

  test("a stay that has run out is no longer there; a seat with no end stays", () => {
    expect(occupancyAt(occupancy, 30_000)).toBe(occupancy);
    const later = occupancyAt(occupancy, 60_000);
    expect(later.cabinet!.occupants.map((one) => one.playerId)).toEqual(["b"]);
    expect(later.table).toBe(occupancy.table);
    expect(occupancyAt(occupancy, 200_000).cabinet!.occupants).toEqual([]);
  });

  test("the next stay to run out is when the board looks again", () => {
    expect(nextExpiry(occupancy, 0)).toBe(60_000);
    expect(nextExpiry(occupancy, 60_000)).toBe(120_000);
    expect(nextExpiry(occupancy, 120_000)).toBeNull();
    expect(nextExpiry({ table: occupancy.table! }, 0)).toBeNull();
  });
});
