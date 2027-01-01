import { afterEach, describe, expect, test } from "bun:test";
import type { Delivery, GatewayEvent, Recipe } from "../src/contract.js";
import { standardDial } from "../src/dial-standard.js";
import { matches, mqttFramer } from "../src/framing.js";
import { Keeper, type RecipeStore } from "../src/keeper.js";

const bytes = (...values: number[]) => new Uint8Array(values);
const hex = (frame: unknown) => (frame instanceof Uint8Array ? [...frame].map((b) => b.toString(16).padStart(2, "0")).join("") : String(frame));

// Stand-ins for MQTT's packets, as far as the gateway looks at them: a type byte and a length.
const CONNECT = bytes(0x10, 0x02, 0x4f, 0x4b);
const CONNACK_OK = bytes(0x20, 0x02, 0x00, 0x00);
const CONNACK_REFUSED = bytes(0x20, 0x02, 0x00, 0x87);
const SUBSCRIBE = bytes(0x82, 0x01, 0x01);
const SUBACK = bytes(0x90, 0x01, 0x00);
const PINGREQ = bytes(0xc0, 0x00);
const PINGRESP = bytes(0xd0, 0x00);
const publish = (...payload: number[]) => bytes(0x30, payload.length, ...payload);

/** A broker that answers by packet type and can publish, refuse and hang up. */
function broker(options: { refuse?: boolean } = {}) {
  const sockets = new Set<any>();
  const heard: string[] = [];
  const state = { refuse: options.refuse ?? false, connects: 0 };
  const server = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      open(socket) {
        sockets.add(socket);
        state.connects++;
        (socket as any).data = mqttFramer((packet) => {
          heard.push(hex(packet));
          if (packet[0] === 0x10) socket.write(state.refuse ? CONNACK_REFUSED : CONNACK_OK);
          if (packet[0] === 0x82) socket.write(SUBACK);
          if (packet[0] === 0xc0) socket.write(PINGRESP);
        }, () => socket.end());
      },
      data(socket, chunk) {
        (socket as any).data(new Uint8Array(chunk));
      },
      close(socket) {
        sockets.delete(socket);
      },
    },
  });
  return {
    port: server.port,
    heard,
    state,
    say: (packet: Uint8Array) => sockets.forEach((socket) => socket.write(packet)),
    hangUp: () => sockets.forEach((socket) => socket.end()),
    stop: () => server.stop(true),
  };
}

function memory(): RecipeStore & { recipes: Map<string, Recipe> } {
  const recipes = new Map<string, Recipe>();
  return {
    recipes,
    put: async (id, recipe) => void recipes.set(id, recipe),
    delete: async (id) => void recipes.delete(id),
    all: async () => new Map(recipes),
  };
}

function owner() {
  const deliveries: Delivery[] = [];
  const state = { failing: false };
  return {
    deliveries,
    state,
    events: () => deliveries.flatMap((delivery) => delivery.events),
    kinds: () => deliveries.flatMap((delivery) => delivery.events.map((event) => event.type)),
    frames: () => deliveries.flatMap((delivery) => delivery.events).filter((event): event is Extract<GatewayEvent, { type: "frame" }> => event.type === "frame").map((event) => hex(event.frame)),
    deliver: async (delivery: Delivery) => {
      if (state.failing) throw new Error("the owner is away");
      deliveries.push(delivery);
    },
  };
}

async function until(what: () => boolean, ms = 3000): Promise<void> {
  const started = Date.now();
  while (!what()) {
    if (Date.now() - started > ms) throw new Error("waited too long");
    await Bun.sleep(5);
  }
}

const mqttRecipe = (port: number, more: Partial<Recipe> = {}): Recipe => ({
  owner: "test",
  tag: "shop-1",
  transport: { kind: "tcp", host: "127.0.0.1", port, tls: false, framing: "mqtt" },
  opening: [{ send: CONNECT }, { await: { bytes: [[0, 0x20], [3, 0]] }, send: SUBSCRIBE }],
  ignore: [{ bytes: [[0, 0xd0]] }],
  gatherMs: 40,
  ...more,
});

const quick = { firstMs: 30, capMs: 100, refusedFirstMs: 60, refusedCapMs: 200 };
const stops: Array<() => void> = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});

function keeper(store = memory(), to = owner(), options: { kept?: number } = {}) {
  const made = new Keeper({ dial: standardDial, owner: (name) => (name === "test" ? to : null), store, retry: quick, ...options });
  stops.push(() => made.stop());
  return { keeper: made, store, owner: to };
}

