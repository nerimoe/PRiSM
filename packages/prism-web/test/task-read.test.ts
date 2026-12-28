import { expect, test } from "bun:test";
import { launcherReachable, readsAfter, taskReadDue, taskReadWait } from "../src/ui/merchant/task-read";

const due = (input: Partial<Parameters<typeof taskReadDue>[0]>) =>
  taskReadDue({ shown: true, reachable: true, settled: true, changed: false, progress: false, ...input });

test("the task list is read when it is opened, after a command, and when the hub says something changed", () => {
  expect(due({ changed: true })).toBe(true);
  // Nothing asked for it: coming back to a view whose list is still right reads nothing.
  expect(due({})).toBe(false);
});

test("a task center that is not on screen reads nothing, whatever changes", () => {
  // The game's own view is open: the launcher's views are kept, and used to read with every change.
  expect(due({ shown: false, changed: true })).toBe(false);
  expect(due({ shown: false, changed: true, progress: true })).toBe(false);
  // Back on screen, what changed meanwhile is read once.
  expect(due({ shown: true, changed: true })).toBe(true);
});

test("a machine whose node just changed is not asked before its status says it is there", () => {
  // It may be the launcher leaving: asking then got a 409 from a machine that had gone.
  expect(due({ settled: false, changed: true })).toBe(false);
  // The status found it gone.
  expect(due({ settled: true, reachable: false, changed: true })).toBe(false);
  // The status found it there: one read, for the node and for whatever else the hub said with it.
  expect(due({ settled: true, reachable: true, changed: true })).toBe(true);
});

test("a list that comes back on screen with a task running reads its progress again", () => {
  expect(due({ progress: true })).toBe(true);
  expect(due({ progress: true, reachable: false })).toBe(false);
});

test("commands that answer with all they changed are not followed by a read", () => {
  // The launcher's next beat makes the hub say so, and that brings the one read.
  expect(readsAfter("stop")).toBe(false);
  expect(readsAfter("maintenance.set")).toBe(false);
  // The record is taken out of the list on screen.
  expect(readsAfter("tasks.remove")).toBe(false);
  // Only the list shows what these did to a task.
  for (const action of ["tasks.retry", "download.cancel", "archive.cancel", "sync.cancel"]) expect(readsAfter(action)).toBe(true);
});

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
