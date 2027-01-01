import type {
  ConnectionState,
  ConnectionStatus,
  Frame,
  GatewayApi,
  GatewayEvent,
  GatewayOwner,
  Recipe,
  Transport,
} from "./contract.js";
import { SEQUENCE_TOKEN } from "./contract.js";
import { matches } from "./framing.js";

/** A connection once it is made. */
export type Line = { send(frame: Frame): void | Promise<void>; close(): void };
export type LineEvents = { frame(frame: Frame): void; closed(reason: string): void };
/** Resolves once connected (TLS done, WebSocket accepted); rejects when it cannot connect. */
export type Dial = (transport: Transport, events: LineEvents) => Promise<Line>;

export type RecipeStore = {
  put(id: string, recipe: Recipe): Promise<void>;
  delete(id: string): Promise<void>;
  all(): Promise<Map<string, Recipe>>;
};

export type KeeperOptions = {
  dial: Dial;
  /** The owner bound under this name, if any. */
  owner(name: string): GatewayOwner | null | undefined;
  store: RecipeStore;
  now?: () => number;
  /** Connections being made at once. Workers allow six to wait for an answer at a time; this leaves room for deliveries. */
  connecting?: number;
  /** Events kept for a connection while they cannot be delivered. */
  kept?: number;
  /** The first wait and the longest, after a connection ended or could not be made, and after an opening was refused. */
  retry?: { firstMs: number; capMs: number; refusedFirstMs: number; refusedCapMs: number };
};

type Kept = {
  id: string;
  recipe: Recipe;
  state: ConnectionState;
  since: number;
  attempts: number;
  line: Line | null;
  /** Grows whenever the line is given up, so that what a given-up line still says is not listened to. */
  generation: number;
  step: number;
  awaited: boolean;
  sequence: number;
  /** Heard between connecting and taking the line in hand. */
  early: Frame[];
  lastError?: string;
  lastFrameAt?: number;
  opening?: ReturnType<typeof setTimeout>;
  keepAlive?: ReturnType<typeof setInterval>;
  silence?: ReturnType<typeof setTimeout>;
  retry?: ReturnType<typeof setTimeout>;
  flush?: ReturnType<typeof setTimeout>;
  events: GatewayEvent[];
  dropped: number;
  flushedAt: number;
  flushing: boolean;
  failedDeliveries: number;
  gone: boolean;
};

const text = (error: unknown) => String((error as Error)?.message ?? error).slice(0, 200);

/**
 * Keeps the connections it has recipes for: makes each, says its opening,
 * keeps it alive, hands what it hears to the owner in batches, and makes it
 * again when it ends. It holds no knowledge of any protocol beyond the recipe.
 */
export class Keeper implements GatewayApi {
  private readonly kept = new Map<string, Kept>();
  private readonly now: () => number;
  private readonly limit: number;
  private readonly most: number;
  private readonly retry: NonNullable<KeeperOptions["retry"]>;
  private making = 0;
  private readonly queue: Array<() => void> = [];
  private started: Promise<void> | null = null;

  constructor(private readonly options: KeeperOptions) {
    this.now = options.now ?? Date.now;
    this.limit = options.connecting ?? 4;
    this.most = options.kept ?? 200;
    this.retry = options.retry ?? { firstMs: 2_000, capMs: 300_000, refusedFirstMs: 30_000, refusedCapMs: 900_000 };
  }

  /** Take up every stored recipe. Safe to call again: it runs once. */
  start(): Promise<void> {
    this.started ??= this.options.store.all().then((recipes) => {
      for (const [id, recipe] of recipes) {
        if (!this.kept.has(id)) void this.connect(this.add(id, recipe));
      }
    });
    return this.started;
  }

  /** Give up every connection and keep the recipes. */
  stop(): void {
    for (const kept of this.kept.values()) {
      kept.gone = true;
      this.release(kept);
      clearTimeout(kept.flush);
    }
    this.kept.clear();
    this.started = null;
  }