describe("the keeper, over TCP", () => {
  test("says the opening, then hands on what it hears and not what the recipe ignores", async () => {
    const mqtt = broker();
    stops.push(mqtt.stop);
    const { keeper: kept, owner: to } = keeper();
    await kept.open("a", mqttRecipe(mqtt.port, { keepAlive: { everyMs: 30, send: PINGREQ } }));
    await until(() => to.kinds().includes("open"));
    expect(mqtt.heard.slice(0, 2)).toEqual([hex(CONNECT), hex(SUBSCRIBE)]);

    mqtt.say(publish(1, 2, 3));
    await until(() => to.frames().includes(hex(publish(1, 2, 3))));
    await until(() => mqtt.heard.filter((packet) => packet === hex(PINGREQ)).length >= 2);
    // The answer to SUBSCRIBE is the owner's to read; the answers to keep-alives are not handed on.
    expect(to.frames()).toEqual([hex(SUBACK), hex(publish(1, 2, 3))]);
    expect(to.deliveries.every((delivery) => delivery.id === "a" && delivery.tag === "shop-1" && delivery.dropped === 0)).toBe(true);
    expect((await kept.list())[0]).toMatchObject({ id: "a", owner: "test", state: "open", attempts: 0 });
  });

  test("hands on together what it hears within the gathering time", async () => {
    const mqtt = broker();
    stops.push(mqtt.stop);
    const { keeper: kept, owner: to } = keeper();
    await kept.open("a", mqttRecipe(mqtt.port, { gatherMs: 150 }));
    await until(() => to.frames().includes(hex(SUBACK)));
    const before = to.deliveries.length;
    for (let n = 0; n < 20; n++) mqtt.say(publish(n));
    await until(() => to.frames().length === 21);
    expect(to.deliveries.length - before).toBe(1);
    expect(to.frames().slice(1)).toEqual(Array.from({ length: 20 }, (_, n) => hex(publish(n))));
  });

  test("tells of a refused opening with what was heard, and takes a new recipe at once", async () => {
    const mqtt = broker({ refuse: true });
    stops.push(mqtt.stop);
    const { keeper: kept, owner: to } = keeper();
    await kept.open("a", mqttRecipe(mqtt.port));
    await until(() => to.kinds().includes("refused"));
    const refused = to.events().find((event) => event.type === "refused") as Extract<GatewayEvent, { type: "refused" }>;
    expect(refused.step).toBe(1);
    expect(hex(refused.frame)).toBe(hex(CONNACK_REFUSED));
    expect(mqtt.heard).toEqual([hex(CONNECT)]);
    expect((await kept.list())[0]!.state).toBe("waiting");

    mqtt.state.refuse = false;
    await kept.open("a", mqttRecipe(mqtt.port));
    await until(() => to.kinds().includes("open"));
    expect((await kept.list())[0]).toMatchObject({ state: "open", attempts: 0 });
  });

  test("connects again when the other side hangs up, and says so", async () => {
    const mqtt = broker();
    stops.push(mqtt.stop);
    const { keeper: kept, owner: to } = keeper();
    await kept.open("a", mqttRecipe(mqtt.port));
    await until(() => to.kinds().includes("open"));
    mqtt.hangUp();
    await until(() => to.kinds().filter((kind) => kind === "open").length === 2);
    expect(to.kinds().filter((kind) => kind !== "frame")).toEqual(["open", "closed", "open"]);
    expect(mqtt.state.connects).toBe(2);
  });

  test("makes a connection again that has gone silent", async () => {
    const mqtt = broker();
    stops.push(mqtt.stop);
    const { keeper: kept, owner: to } = keeper();
    await kept.open("a", mqttRecipe(mqtt.port, { silentMs: 80 }));
    await until(() => to.kinds().filter((kind) => kind === "open").length === 2);
    const closed = to.events().find((event) => event.type === "closed") as Extract<GatewayEvent, { type: "closed" }>;
    expect(closed.reason).toContain("nothing heard");
  });

  test("keeps trying a place that cannot be reached", async () => {
    const { keeper: kept, owner: to } = keeper();
    const mqtt = broker();
    const port = mqtt.port;
    mqtt.stop();
    await kept.open("a", mqttRecipe(port));
    await until(() => to.kinds().filter((kind) => kind === "refused").length >= 2);
    expect((await kept.list())[0]!.attempts).toBeGreaterThanOrEqual(2);
    expect((await kept.list())[0]!.lastError).toContain("could not connect");
  });

  test("offers again, in order, what the owner could not take", async () => {
    const mqtt = broker();
    stops.push(mqtt.stop);
    const { keeper: kept, owner: to } = keeper();
    to.state.failing = true;
    await kept.open("a", mqttRecipe(mqtt.port));
    await until(() => mqtt.heard.includes(hex(SUBSCRIBE)));
    mqtt.say(publish(7));
    await Bun.sleep(120);
    expect(to.deliveries).toEqual([]);
    expect((await kept.list())[0]!.lastError).toContain("could not deliver");
    to.state.failing = false;
    await until(() => to.frames().includes(hex(publish(7))));
    expect(to.kinds()).toEqual(["open", "frame", "frame"]);
  });

  test("drops the oldest frames past what it keeps, and says how many", async () => {
    const mqtt = broker();
    stops.push(mqtt.stop);
    const { keeper: kept, owner: to } = keeper(memory(), owner(), { kept: 5 });
    to.state.failing = true;
    await kept.open("a", mqttRecipe(mqtt.port));
    await until(() => mqtt.heard.includes(hex(SUBSCRIBE)));
    await Bun.sleep(30);
    for (let n = 0; n < 10; n++) mqtt.say(publish(n));
    await Bun.sleep(80);
    to.state.failing = false;
    await until(() => to.deliveries.length > 0);
    const first = to.deliveries[0]!;
    expect(first.events.length).toBe(5);
    expect(first.events[0]!.type).toBe("open");
    expect(first.dropped).toBe(7);
    expect(to.frames()).toEqual([6, 7, 8, 9].map((n) => hex(publish(n))));
  });

  test("keeps the connection when the recipe changes and the place does not", async () => {
    const mqtt = broker();
    stops.push(mqtt.stop);
    const { keeper: kept, owner: to, store } = keeper();
    await kept.open("a", mqttRecipe(mqtt.port));
    await until(() => to.kinds().includes("open"));
    await kept.open("a", mqttRecipe(mqtt.port, { tag: "shop-2" }));
    await Bun.sleep(60);
    expect(mqtt.state.connects).toBe(1);
    expect(store.recipes.get("a")!.tag).toBe("shop-2");
    await kept.open("a", mqttRecipe(mqtt.port, { tag: "shop-2" }), { restart: true });
    await until(() => mqtt.state.connects === 2);
  });

  test("stops keeping a closed connection", async () => {
    const mqtt = broker();
    stops.push(mqtt.stop);
    const { keeper: kept, owner: to, store } = keeper();
    await kept.open("a", mqttRecipe(mqtt.port));
    await until(() => to.kinds().includes("open"));
    expect(await kept.close("a")).toBe(true);
    expect(await kept.close("a")).toBe(false);
    expect(store.recipes.size).toBe(0);
    expect(await kept.list()).toEqual([]);
    expect(await kept.send("a", [PINGREQ])).toBe(false);
    await Bun.sleep(80);
    expect(mqtt.state.connects).toBe(1);
  });

  test("takes up every stored recipe when it starts", async () => {
    const mqtt = broker();
    stops.push(mqtt.stop);
    const store = memory();
    const first = keeper(store);
    await first.keeper.open("a", mqttRecipe(mqtt.port));
    await first.keeper.open("b", mqttRecipe(mqtt.port, { tag: "shop-2" }));
    await until(() => first.owner.kinds().filter((kind) => kind === "open").length === 2);
    first.keeper.stop();

    const second = keeper(store);
    await second.keeper.start();
    await until(() => second.owner.kinds().filter((kind) => kind === "open").length === 2);
    expect((await second.keeper.list()).map((status) => status.id).sort()).toEqual(["a", "b"]);
    expect((await second.keeper.list("nobody")).length).toBe(0);
  });

  test("refuses a recipe that names no owner or no opening", async () => {
    const { keeper: kept } = keeper();
    await expect(kept.open("a", { transport: { kind: "websocket", url: "ws://x" }, opening: [] } as never)).rejects.toThrow("a recipe needs");
  });
});

