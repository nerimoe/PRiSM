/**
 * What a machine's page shows of its Launcher between a command and the
 * machine's own word of it.
 *
 * The shop's list says which game runs and whether the Launcher is in
 * maintenance, and the hub says when either changed, so the page does not ask
 * the machine. A command's answer is known sooner than the list: it is shown
 * while the list still says what it said when the command was sent. Once the
 * list has said anything else the answer is dropped for good, or a game
 * somebody else starts later would be hidden behind a stop sent long before.
 */
export type Commanded<T> = {
  /** What the command left. */
  value: T;
  /** What the list said when it was sent. */
  before: T | null | undefined;
};

/** Whether the list has moved on since the command, so that it alone is shown from now on. */
export function overtaken<T>(listed: T | null | undefined, commanded: Commanded<T>): boolean {
  return (commanded.before ?? null) !== (listed ?? null);
}

/** What is shown now: what the command left until the list moves, then what the list says. */
export function shownNow<T>(listed: T | null | undefined, commanded: Commanded<T> | null): T | null {
  return commanded && !overtaken(listed, commanded) ? commanded.value : listed ?? null;
}