  count(): number {
    return this.kept.size;
  }

  async open(id: string, recipe: Recipe, options: { restart?: boolean } = {}): Promise<ConnectionStatus> {
    if (!id || typeof recipe?.owner !== "string" || !Array.isArray(recipe.opening) || !recipe.transport?.kind) {
      throw new Error("a recipe needs an owner, a transport and an opening");
    }
    await this.options.store.put(id, recipe);
    const existing = this.kept.get(id);
    if (!existing) {
      const kept = this.add(id, recipe);
      void this.connect(kept);
      return this.status(kept);
    }
    const same = JSON.stringify(existing.recipe.transport) === JSON.stringify(recipe.transport);
    existing.recipe = recipe;
    if (same && !options.restart && existing.state !== "waiting") {
      // The connection stays; what keeps it alive is taken from the new recipe at once.
      if (existing.state === "open") this.live(existing);
      return this.status(existing);
    }
    this.release(existing);
    existing.attempts = 0;
    void this.connect(existing);
    return this.status(existing);
  }

  async close(id: string): Promise<boolean> {
    const kept = this.kept.get(id);
    await this.options.store.delete(id);
    if (!kept) return false;
    kept.gone = true;
    this.release(kept);
    clearTimeout(kept.flush);
    this.kept.delete(id);
    return true;
  }

  async send(id: string, frames: Frame[]): Promise<boolean> {
    const kept = this.kept.get(id);
    if (!kept || kept.state !== "open") return false;
    for (const frame of frames) {
      if (!kept.line) return false;
      this.say(kept, frame);
    }
    return true;
  }

  async list(owner?: string): Promise<ConnectionStatus[]> {
    return [...this.kept.values()].filter((kept) => !owner || kept.recipe.owner === owner).map((kept) => this.status(kept));
  }

  private add(id: string, recipe: Recipe): Kept {
    const kept: Kept = {
      id, recipe, state: "connecting", since: this.now(), attempts: 0, line: null, generation: 0, step: 0, awaited: false,
      sequence: 0, early: [], events: [], dropped: 0, flushedAt: 0, flushing: false, failedDeliveries: 0, gone: false,
    };
    this.kept.set(id, kept);
    return kept;
  }

  private status(kept: Kept): ConnectionStatus {
    return {
      id: kept.id,
      owner: kept.recipe.owner,
      ...(kept.recipe.tag !== undefined && { tag: kept.recipe.tag }),
      state: kept.state,
      since: kept.since,
      attempts: kept.attempts,
      ...(kept.lastError !== undefined && { lastError: kept.lastError }),
      ...(kept.lastFrameAt !== undefined && { lastFrameAt: kept.lastFrameAt }),
      waiting: kept.events.length,
    };
  }

  private become(kept: Kept, state: ConnectionState): void {
    kept.state = state;
    kept.since = this.now();
  }

  /** Give up the line and every timer but the one that delivers. */
  private release(kept: Kept): void {
    kept.generation++;
    clearTimeout(kept.opening);
    clearInterval(kept.keepAlive);
    clearTimeout(kept.silence);
    clearTimeout(kept.retry);
    kept.opening = kept.keepAlive = kept.silence = kept.retry = undefined;
    const line = kept.line;
    kept.line = null;
    kept.early = [];
    try {
      line?.close();
    } catch {
      // It was closed already.
    }
  }

  private async turn(): Promise<void> {
    if (this.making < this.limit) {
      this.making++;
      return;
    }
    await new Promise<void>((resolve) => this.queue.push(resolve));
  }

  private done(): void {
    const next = this.queue.shift();
    if (next) next();
    else this.making--;
  }

