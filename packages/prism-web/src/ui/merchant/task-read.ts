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
 * Whether a machine's task list is read now.
 *
 * - Nothing of the task center is on screen (`shown`): no. What changed
 *   meanwhile is read once it is shown again.
 * - The launcher is not there (`reachable`): no.
 * - The hub said a node changed and the machine's status has not been read
 *   since (`settled`): not yet. The node may be this launcher leaving, and the
 *   status says whether it is still there; asking first got a 409 from a
 *   machine that had just gone. When the status has answered, the list is
 *   read once for everything the hub said.
 * - Otherwise when something asks for it (`changed`: it was opened, a command
 *   was sent, the hub said a task or the machine changed), or when the list
 *   comes back on screen with a task still running (`progress`).
 */
export function taskReadDue(input: { shown: boolean; reachable: boolean; settled: boolean; changed: boolean; progress: boolean }): boolean {
  if (!input.shown || !input.reachable || !input.settled) return false;
  return input.changed || input.progress;
}

/**
 * Whether a command sent from the task center is followed by a read of the
 * list. Stopping the game and entering or leaving maintenance answer with all
 * they changed, and the launcher's next beat makes the hub say so, which
 * brings the read; a removed record is taken out of the list as it is shown.
 * Cancelling and retrying change a task, which only the list shows.
 */
export function readsAfter(action: string): boolean {
  return action !== "stop" && action !== "maintenance.set" && action !== "tasks.remove";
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
