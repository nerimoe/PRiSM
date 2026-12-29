import { afterEach, describe, expect, test } from "bun:test";
import { Keeper, mqttFramer, type Delivery, type Recipe } from "@prism/gateway";
import { standardDial } from "@prism/gateway/standard";
import { haRecipe, readHaDelivery } from "../src/gateway/ha-line.js";
import { MIJIA_PUSH_USERNAME, mijiaRecipe, readMijiaDelivery } from "../src/gateway/mijia-line.js";
import { connectPacket, pubackPacket, pubcompPacket, pubrecPacket, readPacket, subscribePacket } from "../src/gateway/mqtt.js";

const hex = (bytes: Uint8Array) => [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
const unhex = (text: string) => new Uint8Array(text.match(/../g)!.map((pair) => parseInt(pair, 16)));
const utf8 = new TextEncoder();
const string = (value: string) => { const bytes = utf8.encode(value); return [bytes.length >> 8, bytes.length & 255, ...bytes]; };
/** PUBLISH as a broker sends it in MQTT 5: topic, a packet id above level 0, properties, payload. */
const publish = (topic: string, payload: unknown, qos: 0 | 1 | 2 = 0, packetId = 7, properties: number[] = []) => {
  const body = [...string(topic), ...(qos ? [packetId >> 8, packetId & 255] : []), properties.length, ...properties, ...utf8.encode(JSON.stringify(payload))];
  return new Uint8Array([0x30 | (qos << 1), body.length, ...body]);
};

describe("MQTT packets", () => {
  test("CONNECT is the packet Xiaomi's broker answered from a Durable Object", () => {
    const packet = connectPacket({ clientId: `ha.${"0".repeat(32)}`, username: MIJIA_PUSH_USERNAME, password: "not-a-token", keepAliveSeconds: 60 });
    // Type, length, "MQTT", version 5, clean start with user name and password, 60 s, no properties.
    expect(hex(packet.subarray(0, 13))).toBe("105200044d51545405c2003c00");
    // 11 bytes of header, then the three strings with two bytes of length each: 35, 19 and 11 long.
    expect(packet.length).toBe(2 + 11 + 37 + 21 + 13);
    // What it answered a wrong token with, here and from Cloudflare alike.
    expect(readPacket(unhex("20080087052700100040"))).toEqual({ type: "connack", reasonCode: 0x87 });
  });

  test("SUBSCRIBE names each topic with its level", () => {
    const packet = subscribePacket(1, ["a/b", "c"], 0);
    expect(hex(packet)).toBe("820d000100" + "0003612f62" + "00" + "000163" + "00");
  });

  test("reads a message with and without a packet id, and with properties", () => {
    expect(readPacket(publish("device/1/up/properties_changed/2/1", { params: { siid: 2, piid: 1, value: true } }))).toMatchObject({ type: "publish", topic: "device/1/up/properties_changed/2/1", qos: 0 });
    const withId = readPacket(publish("t", { a: 1 }, 1, 513, [0x01, 0x01]));
    expect(withId).toMatchObject({ type: "publish", topic: "t", qos: 1, packetId: 513 });
    expect(new TextDecoder().decode((withId as { payload: Uint8Array }).payload)).toBe('{"a":1}');
  });

  test("reads the other packets a subscriber gets", () => {
    expect(readPacket(unhex("9004000100" + "80"))).toEqual({ type: "suback", packetId: 1, reasonCodes: [0x80] });
    expect(readPacket(unhex("62020009"))).toEqual({ type: "pubrel", packetId: 9 });
    expect(readPacket(unhex("e0018b"))).toEqual({ type: "disconnect", reasonCode: 0x8b });
    expect(readPacket(unhex("d000"))).toEqual({ type: "other", packetType: 13 });
    expect(readPacket(unhex("3005000a61"))).toEqual({ type: "other", packetType: 3 });
  });
});

describe("reading what the gateway hands back", () => {
  const delivery = (events: Delivery["events"], dropped = 0): Delivery => ({ id: "x", events, dropped });

  test("a Mijia delivery: changes, a state, and what is owed for messages above level 0", () => {
    const reading = readMijiaDelivery(delivery([
      { type: "open", at: 1 },
      { type: "frame", at: 2, frame: unhex("9003000100") },
      { type: "frame", at: 3, frame: publish("device/11/up/properties_changed/2/1", { params: { did: "11", siid: 2, piid: 1, value: false } }) },
      { type: "frame", at: 4, frame: publish("device/11/state/x", { event: "offline", device_id: "11" }, 1, 5) },
      { type: "frame", at: 5, frame: publish("device/12/up/properties_changed/2/1", { params: { siid: 2, piid: 1, value: 3 } }, 2, 6) },
      { type: "frame", at: 6, frame: unhex("62020006") },
      { type: "frame", at: 7, frame: publish("device/12/up/properties_changed/2/1", { params: { siid: "2" } }) },
      { type: "frame", at: 8, frame: publish("somewhere/else", { a: 1 }) },
    ]));
    expect(reading.changes).toEqual([
      { at: 3, kind: "property", did: "11", siid: 2, piid: 1, value: false },
      { at: 4, kind: "state", did: "11", state: "offline" },
      { at: 5, kind: "property", did: "12", siid: 2, piid: 1, value: 3 },
    ]);
    expect(reading).toMatchObject({ readAll: true, down: false, tokenRefused: false, subscriptionsRefused: 0 });
    expect(reading.replies.map(hex)).toEqual([hex(pubackPacket(5)), hex(pubrecPacket(6)), hex(pubcompPacket(6))]);
  });

  test("a Mijia delivery: a refused token, a refused topic, frames left out", () => {
    expect(readMijiaDelivery(delivery([{ type: "refused", at: 1, step: 1, reason: "", frame: unhex("20080087052700100040") }]))).toMatchObject({ tokenRefused: true, down: true, readAll: false });
    expect(readMijiaDelivery(delivery([{ type: "refused", at: 1, step: 0, reason: "could not connect" }]))).toMatchObject({ tokenRefused: false, down: true });
    expect(readMijiaDelivery(delivery([{ type: "frame", at: 1, frame: unhex("900400010080") }])).subscriptionsRefused).toBe(1);
    expect(readMijiaDelivery(delivery([], 3)).readAll).toBe(true);
    expect(readMijiaDelivery(delivery([{ type: "closed", at: 1, reason: "x" }, { type: "open", at: 2 }]))).toMatchObject({ down: false, readAll: true });
  });

  test("a Home Assistant delivery: whole states, differences, what is not shown, a refused token, a refused subscription", () => {
    const told = (event: unknown) => ({ type: "frame" as const, at: 5000, frame: JSON.stringify({ id: 1, type: "event", event }) });
    const reading = readHaDelivery(delivery([
      told({ a: { "switch.old": { s: "on", a: {}, lc: 1 } } }), { type: "closed", at: 0, reason: "" }, { type: "open", at: 0 },
      { type: "frame", at: 1, frame: '{"id":1,"type":"result","success":true,"result":null}' },
      told({ a: { "climate.b": { s: "cool", a: { temperature: 24, icon: "x" }, lc: 10, lu: 12 } } }),
      told({ c: { "climate.b": { "+": { a: { temperature: 22 }, lu: 20 }, "-": { a: ["fan_mode", "icon"] } }, "switch.a": { "+": { a: { power: 3 }, lu: 21 } } } }),
      told({ r: ["switch.a"] }),
    ]));
    expect(reading).toEqual({
      changes: [
        { entityId: "climate.b", whole: true, state: "cool", attributes: { temperature: 24 }, dropped: [], changed: 10, updated: 12 },
        { entityId: "climate.b", whole: false, attributes: { temperature: 22 }, dropped: ["fan_mode"], updated: 20 },
        { entityId: "switch.a", whole: true, state: "unavailable", attributes: {}, dropped: [], changed: 5, updated: 5 },
      ],
      opened: true, gap: false, down: false, tokenRefused: false, subscriptionRefused: null,
    });
    expect(readHaDelivery(delivery([], 2)).gap).toBe(true);
    expect(readHaDelivery(delivery([{ type: "refused", at: 1, step: 1, reason: "", frame: '{"type":"auth_invalid","message":"Invalid access token"}' }]))).toMatchObject({ tokenRefused: true, down: true });
    expect(readHaDelivery(delivery([{ type: "frame", at: 1, frame: '{"id":1,"type":"result","success":false,"error":{"code":"invalid_format","message":"bad trigger"}}' }])).subscriptionRefused).toBe("bad trigger");
  });
});

describe("through the gateway's keeper", () => {
  const stops: Array<() => void> = [];
  afterEach(() => {
    for (const stop of stops.splice(0)) stop();
  });
  async function until(what: () => boolean, ms = 3000) {
    const started = Date.now();
    while (!what()) {
      if (Date.now() - started > ms) throw new Error("waited too long");
      await Bun.sleep(5);
    }
  }
  function kept() {
    const deliveries: Delivery[] = [];
    const recipes = new Map<string, Recipe>();
    const keeper = new Keeper({
      dial: standardDial,
      owner: () => ({ deliver: async (delivery) => void deliveries.push(delivery) }),
      store: { put: async (id, recipe) => void recipes.set(id, recipe), delete: async (id) => void recipes.delete(id), all: async () => new Map(recipes) },
      retry: { firstMs: 30, capMs: 100, refusedFirstMs: 60, refusedCapMs: 200 },
    });
    stops.push(() => keeper.stop());
    return { keeper, deliveries };
  }
  /** The recipe with the stand-in's address in place of the real one, and no waiting to gather. */
  const local = (recipe: Recipe, transport: Recipe["transport"]): Recipe => ({ ...recipe, transport, gatherMs: 10 });

  test("a Mijia account: CONNECT with the token, SUBSCRIBE to the properties, pushes read as changes", async () => {
    const seen: { password?: string; topics?: string[] } = {};
    const sockets = new Set<any>();
    const server = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: {
        open(socket) {
          sockets.add(socket);
          (socket as any).data = mqttFramer((packet) => {
            if (packet[0] === 0x10) {
              // Past the fixed header, "MQTT", version, flags, keep-alive and the empty properties: three strings.
              let at = 2 + 6 + 1 + 1 + 2 + 1;
              const next = () => { const length = (packet[at]! << 8) | packet[at + 1]!; const value = new TextDecoder().decode(packet.subarray(at + 2, at + 2 + length)); at += 2 + length; return value; };
              const [client, user, password] = [next(), next(), next()];
              seen.password = password;
              const fine = client === `ha.${"a".repeat(32)}` && user === MIJIA_PUSH_USERNAME && password === "good";
              socket.write(fine ? unhex("2003000000") : unhex("20080087052700100040"));
            }
            if (packet[0] === 0x82) {
              const topics: string[] = [];
              for (let at = 5; at < packet.length;) { const length = (packet[at]! << 8) | packet[at + 1]!; topics.push(new TextDecoder().decode(packet.subarray(at + 2, at + 2 + length))); at += 3 + length; }
              seen.topics = topics;
              socket.write(new Uint8Array([0x90, 3 + topics.length, 0, 1, 0, ...topics.map(() => 0)]));
            }
          }, () => socket.end());
        },
        data(socket, chunk) { (socket as any).data(new Uint8Array(chunk)); },
        close(socket) { sockets.delete(socket); },
      },
    });
    stops.push(() => server.stop(true));
    const recipe = (accessToken: string) => local(
      mijiaRecipe({ owner: "beta", tag: "shop-1/account-1", region: "cn", clientUuid: "a".repeat(32), accessToken, properties: [{ did: "11", siid: 2, piid: 1 }, { did: "12", siid: 2, piid: 1 }], devices: ["11"] }),
      { kind: "tcp", host: "127.0.0.1", port: server.port, tls: false, framing: "mqtt" },
    );
    expect(mijiaRecipe({ owner: "beta", tag: "t", region: "cn", clientUuid: "a".repeat(32), accessToken: "x", properties: [] }).transport).toEqual({ kind: "tcp", host: "cn-ha.mqtt.io.mi.com", port: 8883, tls: true, framing: "mqtt" });

    const { keeper, deliveries } = kept();
    await keeper.open("mijia:1", recipe("expired"));
    await until(() => deliveries.some((delivery) => readMijiaDelivery(delivery).tokenRefused));

    await keeper.open("mijia:1", recipe("good"));
    await until(() => seen.topics !== undefined);
    expect(seen.topics).toEqual(["device/11/up/properties_changed/2/1", "device/12/up/properties_changed/2/1", "device/11/state/#"]);
    await until(() => deliveries.some((delivery) => delivery.events.some((event) => event.type === "open")));
    sockets.forEach((socket) => socket.write(publish("device/12/up/properties_changed/2/1", { params: { did: "12", siid: 2, piid: 1, value: true } })));
    await until(() => deliveries.some((delivery) => readMijiaDelivery(delivery).changes.length > 0));

    const readings = deliveries.map(readMijiaDelivery);
    expect(readings.flatMap((reading) => reading.changes)).toEqual([{ at: expect.any(Number), kind: "property", did: "12", siid: 2, piid: 1, value: true }]);
    expect(readings.some((reading) => reading.readAll)).toBe(true);
    expect(readings.reduce((sum, reading) => sum + reading.subscriptionsRefused, 0)).toBe(0);
    expect(deliveries.every((delivery) => delivery.tag === "shop-1/account-1")).toBe(true);
  });

  test("a Home Assistant: the token, a subscription to the shop's entities, events read as changes", async () => {
    const heard: any[] = [];
    const sockets = new Set<any>();
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request, serving) {
        return new URL(request.url).pathname === "/api/websocket" && serving.upgrade(request) ? undefined : new Response("no", { status: 404 });
      },
      websocket: {
        open(socket) { sockets.add(socket); socket.send('{"type":"auth_required","ha_version":"2026.12.0"}'); },
        message(socket, raw) {
          const message = JSON.parse(String(raw));
          heard.push(message);
          if (message.type === "auth") socket.send(JSON.stringify({ type: message.access_token === "long-lived" ? "auth_ok" : "auth_invalid" }));
          else if (message.type === "ping") socket.send(JSON.stringify({ id: message.id, type: "pong" }));
          else socket.send(JSON.stringify({ id: message.id, type: "result", success: true, result: null }));
        },
        close(socket) { sockets.delete(socket); },
      },
    });
    stops.push(() => server.stop(true));
    const recipe = haRecipe({ owner: "beta", tag: "shop-1/ha-1", url: `http://127.0.0.1:${server.port}/`, token: "long-lived", entityIds: ["switch.a", "climate.b"] });
    expect(recipe.transport).toEqual({ kind: "websocket", url: `ws://127.0.0.1:${server.port}/api/websocket` });

    const { keeper, deliveries } = kept();
    await keeper.open("ha:1", { ...recipe, gatherMs: 10 });
    await until(() => heard.length >= 2);
    expect(heard[1]).toEqual({ id: 1, type: "subscribe_entities", entity_ids: ["switch.a", "climate.b"] });
    await until(() => deliveries.some((delivery) => readHaDelivery(delivery).opened));
    sockets.forEach((socket) => socket.send(JSON.stringify({ id: 1, type: "event", event: { a: { "switch.a": { s: "on", a: { friendly_name: "A" }, lc: 100 } } } })));
    await until(() => deliveries.some((delivery) => readHaDelivery(delivery).changes.length > 0));
    expect(deliveries.flatMap((delivery) => readHaDelivery(delivery).changes)).toEqual([{ entityId: "switch.a", whole: true, state: "on", attributes: {}, dropped: [], changed: 100, updated: 100 }]);
    expect(deliveries.some((delivery) => readHaDelivery(delivery).subscriptionRefused)).toBe(false);
  });
});
