import { expect, test } from "bun:test";
import { BURST_MS, countBoardChange, countMissedChanges, createChangeGatherer, noBoardChanges } from "../src/ui/merchant/board-changes";

test("each thing the hub says changed moves the count of the parts that show it", () => {
  let counts = noBoardChanges;
  counts = countBoardChange(counts, "nodes");
  expect(counts).toEqual({ nodes: 1, tasks: 0, devices: 0 });
  counts = countBoardChange(counts, "tasks");
  expect(counts).toEqual({ nodes: 1, tasks: 1, devices: 0 });
  // A game that changed, a setting, a link: something about a resource.
  for (const what of ["device", "link", "shop"]) counts = countBoardChange(counts, what);
  expect(counts).toEqual({ nodes: 1, tasks: 1, devices: 3 });
});

test("who is on a resource moves none of them: a busy shop does not make a task list read again", () => {
  const counts = countBoardChange(noBoardChanges, "nodes");
  // The same object, so nothing that depends on it runs again.
  expect(countBoardChange(counts, "occupancy")).toBe(counts);
});

test("a stretch the hub could not be heard in moves all of them", () => {
  expect(countMissedChanges({ nodes: 2, tasks: 0, devices: 5 })).toEqual({ nodes: 3, tasks: 1, devices: 6 });
});

/** One-shot timers the test fires by hand, and the counts a gatherer moves. */
function gathering() {
  let now = 0;
  let nextId = 1;
  const timers = new Map<number, { at: number; run: () => void }>();
  let counts = noBoardChanges;
  let moves = 0;
  const gatherer = createChangeGatherer((apply) => { counts = apply(counts); moves++; }, {
    waitMs: BURST_MS,
    setTimer: (run, ms) => { const id = nextId++; timers.set(id, { at: now + ms, run }); return id; },
    clearTimer: (id) => void timers.delete(id as number),
  });
  return {
    gatherer,
    counts: () => counts,
    moves: () => moves,
    pending: () => timers.size,
    advance(ms: number) {
      now += ms;
      for (const [id, timer] of [...timers]) if (timer.at <= now) { timers.delete(id); timer.run(); }
    },
  };
}

test("a machine connecting is three things said at once, and the page reads once", () => {
  const page = gathering();
  // The new connection, the old one closing, the version it then reports.
  page.gatherer.heard("nodes");
  page.advance(5);
  page.gatherer.heard("nodes");
  page.advance(10);
  page.gatherer.heard("nodes");
  expect(page.moves()).toBe(0);
  page.advance(BURST_MS);
  expect(page.moves()).toBe(1);
  expect(page.counts()).toEqual({ nodes: 1, tasks: 0, devices: 0 });
  expect(page.pending()).toBe(0);
});

test("different kinds heard together move together, each once", () => {
  const page = gathering();
  page.gatherer.heard("nodes");
  page.gatherer.heard("link");
  page.gatherer.heard("device");
  page.gatherer.heard("tasks");
  page.advance(BURST_MS);
  // One move, so a part that reads on any of them reads once.
  expect(page.moves()).toBe(1);
  expect(page.counts()).toEqual({ nodes: 1, tasks: 1, devices: 1 });
});

test("the wait runs from the first change, so changes that never stop are still told", () => {
  const page = gathering();
  for (let at = 0; at < BURST_MS * 3; at += 100) {
    page.gatherer.heard("nodes");
    page.advance(100);
  }
  expect(page.moves()).toBe(3);
  expect(page.counts().nodes).toBe(3);
});

test("who is on a resource starts no wait, and what comes after a burst is a new one", () => {
  const page = gathering();
  page.gatherer.heard("occupancy");
  expect(page.pending()).toBe(0);
  page.gatherer.heard("tasks");
  page.advance(BURST_MS);
  page.gatherer.heard("tasks");
  page.advance(BURST_MS);
  expect(page.counts()).toEqual({ nodes: 0, tasks: 2, devices: 0 });
});

test("a stretch the hub could not be heard in is gathered with what is said as it comes back", () => {
  const page = gathering();
  page.gatherer.missed();
  page.gatherer.heard("nodes");
  page.advance(BURST_MS);
  expect(page.moves()).toBe(1);
  expect(page.counts()).toEqual({ nodes: 1, tasks: 1, devices: 1 });
});

test("a board that closed is told nothing more", () => {
  const page = gathering();
  page.gatherer.heard("nodes");
  page.gatherer.stop();
  expect(page.pending()).toBe(0);
  page.gatherer.heard("tasks");
  page.advance(BURST_MS);
  expect(page.moves()).toBe(0);
});
