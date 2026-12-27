/** How often the progress of a running task is read while it is on screen. */
const PROGRESS_MS = 3000;
/** The wait before asking again after a read failed with a task still running. */
const RETRY_MS = 15_000;

/**
 * How long until a machine's task list is read again by itself, or 0 for not at
 * all. The list is read when it is opened, after a command, and when the shop
 * hub says something about the machine changed; nothing says how far a running
 * task is, so only that is asked for on a timer, and only while it is shown.
 */
export function taskReadWait(input: { visible: boolean; running: boolean; failed: boolean }): number {
  if (!input.visible || !input.running) return 0;
  return input.failed ? RETRY_MS : PROGRESS_MS;
}
