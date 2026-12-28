import { expect, test } from "bun:test";
import { BURST_MS, changesFor, createChangeGatherer, nothingHeard } from "../src/ui/merchant/board-changes";

/** One-shot timers the test fires by hand, and what a gatherer has told a board. */
function gathering() {
  let now = 0;
  let nextId = 1;
  const timers = new Map<number, { at: number; run: () => void }>();
  let heard = nothingHeard;
  let moves = 0;
  const gatherer = createChangeGatherer((apply) => { heard = apply(heard); moves++; }, {
    waitMs: BURST_MS,
    setTimer: (run, ms) => { const id = nextId++; timers.set(id, { at: now + ms, run }); return id; },
    clearTimer: (id) => void timers.delete(id as number),
  });
  return {
    gatherer,
    /** The counts a page about `deviceId` goes by. */
    counts: (deviceId = "m1") => changesFor(heard, deviceId),
    moves: () => moves,
    pending: () => timers.size,
    advance(ms: number) {
      now += ms;
      for (const [id, timer] of [...timers]) if (timer.at <= now) { timers.delete(id); timer.run(); }
    },
  };
}

test("each thing the hub says changed moves the count of the parts that show it", () => {
  const page = gathering();
  page.gatherer.heard("nodes");
  page.advance(BURST_MS);
  expect(page.counts()).toEqual({ nodes: 1, tasks: 0, devices: 0 });
  page.gatherer.heard("tasks");
  page.advance(BURST_MS);
  expect(page.counts()).toEqual({ nodes: 1, tasks: 1, devices: 0 });
  // A game that changed, a setting, a link: something about a resource.
  for (const what of ["device", "link", "shop"]) {
    page.gatherer.heard(what);
    page.advance(BURST_MS);
  }
  expect(page.counts()).toEqual({ nodes: 1, tasks: 1, devices: 3 });
});

test("a change the hub says is another machine's does not make this machine's page read", () => {
  const page = gathering();
  page.gatherer.heard("nodes", "m2");
  page.gatherer.heard("tasks", "m2");
  page.gatherer.heard("device", "m2");
  page.advance(BURST_MS);
  expect(page.counts("m1")).toEqual({ nodes: 0, tasks: 0, devices: 0 });
  expect(page.counts("m2")).toEqual({ nodes: 1, tasks: 1, devices: 1 });
  // This machine's own change is its page's.
  page.gatherer.heard("nodes", "m1");
  page.advance(BURST_MS);
  expect(page.counts("m1")).toEqual({ nodes: 1, tasks: 0, devices: 0 });
  expect(page.counts("m2")).toEqual({ nodes: 1, tasks: 1, devices: 1 });
});

test("a change that names no resource counts for every one of them", () => {
  const page = gathering();
  // A node no resource uses, a shop setting.
  page.gatherer.heard("nodes");
  page.gatherer.heard("shop");
  page.advance(BURST_MS);
  expect(page.counts("m1")).toEqual({ nodes: 1, tasks: 0, devices: 1 });
  expect(page.counts("m2")).toEqual({ nodes: 1, tasks: 0, devices: 1 });
});

test("who is on a resource moves none of them: a busy shop does not make a task list read again", () => {
  const page = gathering();
  page.gatherer.heard("occupancy");
  page.gatherer.heard("occupancy", "m1");
  // No wait is started, so nothing draws again.
  expect(page.pending()).toBe(0);
  page.advance(BURST_MS);
  expect(page.moves()).toBe(0);
});

test("a stretch the hub could not be heard in moves all of them, for every resource", () => {
  const page = gathering();
  page.gatherer.missed();
  page.advance(BURST_MS);
  expect(page.counts("m1")).toEqual({ nodes: 1, tasks: 1, devices: 1 });
  expect(page.counts("m2")).toEqual({ nodes: 1, tasks: 1, devices: 1 });
});

test("a machine connecting is three things said at once, and the page reads once", () => {
  const page = gathering();
  // The new connection, the old one closing, the version it then reports.
  page.gatherer.heard("nodes", "m1");
  page.advance(5);
  page.gatherer.heard("nodes", "m1");
  page.advance(10);
  page.gatherer.heard("nodes", "m1");
  expect(page.moves()).toBe(0);
  page.advance(BURST_MS);
  expect(page.moves()).toBe(1);
  expect(page.counts()).toEqual({ nodes: 1, tasks: 0, devices: 0 });
  expect(page.pending()).toBe(0);
});

test("different kinds heard together move together, each once", () => {
  const page = gathering();
  page.gatherer.heard("nodes", "m1");
  page.gatherer.heard("link", "m1");
  page.gatherer.heard("device", "m1");
  page.gatherer.heard("tasks", "m1");
  page.advance(BURST_MS);
  // One move, so a part that reads on any of them reads once.
  expect(page.moves()).toBe(1);
  expect(page.counts()).toEqual({ nodes: 1, tasks: 1, devices: 1 });
});

test("the wait runs from the first change, so changes that never stop are still told", () => {
  const page = gathering();
  for (let at = 0; at < BURST_MS * 3; at += 100) {
    page.gatherer.heard("nodes", "m1");
    page.advance(100);
  }
  expect(page.moves()).toBe(3);
  expect(page.counts().nodes).toBe(3);
});

test("what comes after a burst is a new one", () => {
  const page = gathering();
  page.gatherer.heard("tasks", "m1");
  page.advance(BURST_MS);
  page.gatherer.heard("tasks", "m1");
  page.advance(BURST_MS);
  expect(page.counts()).toEqual({ nodes: 0, tasks: 2, devices: 0 });
});

test("a stretch the hub could not be heard in is gathered with what is said as it comes back", () => {
  const page = gathering();
  page.gatherer.missed();
  page.gatherer.heard("nodes", "m1");
  page.advance(BURST_MS);
  expect(page.moves()).toBe(1);
  // Both moved this machine's count in the one move; its page still reads once.
  expect(page.counts("m1")).toEqual({ nodes: 2, tasks: 1, devices: 1 });
  expect(page.counts("m2")).toEqual({ nodes: 1, tasks: 1, devices: 1 });
});

test("a board that closed is told nothing more", () => {
  const page = gathering();
  page.gatherer.heard("nodes", "m1");
  page.gatherer.stop();
  expect(page.pending()).toBe(0);
  page.gatherer.heard("tasks", "m1");
  page.advance(BURST_MS);
  expect(page.moves()).toBe(0);
});