  private async connect(kept: Kept): Promise<void> {
    const generation = ++kept.generation;
    const current = () => kept.generation === generation && !kept.gone;
    this.become(kept, "connecting");
    kept.step = 0;
    kept.awaited = false;
    kept.sequence = 0;
    await this.turn();
    if (!current()) return this.done();
    const patience = kept.recipe.openingTimeoutMs ?? 20_000;
    let line: Line;
    try {
      line = await new Promise<Line>((resolve, reject) => {
        const late = setTimeout(() => reject(new Error("no connection in time")), patience);
        this.options.dial(kept.recipe.transport, {
          frame: (frame) => {
            if (!current()) return;
            if (kept.line) this.heard(kept, frame);
            else kept.early.push(frame);
          },
          closed: (reason) => {
            if (current()) this.lost(kept, reason);
          },
        }).then(
          (made) => {
            clearTimeout(late);
            // Too late to be wanted: the wait ran out, or the connection was replaced meanwhile.
            if (!current()) made.close();
            resolve(made);
          },
          (error) => {
            clearTimeout(late);
            reject(error);
          },
        );
      });
    } catch (error) {
      this.done();
      if (current()) this.again(kept, `could not connect: ${text(error)}`, { refused: true, slow: false });
      return;
    }
    this.done();
    if (!current()) return;
    kept.line = line;
    this.become(kept, "opening");
    kept.opening = setTimeout(() => {
      if (current()) this.again(kept, "the opening took too long", { refused: true, slow: true });
    }, patience);
    this.advance(kept);
    for (const frame of kept.early.splice(0)) {
      if (current() && kept.line) this.heard(kept, frame);
    }
  }

  /** Say what the opening says next, up to the next frame it waits for. */
  private advance(kept: Kept): void {
    const steps = kept.recipe.opening;
    while (kept.step < steps.length) {
      const step = steps[kept.step]!;
      if (step.await && !kept.awaited) return;
      kept.awaited = false;
      if (step.send !== undefined) {
        this.say(kept, step.send);
        if (!kept.line) return;
      }
      kept.step++;
    }
    clearTimeout(kept.opening);
    kept.opening = undefined;
    kept.attempts = 0;
    kept.lastError = undefined;
    kept.lastFrameAt = this.now();
    this.become(kept, "open");
    this.live(kept);
    this.push(kept, { type: "open", at: this.now() });
  }

  /** Start, or start again, what keeps an open connection alive and notices a dead one. */
  private live(kept: Kept): void {
    clearInterval(kept.keepAlive);
    kept.keepAlive = undefined;
    const keepAlive = kept.recipe.keepAlive;
    if (keepAlive && keepAlive.everyMs > 0) {
      kept.keepAlive = setInterval(() => {
        if (kept.state === "open" && kept.line) this.say(kept, keepAlive.send);
      }, keepAlive.everyMs);
    }
    this.listen(kept);
  }

  private listen(kept: Kept): void {
    clearTimeout(kept.silence);
    kept.silence = undefined;
    const silent = kept.recipe.silentMs;
    if (!silent || silent <= 0) return;
    kept.silence = setTimeout(() => {
      if (kept.state === "open") this.lost(kept, `nothing heard for ${silent} ms`);
    }, silent);
  }

  private say(kept: Kept, frame: Frame): void {
    const out = typeof frame === "string" && frame.includes(SEQUENCE_TOKEN)
      ? frame.replaceAll(SEQUENCE_TOKEN, String(++kept.sequence))
      : frame;
    const generation = kept.generation;
    const failed = (error: unknown) => {
      if (kept.generation === generation && !kept.gone) this.lost(kept, `could not send: ${text(error)}`);
    };
    try {
      const sent = kept.line!.send(out);
      if (sent instanceof Promise) sent.catch(failed);
    } catch (error) {
      failed(error);
    }
  }

