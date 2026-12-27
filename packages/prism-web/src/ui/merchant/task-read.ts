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

/**
 * Whether the launcher is there to be asked for its tasks: what its own status
 * says once that is read (and says either way), and until then what the shop's
 * list last said of it. A machine that is off, or was never installed, is not
 * asked at all: the answer would only be that it is offline.
 */
export function launcherReachable(status: { online: boolean | null } | null, listed: boolean | null | undefined): boolean {
  return typeof status?.online === "boolean" ? status.online : listed === true;
}
