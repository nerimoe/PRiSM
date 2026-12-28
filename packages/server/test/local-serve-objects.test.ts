import { afterEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256, sha256Hex } from "../src/crypto.js";
import {
  asReceived,
  createLocalServer,
  objectsPathBeside,
  type CreateLocalServerOptions,
  type LocalServer,
} from "../src/local-server.js";

/**
 * The Bun server with its Durable Objects hosted in the process, driven the way
 * a deployment is: real connections on a real port, nothing faked in between.
 */

type Frame = Record<string, any>;

/** A client connection that keeps what it was sent. */
function connect(server: LocalServer, path: string, token?: string) {
  const frames: Frame[] = [];
  const waiting: Array<() => void> = [];
  const socket = new WebSocket(`ws://localhost:${server.port}${path}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  } as any);
  const opened = new Promise<boolean>((resolve) => {
    socket.addEventListener("open", () => resolve(true));
    socket.addEventListener("close", () => resolve(false));
    socket.addEventListener("error", () => resolve(false));
  });
  const closed = new Promise<{ code: number; reason: string }>((resolve) => {
    socket.addEventListener("close", (event) => resolve({ code: event.code, reason: event.reason }));
  });
  socket.addEventListener("message", (event) => {
    frames.push(JSON.parse(String(event.data)));
    for (const wake of waiting.splice(0)) wake();
  });
  /** The first frame, received already or yet to come, that `matches`. */
  const frame = async (matches: (frame: Frame) => boolean, withinMs = 2_000): Promise<Frame> => {
    const until = Date.now() + withinMs;
    for (;;) {
      const found = frames.find(matches);
      if (found) return found;
      const left = until - Date.now();
      if (left <= 0) throw new Error(`no such frame within ${withinMs} ms; received ${JSON.stringify(frames)}`);
      await Promise.race([new Promise<void>((resolve) => waiting.push(resolve)), Bun.sleep(left)]);
    }
  };
  return { socket, frames, opened, closed, frame, send: (value: Frame) => socket.send(JSON.stringify(value)) };
}

async function eventually<T>(read: () => T | null | undefined | false, withinMs = 2_000): Promise<T> {
  const until = Date.now() + withinMs;
  for (;;) {
    const value = read();
    if (value) return value;
    if (Date.now() > until) throw new Error("the expected state was never reached");
    await Bun.sleep(5);
  }
}

describe("the Bun server with its Durable Objects", () => {
  let server: LocalServer | undefined;
  const folders: string[] = [];

  const start = (options: CreateLocalServerOptions = {}) => {
    server = createLocalServer({ db: new Database(":memory:"), port: 0, ...options });
    return server;
  };

  afterEach(async () => {
    await server?.stop(true);
    server = undefined;
    for (const folder of folders.splice(0)) {
      try {
        rmSync(folder, { recursive: true, force: true });
      } catch {
        // Windows keeps a closed SQLite file locked a little longer; the system clears its temp folder.
      }
    }
  });

  async function addNode(target: LocalServer, kind: "launcher" | "iot", id: string) {
    const token = `prism_${kind}_${id}_token`;
    const channel = `${kind}_${id}_channel`;
    target.db.run(
      `INSERT INTO shop_nodes (shop_id, id, kind, name, enabled, channel, credential_hash, config_json, created_at, updated_at)
       VALUES ('default', ?, ?, ?, 1, ?, ?, '{}', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
      [id, kind, `Node ${id}`, channel, await sha256Hex(token)],
    );
    return { token, channel };
  }

  const presence = (target: LocalServer, channel: string) =>
    target.db
      .query<{ online: number; version: string | null; program: string | null }, [string]>(
        "SELECT online, version, program FROM node_presence WHERE channel = ?",
      )
      .get(channel);

  it("takes a node's connection, calls it, and sees it leave", async () => {
    const running = start();
    const node = await addNode(running, "launcher", "ln1");
    const launcher = connect(running, "/node/ws", node.token);
    expect(await launcher.opened).toBe(true);

    launcher.send({ jsonrpc: "2.0", method: "node.hello", params: { version: "0.2.0", model: "Win11" } });
    launcher.send({ jsonrpc: "2.0", method: "node.heartbeat", params: { program: "maimai" } });
    await eventually(() => presence(running, node.channel)?.program === "maimai");
    expect(presence(running, node.channel)).toEqual({ online: 1, version: "0.2.0", program: "maimai" });

    // The platform calls the node through its object, and the answer comes back over the same socket.
    const relay = (running.env.MACHINE_RELAY as any).getByName(node.channel);
    const called = relay.callNode("host.switch", { name: "music" }) as Promise<{ ok: boolean }>;
    const command = await launcher.frame((frame) => frame.method === "host.switch");
    expect(command.params).toMatchObject({ name: "music" });
    launcher.send({ jsonrpc: "2.0", id: command.id, result: {} });
    expect((await called).ok).toBe(true);

    launcher.socket.close(1000, "bye");
    await launcher.closed;
    await eventually(() => presence(running, node.channel)?.online === 0);
  });

  it("refuses a connection whose token names no node", async () => {
    const running = start();
    const stranger = connect(running, "/node/ws", "prism_ln_nobody");
    expect(await stranger.opened).toBe(false);
  });

  it("tells an open board when a node comes online", async () => {
    const running = start();
    const session = "board-session-token";
    running.db.run(
      "INSERT INTO auth_sessions (id, user_id, token_hash, expires_at, created_at) VALUES ('board', 'admin', ?, ?, CURRENT_TIMESTAMP)",
      [await sha256(session), new Date(Date.now() + 3_600_000).toISOString()],
    );
    const board = connect(running, "/api/v1/merchant/machines/ws?shopId=default", session);
    expect(await board.opened).toBe(true);

    const node = await addNode(running, "launcher", "ln2");
    const launcher = connect(running, "/node/ws", node.token);
    expect(await launcher.opened).toBe(true);
    // The relay object stored the node's presence, then asked the shop's hub to tell its boards.
    expect(await board.frame((frame) => frame.type === "changed" && frame.what === "nodes")).toBeDefined();
    expect(presence(running, node.channel)?.online).toBe(1);
  });

  it("replaces a node's connection when the same node connects again", async () => {
    const running = start();
    const node = await addNode(running, "launcher", "ln3");
    const first = connect(running, "/node/ws", node.token);
    expect(await first.opened).toBe(true);
    const second = connect(running, "/node/ws", node.token);
    expect(await second.opened).toBe(true);
    expect(await first.closed).toMatchObject({ code: 1000, reason: "replaced" });
    // The first socket closing does not take the node offline: the second is live.
    await Bun.sleep(50);
    expect(presence(running, node.channel)?.online).toBe(1);
  });

  it("tells an open board when a node connects again and when its launcher ends a task", async () => {
    const running = start();
    const session = "board-session-token";
    running.db.run(
      "INSERT INTO auth_sessions (id, user_id, token_hash, expires_at, created_at) VALUES ('board', 'admin', ?, ?, CURRENT_TIMESTAMP)",
      [await sha256(session), new Date(Date.now() + 3_600_000).toISOString()],
    );
    const board = connect(running, "/api/v1/merchant/machines/ws?shopId=default", session);
    expect(await board.opened).toBe(true);
    const said = (what: string) => board.frames.filter((frame) => frame.type === "changed" && frame.what === what).length;

    // A resource whose launcher the node is: what the launcher reports is about that resource.
    const node = await addNode(running, "launcher", "ln6");
    running.db.run("INSERT INTO machines (id, public_id, shop_id, name) VALUES ('pc-6', 'pc-6-public', 'default', 'PC 6')");
    running.db.run(
      `INSERT INTO device_capabilities (shop_id, device_id, capability, config_json, secret_json, credential_hash, created_at, updated_at)
       VALUES ('default', 'pc-6', 'host', ?, '{}', NULL, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
      [JSON.stringify({ nodeId: "ln6", defaultProgram: null, programs: [], keys: [] })],
    );

    const first = connect(running, "/node/ws", node.token);
    expect(await first.opened).toBe(true);
    await eventually(() => said("nodes") >= 1);
    const before = said("nodes");
    // The board is told which resource it is about, so a page about another machine does not read.
    expect(board.frames.filter((frame) => frame.type === "changed" && frame.what === "nodes").every((frame) => frame.deviceId === "pc-6")).toBe(true);

    // The same node again, as after a restart: a page waiting for that is told, whatever the listing shows.
    const second = connect(running, "/node/ws", node.token);
    expect(await second.opened).toBe(true);
    await eventually(() => said("nodes") > before);

    // A download ended on the machine: the open task list is told to read again, with no timer asking.
    expect(said("tasks")).toBe(0);
    second.send({
      jsonrpc: "2.0", method: "event.download",
      params: {
        taskId: "dl_6", status: "completed", kind: "https", title: "game.zip", destDir: "D:\\Games",
        totalFiles: 1, completedFiles: 1, skippedFiles: 0, failedFiles: 0, totalBytes: 10, downloadedBytes: 10,
      },
    });
    await eventually(() => said("tasks") === 1);
  });

  it("tells a board once of a game a command started, and lists a launcher's maintenance without asking it", async () => {
    const running = start();
    const session = "board-session-token";
    running.db.run(
      "INSERT INTO auth_sessions (id, user_id, token_hash, expires_at, created_at) VALUES ('board', 'admin', ?, ?, CURRENT_TIMESTAMP)",
      [await sha256(session), new Date(Date.now() + 3_600_000).toISOString()],
    );
    const board = connect(running, "/api/v1/merchant/machines/ws?shopId=default", session);
    expect(await board.opened).toBe(true);
    const said = (what: string) => board.frames.filter((frame) => frame.type === "changed" && frame.what === what).length;

    const node = await addNode(running, "launcher", "ln7");
    running.db.run("INSERT INTO machines (id, public_id, shop_id, name) VALUES ('pc-7', 'pc-7-public', 'default', 'PC 7')");
    running.db.run(
      `INSERT INTO device_capabilities (shop_id, device_id, capability, config_json, secret_json, credential_hash, created_at, updated_at)
       VALUES ('default', 'pc-7', 'host', ?, '{}', NULL, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
      [JSON.stringify({ nodeId: "ln7", defaultProgram: null, programs: [{ name: "music", path: "D:\\music.exe" }], keys: [] })],
    );
    const launcher = connect(running, "/node/ws", node.token);
    expect(await launcher.opened).toBe(true);
    const beat = (program: string | null, maintenance: boolean) =>
      launcher.send({ jsonrpc: "2.0", method: "node.heartbeat", params: { program, maintenance } });
    launcher.send({ jsonrpc: "2.0", method: "node.hello", params: { version: "0.3.14", model: "Win11" } });
    beat(null, false);
    await eventually(() => presence(running, node.channel)?.version === "0.3.14");
    // What the connection itself made the hub say has passed.
    await Bun.sleep(100);

    /** The machine as the shop's list gives it; the list reads the database and asks no relay. */
    const listed = async () => {
      const response = await fetch(`http://localhost:${running.port}/api/v1/merchant/machines?shopId=default`, {
        headers: { Authorization: `Bearer ${session}` },
      });
      expect(response.status).toBe(200);
      // This server answers in an envelope, as the web client reads it.
      const answer = (await response.json()) as { data: { machines: Frame[] } };
      return answer.data.machines.find((machine) => machine.id === "pc-7")!;
    };
    expect(await listed()).toMatchObject({ hostOnline: true, hostProgram: null, hostMaintenance: false });

    // A game is started. The launcher's answer and the command waiting for it both store what
    // the node shows now: the board hears of it once, not twice.
    const nodesBefore = said("nodes");
    const relay = (running.env.MACHINE_RELAY as any).getByName(node.channel);
    const called = relay.callNode("host.switch", { name: "music" }) as Promise<{ ok: boolean }>;
    const command = await launcher.frame((frame) => frame.method === "host.switch");
    launcher.send({ jsonrpc: "2.0", id: command.id, result: { program: "music" } });
    expect((await called).ok).toBe(true);
    // The relay stored it before the command answered: the page's read right after shows it.
    expect(await listed()).toMatchObject({ hostProgram: "music", hostMaintenance: false });
    beat("music", false);
    await Bun.sleep(150);
    expect(said("nodes") - nodesBefore).toBe(1);

    // The launcher enters maintenance and says so with its next beat: the page that shows the
    // banner is told to read its list, and the list says it. The machine is asked nothing.
    const asked = launcher.frames.length;
    const devicesBefore = said("device");
    beat("music", true);
    await eventually(() => said("device") > devicesBefore);
    expect((await listed()).hostMaintenance).toBe(true);
    const devicesIn = said("device");
    beat("music", false);
    await eventually(() => said("device") > devicesIn);
    expect((await listed()).hostMaintenance).toBe(false);
    expect(launcher.frames.length).toBe(asked);
  });

  it("keeps an object's alarm and storage in the file beside the database", async () => {
    const folder = mkdtempSync(join(tmpdir(), "prism-objects-"));
    folders.push(folder);
    const databasePath = join(folder, "prism.sqlite");
    expect(objectsPathBeside(databasePath)).toBe(join(folder, "prism.objects.sqlite"));
    const running = start({ db: undefined, databasePath, objects: {} });
    const node = await addNode(running, "launcher", "ln4");
    const launcher = connect(running, "/node/ws", node.token);
    expect(await launcher.opened).toBe(true);
    await eventually(() => presence(running, node.channel)?.online === 1);
    await running.stop(true);
    running.db.close();
    server = undefined;

    const kept = new Database(objectsPathBeside(databasePath), { readonly: true });
    // The relay remembers which node it serves, and asked to be woken when a beat is overdue.
    expect((kept.query("SELECT COUNT(*) AS n FROM object_entries WHERE class = 'MachineRelay'").get() as { n: number }).n).toBeGreaterThan(0);
    expect((kept.query("SELECT COUNT(*) AS n FROM object_alarms WHERE class = 'MachineRelay'").get() as { n: number }).n).toBe(1);
    kept.close();
  });

  it("serves the built web client, and leaves unknown pages to the app", async () => {
    const webRoot = mkdtempSync(join(tmpdir(), "prism-web-"));
    folders.push(webRoot);
    mkdirSync(join(webRoot, "assets"));
    writeFileSync(join(webRoot, "index.html"), "<!doctype html><title>PRiSM</title>");
    writeFileSync(join(webRoot, "assets", "app-abc123.js"), "console.log(1)");
    writeFileSync(join(webRoot, "_headers"), "/*\n  Referrer-Policy: no-referrer\n\n/assets/*\n  Cache-Control: public, max-age=31536000, immutable\n");
    const running = start({ webRoot });
    const at = (path: string, headers: Record<string, string> = {}) => fetch(`http://localhost:${running.port}${path}`, { headers });

    const home = await at("/");
    expect(home.status).toBe(200);
    expect(home.headers.get("content-type")).toContain("text/html");
    expect(home.headers.get("referrer-policy")).toBe("no-referrer");
    expect(await home.text()).toContain("<title>PRiSM</title>");

    const script = await at("/assets/app-abc123.js");
    expect(script.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(await script.text()).toBe("console.log(1)");
    expect((await at("/assets/app-abc123.js", { "if-none-match": script.headers.get("etag")! })).status).toBe(304);

    // A missing file is missing; a page the client routes itself gets the shell.
    expect((await at("/assets/gone.js")).status).toBe(404);
    const page = await at("/merchant/machines", { accept: "text/html" });
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("<title>PRiSM</title>");
    // Neither the asset configuration nor anything outside the folder is served.
    expect(await (await at("/_headers")).text()).not.toContain("Referrer-Policy");
    expect((await at("/..%2f..%2fpackage.json")).status).toBe(404);
    // The API is still the API.
    expect((await at("/health")).status).toBe(200);
  });

  it("opens a database built by the D1 migrations, as one exported from Cloudflare is", async () => {
    const migrations = join(import.meta.dir, "../../../migrations");
    const exported = new Database(":memory:");
    for (const file of readdirSync(migrations).filter((name) => name.endsWith(".sql")).sort()) {
      exported.exec(readFileSync(join(migrations, file), "utf8"));
    }
    const running = start({ db: exported });
    expect((await fetch(`http://localhost:${running.port}/health`)).status).toBe(200);
    // The default shop was added to it, and a shop route answers.
    expect((await fetch(`http://localhost:${running.port}/api/v1/shops/default/player/me`)).status).toBe(401);
    const node = await addNode(running, "launcher", "ln5");
    const launcher = connect(running, "/node/ws", node.token);
    expect(await launcher.opened).toBe(true);
    await eventually(() => presence(running, node.channel)?.online === 1);
  });

  it("names the caller by its connection unless a proxy is trusted", () => {
    const from = (headers: Record<string, string>) => new Request("http://shop.example/api/v1/health", { headers });
    const claimed = { "x-forwarded-for": "203.0.113.9, 198.51.100.7", "cf-connecting-ip": "192.0.2.1", "x-forwarded-proto": "https" };

    // Nothing in front: the socket says who is calling, and what the caller claimed is dropped.
    const direct = asReceived(from(claimed), "::ffff:10.0.0.5", false);
    expect(direct.headers.get("cf-connecting-ip")).toBe("10.0.0.5");
    expect(direct.headers.get("x-forwarded-for")).toBeNull();
    expect(new URL(direct.url).protocol).toBe("http:");

    // Behind a proxy: the address the proxy saw (the last one), and the scheme it ended.
    const proxied = asReceived(from(claimed), "127.0.0.1", true);
    expect(proxied.headers.get("cf-connecting-ip")).toBe("198.51.100.7");
    expect(proxied.url).toBe("https://shop.example/api/v1/health");
    expect(asReceived(from({}), "127.0.0.1", true).headers.get("cf-connecting-ip")).toBe("127.0.0.1");
  });
});