  private heard(kept: Kept, frame: Frame): void {
    if (kept.state === "opening") {
      const step = kept.recipe.opening[kept.step];
      if (step?.await && matches(frame, step.await)) {
        kept.awaited = true;
        this.advance(kept);
      } else {
        this.again(kept, "the opening heard something else than it expects", { refused: true, slow: true, frame });
      }
      return;
    }
    if (kept.state !== "open") return;
    kept.lastFrameAt = this.now();
    this.listen(kept);
    if (kept.recipe.ignore?.some((matcher) => matches(frame, matcher))) return;
    this.push(kept, { type: "frame", at: this.now(), frame });
  }

  private lost(kept: Kept, reason: string): void {
    if (kept.state === "open") this.again(kept, reason, { refused: false, slow: false });
    else if (kept.state !== "waiting") this.again(kept, `ended before it was open: ${reason}`, { refused: true, slow: true });
  }

  /** Give the connection up, tell the owner, and try again after a wait that grows. */
  private again(kept: Kept, reason: string, how: { refused: boolean; slow: boolean; frame?: Frame }): void {
    const step = kept.step;
    this.release(kept);
    kept.attempts++;
    kept.lastError = reason;
    this.become(kept, "waiting");
    this.push(kept, how.refused
      ? { type: "refused", at: this.now(), step, reason, ...(how.frame !== undefined && { frame: how.frame }) }
      : { type: "closed", at: this.now(), reason });
    const first = how.slow ? this.retry.refusedFirstMs : this.retry.firstMs;
    const cap = how.slow ? this.retry.refusedCapMs : this.retry.capMs;
    const wait = Math.min(cap, first * 2 ** Math.min(kept.attempts - 1, 20)) * (0.8 + Math.random() * 0.4);
    kept.retry = setTimeout(() => {
      kept.retry = undefined;
      if (!kept.gone) void this.connect(kept);
    }, wait);
  }

  private push(kept: Kept, event: GatewayEvent): void {
    kept.events.push(event);
    this.trim(kept);
    this.soon(kept);
  }

  /** Past what is kept, the oldest frames go first: the owner reads everything again when told some were dropped. */
  private trim(kept: Kept): void {
    while (kept.events.length > this.most) {
      const oldest = kept.events.findIndex((event) => event.type === "frame");
      kept.events.splice(oldest < 0 ? 0 : oldest, 1);
      kept.dropped++;
    }
  }

  private soon(kept: Kept): void {
    if (kept.flushing || kept.flush || kept.gone || !kept.events.length) return;
    const gather = kept.recipe.gatherMs ?? 1_000;
    const patience = kept.failedDeliveries ? Math.min(30_000, 1_000 * 2 ** Math.min(kept.failedDeliveries - 1, 10)) : 0;
    const wait = Math.max(0, kept.flushedAt + Math.max(gather, patience) - this.now());
    kept.flush = setTimeout(() => {
      kept.flush = undefined;
      void this.deliver(kept);
    }, wait);
  }

  private async deliver(kept: Kept): Promise<void> {
    if (kept.flushing || kept.gone || !kept.events.length) return;
    const owner = this.options.owner(kept.recipe.owner);
    if (!owner) {
      // Nobody to tell, and nothing says there will be: keeping what is heard would only fill memory.
      kept.lastError = `no owner is bound as ${kept.recipe.owner}`;
      kept.dropped += kept.events.length;
      kept.events = [];
      return;
    }
    kept.flushing = true;
    const events = kept.events;
    const dropped = kept.dropped;
    kept.events = [];
    kept.dropped = 0;
    try {
      await owner.deliver({ id: kept.id, ...(kept.recipe.tag !== undefined && { tag: kept.recipe.tag }), events, dropped });
      kept.failedDeliveries = 0;
    } catch (error) {
      // The owner may be in the middle of a deploy: what it missed is offered again, in order.
      kept.failedDeliveries++;
      kept.lastError = `could not deliver: ${text(error)}`;
      kept.events = [...events, ...kept.events];
      kept.dropped += dropped;
      this.trim(kept);
    } finally {
      kept.flushing = false;
      kept.flushedAt = this.now();
    }
    this.soon(kept);
  }
}
