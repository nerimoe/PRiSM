/**
 * When the launcher's views read their machine's status again by themselves.
 *
 * The status (connected or not, the launcher's version, the game running, the
 * background service) is read when the views open, after a command, and on
 * the refresh button. A machine that connects or leaves while they are open
 * is a node changing, which the shop hub says: the status is read again then,
 * so nobody has to press refresh to see that a machine came back. The hub says
 * which machine, so another machine of the shop starting is no reason to read.
 */

/**
 * Whether the hub's word that nodes changed is a reason to read now.
 *
 * `readAt` is the count of node changes the status on screen was read at. The
 * install wizard reads the status itself while it is open and hands over when
 * it is done; views that are not shown read once they are shown again.
 */
export function statusReadDue(input: { shown: boolean; installing: boolean; readAt: number; nodes: number }): boolean {
  return input.shown && !input.installing && input.readAt !== input.nodes;
}

/**
 * Whether a read of the status also asks the launcher for its download and
 * its unpacking. A read somebody asked for does, and so does the one that
 * finds the launcher newly connected; a read the hub caused does not ask a
 * launcher that was already there, since nothing says those changed.
 */
export function asksTransfers(input: { online: boolean; heard: boolean; wasOnline: boolean }): boolean {
  return input.online && (!input.heard || !input.wasOnline);
}

/**
 * The status after a command that started or stopped a game. What it left
 * running is the command's own, so it is shown without asking; the launcher's
 * word of it reaches the hub, and the read that follows is the only one.
 */
export function programAfter<Status extends { program: string | null }>(
  status: Status | null,
  command: { action: "switch"; name: string } | { action: "stop" },
): Status | null {
  if (!status) return status;
  const program = command.action === "switch" ? command.name : null;
  return status.program === program ? status : { ...status, program };
}
