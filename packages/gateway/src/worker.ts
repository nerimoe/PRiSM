/**
 * The platform gateway as its own Worker: one Durable Object that stays awake
 * and keeps every connection the platform has to dial itself.
 *
 * It is deployed apart from the platform so that the platform's deploys do not
 * end those connections, and it is bound from every environment's Worker with
 * `script_name`, so the account pays for one object that never sleeps instead
 * of one for each environment. Keep this file and `keeper.ts` small: a deploy
 * of this Worker ends every connection at once.
 */
import { DurableObject } from "cloudflare:workers";
import { connect } from "cloudflare:sockets";
import type { ConnectionStatus, Frame, GatewayApi, GatewayOwner, Recipe } from "./contract.js";
import { mqttFramer } from "./framing.js";
import { Keeper, type Dial } from "./keeper.js";

type Env = {
  GATEWAY: DurableObjectNamespace;
  /**
   * How often the alarm fires, in milliseconds. Default one minute. Keep it below 70 seconds: an open
   * outbound connection holds the object in memory for 15 minutes at most, and after that it is
   * evicted, with every connection, once 70 to 140 seconds pass without an event.
   */
  WATCH_MS?: string;
  /** `OWNER_<NAME>`: the Worker of each environment, where it takes deliveries. */
  [binding: string]: unknown;
};

const RECIPE = "recipe:";

const workersDial: Dial = async (transport, events) => {
  if (transport.kind === "websocket") {
    const response = await fetch(transport.url.replace(/^ws/, "http"), { headers: { Upgrade: "websocket" } });
    const socket = response.webSocket;
    if (!socket) throw new Error(`the WebSocket was not accepted (HTTP ${response.status})`);
    socket.accept();
    socket.addEventListener("message", (event) => {
      events.frame(typeof event.data === "string" ? event.data : new Uint8Array(event.data as ArrayBuffer));
    });
    socket.addEventListener("close", (event) => events.closed(`closed ${event.code}${event.reason ? ` ${event.reason}` : ""}`));
    socket.addEventListener("error", () => events.closed("the WebSocket failed"));
    return { send: (frame) => socket.send(frame), close: () => socket.close() };
  }
  const socket = connect(
    { hostname: transport.host, port: transport.port },
    { secureTransport: transport.tls ? "on" : "off", allowHalfOpen: false },
  );
  await socket.opened;
  const writer = socket.writable.getWriter();
  const reader = socket.readable.getReader();
  let ended = false;
  const end = (reason: string) => {
    if (ended) return;
    ended = true;
    events.closed(reason);
  };
  const hand = transport.framing === "mqtt"
    ? mqttFramer(events.frame, (reason) => {
        end(reason);
        void socket.close();
      })
    : events.frame;
  void (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return end("the connection ended");
        hand(value as Uint8Array);
      }
    } catch (error) {
      end(`the connection failed: ${String((error as Error)?.message ?? error).slice(0, 120)}`);
    }
  })();
  const bytes = new TextEncoder();
  return {
    send: (frame: Frame) => writer.write(typeof frame === "string" ? bytes.encode(frame) : frame),
    close: () => {
      ended = true;
      void socket.close();
    },
  };
};

export class PlatformGateway extends DurableObject<Env> implements GatewayApi {
  private readonly keeper: Keeper;
  private readonly ready: Promise<void>;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.keeper = new Keeper({
      dial: workersDial,
      owner: (name) => env[`OWNER_${name.toUpperCase()}`] as GatewayOwner | undefined,
      store: {
        put: (id, recipe) => ctx.storage.put(RECIPE + id, recipe),
        delete: async (id) => void (await ctx.storage.delete(RECIPE + id)),
        all: async () => {
          const stored = await ctx.storage.list<Recipe>({ prefix: RECIPE });
          return new Map([...stored].map(([key, recipe]) => [key.slice(RECIPE.length), recipe]));
        },
      },
    });
    // Whatever built this object (a call, or the alarm after a restart) takes every connection up again.
    this.ready = this.keeper.start();
  }

  /** The alarm keeps the object from being evicted, and brings it back after a deploy or a restart of the runtime; it is set only while there is something to keep. */
  private async watch(): Promise<void> {
    if (this.keeper.count()) {
      const every = Number(this.env.WATCH_MS) > 0 ? Number(this.env.WATCH_MS) : 60_000;
      await this.ctx.storage.setAlarm(Date.now() + every);
    } else {
      await this.ctx.storage.deleteAlarm();
    }
  }

  async alarm(): Promise<void> {
    await this.ready;
    await this.watch();
  }

  async open(id: string, recipe: Recipe, options?: { restart?: boolean }): Promise<ConnectionStatus> {
    await this.ready;
    const status = await this.keeper.open(id, recipe, options);
    await this.watch();
    return status;
  }

  async close(id: string): Promise<boolean> {
    await this.ready;
    const closed = await this.keeper.close(id);
    await this.watch();
    return closed;
  }

  async send(id: string, frames: Frame[]): Promise<boolean> {
    await this.ready;
    return this.keeper.send(id, frames);
  }

  async list(owner?: string): Promise<ConnectionStatus[]> {
    await this.ready;
    return this.keeper.list(owner);
  }
}

export default {
  // Nothing is offered over HTTP: the gateway is reached through bindings only.
  fetch: () => new Response("not found", { status: 404 }),
};