describe("the keeper, over a WebSocket", () => {
  /** Speaks as Home Assistant does: asks for a token, then answers commands by their id. */
  function hass(token: string) {
    const heard: any[] = [];
    const sockets = new Set<any>();
    const state = { quiet: false };
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request, serving) {
        return serving.upgrade(request) ? undefined : new Response("no", { status: 400 });
      },
      websocket: {
        open(socket) {
          sockets.add(socket);
          socket.send(JSON.stringify({ type: "auth_required" }));
        },
        message(socket, raw) {
          const message = JSON.parse(String(raw));
          heard.push(message);
          if (message.type === "auth") socket.send(JSON.stringify({ type: message.access_token === token ? "auth_ok" : "auth_invalid" }));
          else if (message.type === "ping") state.quiet || socket.send(JSON.stringify({ id: message.id, type: "pong" }));
          else socket.send(JSON.stringify({ id: message.id, type: "result", success: true }));
        },
        close(socket) {
          sockets.delete(socket);
        },
      },
    });
    return { url: `ws://127.0.0.1:${server.port}/api/websocket`, heard, state, say: (value: unknown) => sockets.forEach((socket) => socket.send(JSON.stringify(value))), stop: () => server.stop(true) };
  }

  const hassRecipe = (url: string, token: string, more: Partial<Recipe> = {}): Recipe => ({
    owner: "test",
    transport: { kind: "websocket", url },
    opening: [
      { await: { includes: '"auth_required"' }, send: JSON.stringify({ type: "auth", access_token: token }) },
      { await: { includes: '"auth_ok"' }, send: '{"id":$seq,"type":"subscribe_trigger"}' },
    ],
    keepAlive: { everyMs: 30, send: '{"id":$seq,"type":"ping"}' },
    ignore: [{ includes: '"type":"pong"' }],
    gatherMs: 20,
    ...more,
  });

  test("waits to be asked, answers, and numbers what it sends", async () => {
    const home = hass("secret");
    stops.push(home.stop);
    const { keeper: kept, owner: to } = keeper();
    await kept.open("h", hassRecipe(home.url, "secret"));
    await until(() => to.kinds().includes("open"));
    home.say({ id: 1, type: "event", event: { variables: { trigger: { entity_id: "switch.a" } } } });
    await until(() => to.frames().some((frame) => frame.includes("switch.a")));
    await until(() => home.heard.filter((message) => message.type === "ping").length >= 2);
    expect(await kept.send("h", ['{"id":$seq,"type":"get_states"}'])).toBe(true);
    await until(() => home.heard.some((message) => message.type === "get_states"));

    const ids = home.heard.filter((message) => message.id !== undefined).map((message) => message.id);
    expect(ids).toEqual(ids.map((_, index) => index + 1));
    expect(home.heard[1]).toEqual({ id: 1, type: "subscribe_trigger" });
    expect(to.frames().some((frame) => frame.includes("pong"))).toBe(false);
  });

  test("is refused with a wrong token, and says what it heard", async () => {
    const home = hass("secret");
    stops.push(home.stop);
    const { keeper: kept, owner: to } = keeper();
    await kept.open("h", hassRecipe(home.url, "wrong"));
    await until(() => to.kinds().includes("refused"));
    const refused = to.events().find((event) => event.type === "refused") as Extract<GatewayEvent, { type: "refused" }>;
    expect(refused.step).toBe(1);
    expect(String(refused.frame)).toContain("auth_invalid");
    expect(home.heard.length).toBe(1);
  });

  test("makes a connection again whose keep-alives go unanswered", async () => {
    const home = hass("secret");
    stops.push(home.stop);
    const { keeper: kept, owner: to } = keeper();
    home.state.quiet = true;
    await kept.open("h", hassRecipe(home.url, "secret", { silentMs: 100 }));
    await until(() => to.kinds().filter((kind) => kind === "open").length === 2);
    expect(to.kinds().filter((kind) => kind === "closed").length).toBeGreaterThanOrEqual(1);
  });
});

