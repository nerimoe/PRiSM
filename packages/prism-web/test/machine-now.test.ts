import { expect, test } from "bun:test";
import { overtaken, shownNow } from "../src/ui/merchant/resource/machine-now";

test("with no command sent, the list is what is shown", () => {
  expect(shownNow("mai", null)).toBe("mai");
  expect(shownNow(null, null)).toBeNull();
  expect(shownNow(undefined, null)).toBeNull();
  expect(shownNow(true, null)).toBe(true);
});

test("what a command left is shown while the list still says what it said then", () => {
  // Stopped: the list has not been read since.
  expect(shownNow("mai", { value: null, before: "mai" })).toBeNull();
  // Started on an idle machine, which the list may give as null or leave out.
  expect(shownNow(null, { value: "ong", before: undefined })).toBe("ong");
  // Maintenance ended from the game's page.
  expect(shownNow(true, { value: false, before: true })).toBe(false);
});

test("once the list says anything else, it is what is shown", () => {
  expect(shownNow(null, { value: null, before: "mai" })).toBeNull();
  // Another game than the one asked for came up.
  expect(shownNow("web", { value: "ong", before: null })).toBe("web");
  expect(shownNow(false, { value: false, before: true })).toBe(false);
});

test("a command is overtaken by the first change of the list, and dropped then", () => {
  const stopped = { value: null, before: "mai" };
  expect(overtaken("mai", stopped)).toBe(false);
  expect(overtaken(null, stopped)).toBe(true);
  // The page drops it here. Kept, it would hide the same game started again later by somebody else:
  expect(shownNow("mai", stopped)).toBeNull();
  expect(shownNow("mai", null)).toBe("mai");
});
