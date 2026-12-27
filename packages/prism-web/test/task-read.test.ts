import { expect, test } from "bun:test";
import { launcherReachable, taskReadWait } from "../src/ui/merchant/task-read";

test("a machine not known to be connected is not asked for its tasks when its page opens", () => {
  // Its own status is not read yet: the shop's list is what is known.
  expect(launcherReachable(null, null)).toBe(false);
  expect(launcherReachable(null, undefined)).toBe(false);
  expect(launcherReachable(null, false)).toBe(false);
  // One the list shows connected is asked without waiting for its status.
  expect(launcherReachable(null, true)).toBe(true);
});

test("once a machine's status is read, it decides, whatever the list said earlier", () => {
  expect(launcherReachable({ online: false }, true)).toBe(false);
  expect(launcherReachable({ online: true }, false)).toBe(true);
  expect(launcherReachable({ online: true }, null)).toBe(true);
  // A status that could not tell leaves it to the list.
  expect(launcherReachable({ online: null }, true)).toBe(true);
  expect(launcherReachable({ online: null }, null)).toBe(false);
});

test("a task list with nothing running is not read on a timer, shown or not", () => {
  expect(taskReadWait({ visible: true, running: false, failed: false })).toBe(0);
  expect(taskReadWait({ visible: false, running: false, failed: false })).toBe(0);
  // A read that failed with nothing known to be running is not retried either: the hub says when the machine is back.
  expect(taskReadWait({ visible: true, running: false, failed: true })).toBe(0);
});

test("a running task's progress is read every three seconds, and only while it is shown", () => {
  expect(taskReadWait({ visible: true, running: true, failed: false })).toBe(3000);
  expect(taskReadWait({ visible: false, running: true, failed: false })).toBe(0);
});

test("a read that failed while a task runs is tried again, more slowly", () => {
  expect(taskReadWait({ visible: true, running: true, failed: true })).toBe(15_000);
});