describe("framing", () => {
  test("cuts packets that arrive split and packets that arrive together", () => {
    const packets: string[] = [];
    const feed = mqttFramer((packet) => packets.push(hex(packet)), () => packets.push("error"));
    const long = new Uint8Array(203);
    long.set([0x30, 0xc8, 0x01]);
    feed(bytes(0x20, 0x02, 0x00));
    feed(bytes(0x00, 0xd0, 0x00, 0x30));
    feed(bytes(0x01));
    feed(bytes(0x09, ...long.subarray(0, 100)));
    feed(long.subarray(100));
    expect(packets.slice(0, 3)).toEqual(["20020000", "d000", "300109"]);
    expect(packets[3]!.length).toBe(203 * 2);
    expect(packets.length).toBe(4);
  });

  test("gives up on a length longer than four bytes", () => {
    const packets: string[] = [];
    const feed = mqttFramer((packet) => packets.push(hex(packet)), (reason) => packets.push(reason));
    feed(bytes(0x30, 0xff, 0xff, 0xff, 0xff, 0x01));
    expect(packets).toEqual(["a packet length longer than four bytes"]);
  });

  test("matches by text and by bytes", () => {
    expect(matches('{"type":"auth_ok"}', { includes: '"auth_ok"' })).toBe(true);
    expect(matches('{"type":"auth_invalid"}', { includes: '"auth_ok"' })).toBe(false);
    expect(matches(CONNACK_OK, { bytes: [[0, 0x20], [3, 0]] })).toBe(true);
    expect(matches(CONNACK_REFUSED, { bytes: [[0, 0x20], [3, 0]] })).toBe(false);
    expect(matches(new TextEncoder().encode("hello"), { includes: "ell" })).toBe(true);
    expect(matches(PINGRESP, {})).toBe(true);
  });
});
