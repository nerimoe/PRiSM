import { expect, test } from "bun:test";
import { taskReadWait } from "../src/ui/merchant/task-read";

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
