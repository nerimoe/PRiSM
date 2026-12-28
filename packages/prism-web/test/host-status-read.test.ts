import { expect, test } from "bun:test";
import { asksTransfers, programAfter, statusReadDue } from "../src/ui/merchant/host-status-read";

test("a game started or stopped from the page is shown without reading the machine again", () => {
  const status = { online: true, program: "music" as string | null, version: "0.3.14" };
  expect(programAfter(status, { action: "switch", name: "racing" })).toEqual({ online: true, program: "racing", version: "0.3.14" });
  expect(programAfter(status, { action: "stop" })).toEqual({ online: true, program: null, version: "0.3.14" });
  // The same game again changes nothing, and nothing draws again.
  expect(programAfter(status, { action: "switch", name: "music" })).toBe(status);
  // A status not read yet stays unread.
  expect(programAfter(null, { action: "stop" })).toBeNull();
});

test("a machine's status is read again when the hub says a node changed since it was read", () => {
  expect(statusReadDue({ shown: true, installing: false, readAt: 3, nodes: 4 })).toBe(true);
  // Nothing was said since the read on screen: opening the views or a command already read it.
  expect(statusReadDue({ shown: true, installing: false, readAt: 4, nodes: 4 })).toBe(false);
});

test("views that are not shown wait until they are, and then read what they missed", () => {
  expect(statusReadDue({ shown: false, installing: false, readAt: 3, nodes: 5 })).toBe(false);
  expect(statusReadDue({ shown: true, installing: false, readAt: 3, nodes: 5 })).toBe(true);
});

test("the install wizard reads for itself while it is open", () => {
  expect(statusReadDue({ shown: true, installing: true, readAt: 3, nodes: 4 })).toBe(false);
});

test("a read somebody asked for asks a connected launcher for its download and unpacking", () => {
  expect(asksTransfers({ online: true, heard: false, wasOnline: true })).toBe(true);
  expect(asksTransfers({ online: true, heard: false, wasOnline: false })).toBe(true);
});

test("a read the hub caused asks for them only when the launcher has just connected", () => {
  expect(asksTransfers({ online: true, heard: true, wasOnline: false })).toBe(true);
  // Another node of the shop changed, or this one's game: its transfers are as they were.
  expect(asksTransfers({ online: true, heard: true, wasOnline: true })).toBe(false);
});

test("a launcher that is not connected is asked nothing", () => {
  expect(asksTransfers({ online: false, heard: false, wasOnline: true })).toBe(false);
  expect(asksTransfers({ online: false, heard: true, wasOnline: false })).toBe(false);
});
