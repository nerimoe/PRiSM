import { expect, test } from "bun:test";
import { countBoardChange, countMissedChanges, noBoardChanges } from "../src/ui/merchant/board-changes";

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
