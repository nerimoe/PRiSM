import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { sqliteSchema } from "@prism/storage-sql";
import { createApp } from "../src/app.js";
import { createD1DatabaseFromSqlite, platformSchema } from "../src/local-server.js";
import { sha256 } from "../src/crypto.js";
import { clearRateLimitMemory } from "../src/middleware/rate-limit.js";
import { encodeMachineText } from "../src/hardware/machine-text.js";
import type { Env } from "../src/bindings.js";

const origin = "https://prism.test";
const INI = "D:\\Games\\segatools.ini";
const machinePermissions = ["read:machines", "write:machines", "write:files"];

let db: Database;
let app: ReturnType<typeof createApp>;
let files: Map<string, Uint8Array>;
let calls: Array<{ channel: string; method: string; params: Record<string, unknown> }>;
let program: string | null;
let online: boolean;
let failWrites: boolean;
let syncs: Array<{ channel: string; method: string; params: Record<string, any> }>;
let syncTask: Record<string, unknown> | null;
let syncError: Record<string, string>;

async function syncNode(channel: string, method: string, params: Record<string, unknown>) {
  syncs.push({ channel, method, params });
  if (syncError[channel]) return { ok: false, error: syncError[channel] };
  if (method === "host.sync.share") {
    return { ok: true, result: { dir: params.dir, addresses: ["192.168.1.20"], port: 50123, key: "one-time-key" } };
  }
  return { ok: true, result: { task: method === "host.sync.status" ? syncTask : { taskId: "syn_1", status: "comparing" } } };
}

/** A Launcher with its files in memory, answering the way host_ops.rs does. */
async function callNode(channel: string, method: string, params: Record<string, unknown>) {
  calls.push({ channel, method, params });
  const fail = (error: string) => ({ ok: false, error });
  const path = String(params.path ?? "");
  switch (method) {
    case "host.fs.read": {
      const bytes = files.get(path);
      return bytes
        ? { ok: true, result: { path, encoding: "base64", content: Buffer.from(bytes).toString("base64"), size: bytes.length } }
        : fail("路径不存在");
    }
    case "host.fs.write":
      if (failWrites) return fail("文件被占用");
      files.set(path, new Uint8Array(Buffer.from(String(params.content), "base64")));
      return { ok: true, result: { path } };
    case "host.fs.copy":
    case "host.fs.rename": {
      const bytes = files.get(String(params.from));
      if (!bytes) return fail("路径不存在");
      if (files.has(String(params.to)) && !params.overwrite) return fail("目标路径已存在");
      files.set(String(params.to), bytes);
      if (method === "host.fs.rename") files.delete(String(params.from));
      return { ok: true, result: {} };
    }
    case "host.fs.delete":
      return { ok: files.delete(path), result: {} };
    case "host.fs.list":
      return { ok: true, result: { path, entries: [...files.keys()].map((name) => ({ name })), truncated: false } };
    case "host.tasks.list":
      return { ok: true, result: { tasks: [], maintenance: false, program } };
    case "host.log.read":
      return { ok: true, result: { content: "INFO start\nERROR crash one\nINFO ok\nerror crash two\n", truncated: false } };
    case "host.fs.mkdir":
      return { ok: true, result: { path, created: true } };
    case "host.update.check":
      return { ok: true, result: { status: "current", version: "0.3.17" } };
    case "host.download.inspect":
      return { ok: true, result: { kind: "https", title: "mod.zip", destDir: params.destDir, files: [{ id: "f1", name: "mod.zip" }] } };
    case "host.download.start":
      return { ok: true, result: { task: { taskId: "dl_1", status: "downloading" } } };
    case "host.download.status":
      return { ok: true, result: { task: { taskId: "dl_1", status: "completed" } } };
    case "host.powershell":
      return { ok: true, result: { stdout: "printed by the script", stderr: "", exitCode: 0, timedOut: false, durationMs: 5 } };
    case "agent.exec":
      return { ok: true, result: { stdout: "nt authority\\system", stderr: "", exitCode: 0, timedOut: false, durationMs: 9 } };
    case "agent.kiosk.get":
      return { ok: true, result: { configured: true, hidden: false, revision: "r".repeat(64), xml: "<x/>", profiles: [] } };
    case "agent.kiosk.apply":
    case "agent.kiosk.create":
      return { ok: true, result: { changed: true, watched: true } };
    case "agent.self.update":
      return { ok: true, result: { status: "updating", version: "0.3.18" } };
    case "host.screenshot":
      return { ok: true, result: { mime: "image/jpeg", data: "/9j/", width: 1080, height: 1920, monitor: null, monitors: [] } };
    default:
      return { ok: true, result: {} };
  }
}

function request(path: string, init: RequestInit = {}) {
  return app.request(origin + path, init, {
    DB: createD1DatabaseFromSqlite(db),
    APP_ORIGIN: origin,
    MACHINE_RELAY: {
      getByName: (channel: string) => ({
        nodeStatus: async () => ({ online, program, version: "0.3.14", session: "s" }),
        pushConfig: async () => ({ delivered: true }),
        callNode: (method: string, params: Record<string, unknown>) =>
          method.startsWith("host.sync.") ? syncNode(channel, method, params) : callNode(channel, method, params),
      }),
    },
  } as unknown as Env);
}

beforeEach(async () => {
  clearRateLimitMemory();
  db = new Database(":memory:");
  for (const sql of [...sqliteSchema, ...platformSchema]) db.run(sql);
  db.run("INSERT INTO users (id) VALUES ('owner')");
  for (const id of ["a", "b"]) {
    db.run("INSERT INTO shops (id,public_id,name,latitude,longitude,created_by) VALUES (?,?,?,0,0,'owner')", [id, id, `Shop ${id}`]);
    db.run("INSERT INTO shop_members (id,shop_id,user_id,role) VALUES (?,?,'owner','owner')", [`member-${id}`, id]);
    db.run("INSERT INTO machines (id,public_id,shop_id,name,kind,enabled) VALUES (?,?,?,'PC','machine',1)", [`pc-${id}`, `pc-${id}`, id]);
    db.run(
      `INSERT INTO shop_nodes(shop_id,id,kind,name,enabled,channel,credential_hash,config_json,created_at,updated_at)
       VALUES (?,?,'launcher','PC',1,?,?,'{}','2026-01-01','2026-01-01')`,
      [id, `ln-${id}`, `chan-${id}`, `hash-${id}`],
    );
    db.run(
      `INSERT INTO device_capabilities(shop_id,device_id,capability,config_json,secret_json,credential_hash,created_at,updated_at)
       VALUES (?,?,'host',?,'{}',NULL,'2026-01-01','2026-01-01')`,
      [id, `pc-${id}`, JSON.stringify({ nodeId: `ln-${id}`, defaultProgram: "ongeki", programs: [{ name: "ongeki", path: "D:\\Games\\start.bat", args: [] }], allowedRoots: ["D:\\Games"] })],
    );
  }
  db.run("INSERT INTO auth_sessions (id,user_id,token_hash,expires_at) VALUES ('session','owner',?,'2099-01-01')", [await sha256("session")]);
  app = createApp();
  files = new Map([[INI, encodeMachineText("; 設定\r\n[io]\r\nenable=0\r\n", "shift_jis")]]);
  calls = [];
  program = "ongeki";
  online = true;
  failWrites = false;
  syncs = [];
  syncTask = null;
  syncError = {};
});
afterEach(() => db.close());

async function connect(permissions?: string[], shop = "a") {
  const json = { method: "POST", headers: { "content-type": "application/json" } };
  const registered = await request("/oauth/mcp/register", { ...json, body: JSON.stringify({ client_name: "Test", redirect_uris: ["http://localhost:1/cb"] }) });
  const { client_id } = (await registered.json()) as { client_id: string };
  const verifier = "v".repeat(43);
  const common = { client_id, redirect_uri: "http://localhost:1/cb", resource: `${origin}/mcp` };
  const cookie = "arcadelink_session=session";
  const page = await (await request("/oauth/mcp/authorize?" + new URLSearchParams({
    ...common, response_type: "code", code_challenge: await sha256(verifier), code_challenge_method: "S256", scope: "prism:read prism:write", state: "s",
  }), { headers: { cookie } })).text();
  const consent = new URLSearchParams({ request: page.match(/name="request" value="([^"]+)"/)![1]!, decision: "allow", shops_submitted: "1", shop });
  if (permissions) {
    consent.set("permissions_submitted", "1");
    for (const permission of permissions) consent.append("perm", permission);
  }
  const headers = { "content-type": "application/x-www-form-urlencoded", cookie };
  const allowed = await request("/oauth/mcp/consent", { method: "POST", headers, body: consent });
  const code = new URL(allowed.headers.get("location")!).searchParams.get("code")!;
  const issued = await request("/oauth/mcp/token", { method: "POST", headers, body: new URLSearchParams({ ...common, grant_type: "authorization_code", code, code_verifier: verifier }) });
  const { access_token } = (await issued.json()) as { access_token: string };
  const rpc = async (method: string, params: unknown) => {
    const response = await request("/mcp", {
      method: "POST",
      headers: { authorization: `Bearer ${access_token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    return ((await response.json()) as { result: any }).result;
  };
  return {
    page,
    tools: async () => ((await rpc("tools/list", {})).tools as { name: string }[]).map((tool) => tool.name),
    read: (name: string, args: object = {}) => rpc("tools/call", { name, arguments: { resourceId: "pc-a", ...args } }),
    write: (name: string, args: object = {}) => rpc("tools/call", { name, arguments: { resourceId: "pc-a", operationId: crypto.randomUUID(), ...args } }),
  };
}

const text = (path: string, encoding = "shift_jis") => new TextDecoder(encoding).decode(files.get(path));

test("file access has to be chosen on the consent page; the other machine tools are preselected", async () => {
  const byDefault = await connect();
  expect(byDefault.page).toMatch(/value="write:machines"[^>]*\bchecked\b/);
  expect(byDefault.page).toContain('value="write:files"');
  expect(byDefault.page).not.toMatch(/value="write:files"[^>]*\bchecked\b/);
  const tools = await byDefault.tools();
  expect(tools).toContain("control_machine");
  expect(tools).not.toContain("read_machine_file");
  expect(tools).not.toContain("edit_machine_file");
  expect(await (await connect(["write:files"])).tools()).toContain("edit_machine_file");
});

test("reads status, log and screenshot", async () => {
  const mcp = await connect(machinePermissions);
  expect((await mcp.read("get_machine_status")).structuredContent).toMatchObject({
    online: true, version: "0.3.14", runningGame: "ongeki", games: ["ongeki"], allowedFolders: ["D:\\Games"], maintenance: false,
  });
  expect((await mcp.read("read_machine_log", { lines: 1, contains: "error" })).structuredContent).toEqual({
    content: "error crash two", matchedLines: 2, truncated: true,
  });
  const shot = await mcp.read("capture_machine_screen");
  expect(shot.content[0]).toEqual({ type: "image", data: "/9j/", mimeType: "image/jpeg" });
  expect(JSON.stringify(shot.structuredContent)).not.toContain("/9j/");
  online = false;
  expect((await mcp.read("get_machine_status")).structuredContent).toMatchObject({ online: false });
});

test("starts, restarts and stops games through the audited host commands", async () => {
  const mcp = await connect(machinePermissions);
  expect((await mcp.write("control_machine", { action: "restart_game" })).structuredContent.data).toEqual({ ok: true, game: "ongeki" });
  expect(calls.at(-1)).toMatchObject({ method: "host.switch", params: { name: "ongeki" } });
  const operationId = crypto.randomUUID();
  await mcp.write("control_machine", { action: "stop_game", operationId });
  const sent = calls.length;
  expect((await mcp.write("control_machine", { action: "stop_game", operationId })).structuredContent.replayed).toBe(true);
  expect(calls.length).toBe(sent);
  const logged = db.query("SELECT * FROM shop_events WHERE shop_id='a'").all().map((row) => JSON.stringify(row));
  expect(logged.some((row) => row.includes("host.stop"))).toBe(true);
  program = null;
  const idle = await mcp.write("control_machine", { action: "restart_game" });
  expect(idle.isError).toBe(true);
  expect(idle.structuredContent.data.error).toContain("没有正在运行的游戏");
});

test("reads, edits and restores a Shift-JIS file with a backup", async () => {
  const mcp = await connect(machinePermissions);
  const original = files.get(INI)!;
  const read = (await mcp.read("read_machine_file", { path: INI, encoding: "shift_jis", startLine: 2, lines: 2 })).structuredContent;
  expect(read).toMatchObject({ content: "[io]\nenable=0", encoding: "shift_jis", lineEnding: "crlf", totalLines: 4, nextLine: 4 });

  const edits = [{ oldText: "[io]\nenable=0", newText: "[io]\nenable=1\nname=音撃" }];
  const guessed = await mcp.write("edit_machine_file", { path: INI, edits });
  expect(guessed.isError).toBe(true);
  expect(guessed.structuredContent.data.error).toContain("encoding");
  expect(files.size).toBe(1);

  const edited = (await mcp.write("edit_machine_file", { path: INI, edits, encoding: "shift_jis" })).structuredContent.data;
  expect(text(INI)).toBe("; 設定\r\n[io]\r\nenable=1\r\nname=音撃\r\n");
  expect(files.get(edited.backupPath)).toEqual(original);

  const missing = await mcp.write("edit_machine_file", { path: INI, encoding: "shift_jis", edits: [{ oldText: "enable=1", newText: "x" }, { oldText: "nope", newText: "y" }] });
  expect(missing.structuredContent.status).toBe(422);
  expect(text(INI)).toContain("enable=1");
  expect(files.size).toBe(2);

  await Bun.sleep(2);
  const restored = await mcp.write("restore_machine_file", { path: INI, backupPath: edited.backupPath });
  expect(restored.isError).not.toBe(true);
  expect(files.get(INI)).toEqual(original);
  expect((await mcp.write("restore_machine_file", { path: INI, backupPath: "D:\\Games\\other.exe" })).isError).toBe(true);
});

test("a failed write reports the backup and leaves the file alone", async () => {
  const mcp = await connect(machinePermissions);
  failWrites = true;
  const result = await mcp.write("edit_machine_file", { path: INI, encoding: "shift_jis", edits: [{ oldText: "enable=0", newText: "enable=1" }] });
  expect(result.isError).toBe(true);
  expect(result.structuredContent.data).toMatchObject({ error: expect.stringContaining("文件被占用"), backupPath: expect.stringContaining(".prism-bak-") });
  expect(text(INI)).toContain("enable=0");
});

test("creates a file but never replaces one, and leaves no temporary file behind", async () => {
  const mcp = await connect(machinePermissions);
  const path = "D:\\Games\\new.bat";
  expect((await mcp.write("create_machine_file", { path, content: "@echo off\r\n" })).isError).not.toBe(true);
  expect(text(path)).toBe("@echo off\r\n");
  const again = await mcp.write("create_machine_file", { path, content: "other" });
  expect(again.isError).toBe(true);
  expect(text(path)).toBe("@echo off\r\n");
  expect([...files.keys()]).toEqual([INI, path]);
});

test("the Launcher's own token and another shop's machines stay out of reach", async () => {
  const mcp = await connect(machinePermissions);
  files.set("C:\\Program Files\\PRiSM\\launcher.json", encodeMachineText('{"token":"secret-token"}', "utf-8"));
  for (const path of ["C:\\Program Files\\PRiSM\\launcher.json", "C:/Program Files/PRiSM/LAUNCHER.JSON", "C:\\x\\agent.json"]) {
    const read = await mcp.read("read_machine_file", { path });
    expect(read.isError).toBe(true);
    expect(JSON.stringify(read)).not.toContain("secret-token");
    expect((await mcp.write("create_machine_file", { path, content: "{}" })).structuredContent.status).toBe(403);
  }
  expect(calls).toEqual([]);
  expect((await mcp.read("get_machine_status", { resourceId: "pc-b" })).isError).toBe(true);
  expect((await mcp.write("control_machine", { resourceId: "pc-b", action: "stop_game" })).structuredContent.status).toBe(404);
  expect(calls).toEqual([]);
});

test("device management permission is required, whatever the authorization says", async () => {
  const mcp = await connect(machinePermissions);
  db.run("UPDATE shop_members SET role='staff', permissions_json='[\"resources.read\",\"resources.operate\"]' WHERE shop_id='a'");
  expect(await mcp.tools()).not.toContain("control_machine");
  expect((await mcp.write("control_machine", { action: "stop_game" })).isError).toBe(true);
  expect(calls).toEqual([]);
});

/** A second machine of shop a. */
function addSource() {
  db.run("INSERT INTO machines (id,public_id,shop_id,name,kind,enabled) VALUES ('pc-src','pc-src','a','样板机','machine',1)");
  db.run(`INSERT INTO shop_nodes(shop_id,id,kind,name,enabled,channel,credential_hash,config_json,created_at,updated_at)
    VALUES ('a','ln-src','launcher','PC',1,'chan-src','hash-src','{}','2026-01-01','2026-01-01')`);
  db.run(`INSERT INTO device_capabilities(shop_id,device_id,capability,config_json,secret_json,credential_hash,created_at,updated_at)
    VALUES ('a','pc-src','host',?,'{}',NULL,'2026-01-01','2026-01-01')`, [JSON.stringify({ nodeId: "ln-src", defaultProgram: null, programs: [] })]);
}
const folders = { sourceResourceId: "pc-src", path: "E:\\ongeki", sourcePath: "D:\\Games\\ongeki" };

test("syncs a folder from another machine without showing or logging the transfer key", async () => {
  addSource();
  const mcp = await connect(machinePermissions);
  const started = await mcp.write("compare_machine_folders", { ...folders, ignore: ["*.log"] });
  expect(started.structuredContent.data).toEqual({ ok: true, taskId: "syn_1" });
  const label = { resourceId: "pc-src", name: "样板机", dir: folders.sourcePath };
  const source = { addresses: ["192.168.1.20"], port: 50123, key: "one-time-key", label };
  expect(syncs[0]).toMatchObject({ channel: "chan-src", method: "host.sync.share", params: { dir: folders.sourcePath } });
  expect(syncs[1]).toMatchObject({ channel: "chan-a", method: "host.sync.compare", params: { dir: folders.path, source, ignore: ["*.log"] } });
  expect(syncs[1]!.params).not.toHaveProperty("keep");

  // Neither an unfinished comparison nor one the Launcher forgot can be applied.
  expect((await mcp.write("apply_machine_sync", { compareTaskId: "syn_1" })).structuredContent.status).toBe(404);
  syncTask = { taskId: "syn_1", op: "compare", status: "comparing", source: label };
  expect((await mcp.write("apply_machine_sync", { compareTaskId: "syn_1" })).isError).toBe(true);
  syncTask = { ...syncTask, status: "completed", entries: [{ path: "Mods/", kind: "new", files: 3 }] };
  expect((await mcp.read("get_machine_sync", { folder: "Mods", offset: 5 })).structuredContent.task).toEqual(syncTask);
  expect(syncs.at(-1)).toMatchObject({ channel: "chan-a", method: "host.sync.status", params: { folder: "Mods", offset: 5, limit: 100 } });

  const applied = await mcp.write("apply_machine_sync", { compareTaskId: "syn_1", overwriteKept: ["segatools.ini"] });
  expect(applied.isError).not.toBe(true);
  expect(syncs.at(-2)).toMatchObject({ channel: "chan-src", method: "host.sync.share" });
  expect(syncs.at(-1)).toMatchObject({
    channel: "chan-a", method: "host.sync.apply",
    params: { taskId: "syn_1", source, exclude: [], overwriteKept: ["segatools.ini"], deleteExtra: [] },
  });
  expect(syncs.at(-1)!.params).not.toHaveProperty("include");
  await mcp.write("restore_machine_sync", { path: folders.path, backupId: "20260101-120000-000" });
  expect(syncs.at(-1)).toMatchObject({ method: "host.sync.restore", params: { dir: folders.path, backupId: "20260101-120000-000" } });
  await mcp.write("cancel_machine_sync", { taskId: "syn_1" });
  expect(syncs.at(-1)).toMatchObject({ method: "host.sync.cancel", params: { taskId: "syn_1" } });

  const logged = JSON.stringify([db.query("SELECT * FROM shop_events").all(), db.query("SELECT * FROM player_operations").all(), started, applied]);
  expect(logged).toContain("host.sync.apply");
  expect(logged).toContain("样板机");
  expect(logged).not.toContain("one-time-key");
  expect(logged).not.toContain("host.sync.status");
});

test("a sync names the machine a problem is on and never crosses shops", async () => {
  addSource();
  const mcp = await connect(machinePermissions);
  syncError = { "chan-src": "Windows 防火墙还没有放行启动器" };
  expect((await mcp.write("compare_machine_folders", folders)).structuredContent.data.error).toBe("源机台「样板机」：Windows 防火墙还没有放行启动器");
  syncError = { "chan-a": "未知操作: host.sync.compare" };
  expect((await mcp.write("compare_machine_folders", folders)).structuredContent.data.error).toContain("「PC」的启动器需要更新到 0.3.15");
  syncs = [];
  syncError = {};
  expect((await mcp.write("compare_machine_folders", { ...folders, sourceResourceId: "pc-b" })).structuredContent.status).toBe(404);
  expect((await mcp.write("compare_machine_folders", { ...folders, sourceResourceId: "pc-a" })).structuredContent.status).toBe(422);
  expect(syncs).toEqual([]);
  // What the machine reports about its source is not taken on trust either.
  syncTask = { taskId: "syn_1", op: "compare", status: "completed", source: { resourceId: "pc-b", dir: "D:\\x" } };
  expect((await mcp.write("apply_machine_sync", { compareTaskId: "syn_1" })).structuredContent.status).toBe(404);
  expect(syncs.map((call) => call.method)).toEqual(["host.sync.status"]);
  expect(await (await connect(["read:machines"])).tools()).not.toContain("get_machine_sync");
});

const everything = [...machinePermissions, "write:shell", "write:kiosk"];
const logged = () =>
  JSON.stringify([db.query("SELECT * FROM shop_events").all(), db.query("SELECT * FROM player_operations").all()]);

/** The kiosk background service of pc-a. */
function addService() {
  db.run(`INSERT INTO shop_nodes(shop_id,id,kind,name,enabled,channel,credential_hash,config_json,created_at,updated_at)
    VALUES ('a','ag_pc-a','agent','PC',1,'chan-ag-a','hash-ag-a','{}','2026-01-01','2026-01-01')`);
}

test("commands and kiosk settings have to be chosen on the consent page too", async () => {
  const byDefault = await connect();
  for (const permission of ["write:shell", "write:kiosk"]) {
    expect(byDefault.page).toContain(`value="${permission}"`);
    expect(byDefault.page).not.toMatch(new RegExp(`value="${permission}"[^>]*\\bchecked\\b`));
  }
  const tools = await byDefault.tools();
  expect(tools).toContain("send_machine_input");
  expect(tools).not.toContain("download_to_machine");
  expect(tools).not.toContain("run_machine_powershell");
  expect(tools).not.toContain("change_machine_kiosk");
  const chosen = await (await connect(everything)).tools();
  for (const name of ["download_to_machine", "run_machine_powershell", "run_machine_system_command", "set_machine_setup", "change_machine_kiosk"]) {
    expect(chosen).toContain(name);
  }
});

test("sends input, looks for an update and shuts the machine down", async () => {
  const mcp = await connect(machinePermissions);
  await mcp.write("send_machine_input", { key: 13, count: 2 });
  expect(calls.at(-1)).toMatchObject({ method: "key.press", params: { key: 13, count: 2 } });
  await mcp.write("send_machine_input", { text: "玩家一号" });
  expect(calls.at(-1)).toMatchObject({ method: "host.text", params: { text: "玩家一号" } });
  const sent = calls.length;
  expect((await mcp.write("send_machine_input", { key: 13, text: "x" })).structuredContent.status).toBe(422);
  expect((await mcp.write("send_machine_input", {})).structuredContent.status).toBe(422);
  expect(calls.length).toBe(sent);
  expect((await mcp.write("check_machine_update")).structuredContent.data).toEqual({ ok: true, status: "current", version: "0.3.17" });
  await mcp.write("control_machine", { action: "shutdown" });
  expect(calls.at(-1)!.method).toBe("host.shutdown");
});

test("manages files and folders, but not the Launcher's own settings", async () => {
  const mcp = await connect(machinePermissions);
  const copy = "D:\\Games\\copy.ini";
  await mcp.write("manage_machine_files", { action: "make_folder", path: "D:\\Games\\Mods" });
  expect(calls.at(-1)).toMatchObject({ method: "host.fs.mkdir", params: { path: "D:\\Games\\Mods", recursive: true } });
  expect((await mcp.write("manage_machine_files", { action: "copy", path: INI, to: copy })).isError).not.toBe(true);
  expect(files.get(copy)).toEqual(files.get(INI));
  expect((await mcp.write("manage_machine_files", { action: "copy", path: INI, to: copy })).isError).toBe(true);
  await mcp.write("manage_machine_files", { action: "rename", path: copy, to: "D:\\Games\\moved.ini" });
  expect([...files.keys()]).toEqual([INI, "D:\\Games\\moved.ini"]);
  await mcp.write("manage_machine_files", { action: "delete", path: "D:\\Games\\moved.ini" });
  expect(calls.at(-1)).toMatchObject({ method: "host.fs.delete", params: { path: "D:\\Games\\moved.ini", recursive: false } });
  expect([...files.keys()]).toEqual([INI]);

  const sent = calls.length;
  expect((await mcp.write("manage_machine_files", { action: "rename", path: INI })).structuredContent.status).toBe(422);
  for (const args of [
    { action: "delete", path: "C:\\PRiSM\\launcher.json" },
    { action: "copy", path: "C:\\PRiSM\\agent.json", to: "D:\\Games\\a.txt" },
    { action: "rename", path: INI, to: "C:\\PRiSM\\launcher.json" },
  ]) {
    expect((await mcp.write("manage_machine_files", args)).structuredContent.status).toBe(403);
  }
  expect(calls.length).toBe(sent);
});

test("downloads and unpacks in the background, and keeps an archive's password to itself", async () => {
  const mcp = await connect(machinePermissions);
  const source = "https://example.com/mod.zip";
  const inspected = (await mcp.write("download_to_machine", { action: "inspect", source, folder: "D:\\Games" })).structuredContent.data;
  expect(inspected).toMatchObject({ ok: true, kind: "https", files: [{ id: "f1", name: "mod.zip" }], filesTotal: 1 });
  const started = await mcp.write("download_to_machine", { action: "start", source, folder: "D:\\Games", conflict: "overwrite", fileIds: ["f1"] });
  expect(started.structuredContent.data).toEqual({ ok: true, task: { taskId: "dl_1", status: "downloading" } });
  expect(calls.at(-1)).toMatchObject({
    method: "host.download.start", params: { source, destDir: "D:\\Games", conflict: "overwrite", fileIds: ["f1"] },
  });
  expect((await mcp.read("get_machine_transfer", { kind: "download", taskId: "dl_1" })).structuredContent).toEqual({
    task: { taskId: "dl_1", status: "completed" },
  });
  expect(calls.at(-1)).toMatchObject({ method: "host.download.status", params: { taskId: "dl_1" } });
  expect((await mcp.write("download_to_machine", { action: "start", source })).structuredContent.status).toBe(422);
  await mcp.write("download_to_machine", { action: "cancel" });
  expect(calls.at(-1)!.method).toBe("host.download.cancel");

  await mcp.write("extract_machine_archive", { action: "extract", path: "D:\\Games\\mod.zip", password: "zip-password", smart: true });
  expect(calls.at(-1)).toMatchObject({
    method: "host.archive.extract", params: { path: "D:\\Games\\mod.zip", conflict: "skip", password: "zip-password", smart: true },
  });
  const placements = [{ packageId: "pkg_0", destDir: "D:\\Games\\ongeki\\option" }];
  await mcp.write("extract_machine_archive", { action: "place", taskId: "ar_1", placements });
  expect(calls.at(-1)).toMatchObject({ method: "host.archive.smartApply", params: { taskId: "ar_1", placements, cleanup: true } });
  expect((await mcp.write("extract_machine_archive", { action: "place", taskId: "ar_1" })).structuredContent.status).toBe(422);
  await mcp.read("get_machine_transfer", { kind: "archive" });
  expect(calls.at(-1)!.method).toBe("host.archive.status");
  await mcp.write("manage_machine_task", { action: "remove", taskId: "dl_1" });
  expect(calls.at(-1)).toMatchObject({ method: "host.tasks.remove", params: { taskId: "dl_1" } });
  expect(logged()).toContain("host.download.start");
  expect(logged()).not.toContain("zip-password");
});

test("a command's output is shown once and not kept", async () => {
  const mcp = await connect(everything);
  const operationId = crypto.randomUUID();
  const args = { script: "Get-Process", folder: "D:\\Games", timeoutSeconds: 30, operationId };
  const ran = (await mcp.write("run_machine_powershell", args)).structuredContent;
  expect(ran.data).toEqual({ ok: true, exitCode: 0, timedOut: false, durationMs: 5, outputKept: false, stdout: "printed by the script", stderr: "" });
  expect(calls.at(-1)).toMatchObject({
    method: "host.powershell", params: { script: "Get-Process", cwd: "D:\\Games", timeoutMs: 30_000, shell: "powershell" },
  });
  const sent = calls.length;
  const again = (await mcp.write("run_machine_powershell", args)).structuredContent;
  expect(again).toMatchObject({ replayed: true, data: { ok: true, exitCode: 0, outputKept: false } });
  expect(again.data).not.toHaveProperty("stdout");
  expect(calls.length).toBe(sent);
  expect(logged()).toContain("host.powershell");
  expect(logged()).not.toContain("printed by the script");
  expect(await (await connect(machinePermissions)).tools()).not.toContain("run_machine_powershell");
});

test("a SYSTEM command needs the owner and the passphrase, which is never written down", async () => {
  addService();
  const mcp = await connect(everything);
  const ran = await mcp.write("run_machine_system_command", { script: "whoami", passphrase: "open sesame 123" });
  expect(ran.structuredContent.data).toMatchObject({ ok: true, exitCode: 0, stdout: "nt authority\\system" });
  expect(calls.at(-1)).toMatchObject({
    channel: "chan-ag-a", method: "agent.exec", params: { script: "whoami", passphrase: "open sesame 123", timeoutMs: 15_000 },
  });
  const kept = logged();
  expect(kept).toContain("host.agent.exec");
  expect(kept).toContain("whoami");
  expect(kept).not.toContain("open sesame");
  expect(kept).not.toContain("nt authority");

  db.run("UPDATE shop_members SET role='staff', permissions_json='[\"resources.read\",\"resources.manage\"]' WHERE shop_id='a'");
  const sent = calls.length;
  const refused = await mcp.write("run_machine_system_command", { script: "whoami", passphrase: "open sesame 123" });
  expect(refused.structuredContent.status).toBe(403);
  expect(calls.length).toBe(sent);
  const tools = await mcp.tools();
  expect(tools).toContain("run_machine_powershell");
  expect(tools).not.toContain("read_machine_kiosk");
  expect(tools).not.toContain("change_machine_kiosk");
  expect((await mcp.read("read_machine_kiosk", { what: "kiosk" })).isError).toBe(true);
  expect(calls.length).toBe(sent);
});

test("reads and changes the games, leaving alone what is not named", async () => {
  const mcp = await connect(everything);
  const game = { name: "ongeki", path: "D:\\Games\\start.bat" };
  expect((await mcp.read("get_machine_setup")).structuredContent).toMatchObject({
    defaultGame: "ongeki", games: [game], allowedFolders: ["D:\\Games"], updateSource: null,
  });
  const chuni = { name: "chuni", path: "E:\\chuni\\start.bat", title: "中二" };
  const saved = await mcp.write("set_machine_setup", { games: [game, chuni] });
  expect(saved.isError).not.toBe(true);
  const stored = () => JSON.parse(
    db.query<{ config_json: string }, []>("SELECT config_json FROM device_capabilities WHERE device_id='pc-a' AND capability='host'").get()!.config_json,
  );
  expect(stored()).toMatchObject({ defaultProgram: "ongeki", programs: [game, chuni], allowedRoots: ["D:\\Games"] });
  await mcp.write("set_machine_setup", { allowedFolders: ["D:\\Games", "E:\\chuni"], updateSource: { mode: "github" } });
  expect(stored()).toMatchObject({
    defaultProgram: "ongeki", programs: [game, chuni], allowedRoots: ["D:\\Games", "E:\\chuni"], updateSource: { mode: "github" },
  });
  expect((await mcp.write("set_machine_setup", {})).structuredContent.status).toBe(422);
  expect((await mcp.write("set_machine_setup", { defaultGame: "nope" })).isError).toBe(true);
  expect(stored().defaultProgram).toBe("ongeki");

  await mcp.write("install_machine_update", { url: "https://example.com/prism-launcher.exe", sha256: "a".repeat(64) });
  expect(calls.at(-1)).toMatchObject({ method: "host.update.apply", params: { url: "https://example.com/prism-launcher.exe", sha256: "a".repeat(64) } });
  expect((await mcp.write("install_machine_update", {})).isError).toBe(true);
});

test("reads and changes the kiosk, the popups and the service through the background service", async () => {
  addService();
  const mcp = await connect(everything);
  const revision = "r".repeat(64);
  expect((await mcp.read("read_machine_kiosk", { what: "kiosk" })).structuredContent).toMatchObject({ configured: true, revision });
  for (const [what, method] of [["blocked_programs", "agent.kiosk.blocked"], ["accounts", "agent.kiosk.accounts"], ["popups", "agent.quiet.get"], ["service", "agent.self.get"]]) {
    await mcp.read("read_machine_kiosk", { what });
    expect(calls.at(-1)).toMatchObject({ channel: "chan-ag-a", method });
  }
  const sent = calls.length;
  expect((await mcp.write("change_machine_kiosk", { action: "edit_programs", add: ["D:\\Games\\new.exe"] })).structuredContent.status).toBe(422);
  expect((await mcp.write("change_machine_kiosk", { action: "edit_programs", revision })).structuredContent.status).toBe(422);
  expect(calls.length).toBe(sent);

  const edited = await mcp.write("change_machine_kiosk", { action: "edit_programs", revision, add: ["D:\\Games\\new.exe"] });
  expect(edited.structuredContent.data).toEqual({ ok: true, changed: true, watched: true });
  expect(calls.at(-1)).toMatchObject({ method: "agent.kiosk.apply", params: { revision, add: ["D:\\Games\\new.exe"], remove: [] } });
  await mcp.write("change_machine_kiosk", { action: "replace_xml", revision, xml: "<AssignedAccessConfiguration/>" });
  expect(calls.at(-1)).toMatchObject({ method: "agent.kiosk.apply", params: { revision, xml: "<AssignedAccessConfiguration/>" } });
  await mcp.write("change_machine_kiosk", { action: "create", revision, apps: ["D:\\Games\\a.exe"] });
  expect(calls.at(-1)).toMatchObject({ method: "agent.kiosk.create", params: { revision, account: null, apps: ["D:\\Games\\a.exe"], overwrite: false } });
  await mcp.write("change_machine_kiosk", { action: "relocate_launcher", revision });
  expect(calls.at(-1)).toMatchObject({ method: "agent.kiosk.apply", params: { revision, relocateLauncher: true } });
  await mcp.write("change_machine_kiosk", { action: "restore" });
  expect(calls.at(-1)!.method).toBe("agent.kiosk.restore");

  await mcp.write("set_machine_popups", { items: { firewall: false, crash: true } });
  expect(calls.at(-1)).toMatchObject({ method: "agent.quiet.set", params: { items: { firewall: false, crash: true } } });
  expect((await mcp.write("update_machine_service")).structuredContent.data).toEqual({ ok: true, status: "updating", version: "0.3.18" });
  expect(logged()).not.toContain("AssignedAccessConfiguration");

  db.run("DELETE FROM shop_nodes WHERE id='ag_pc-a'");
  expect((await mcp.read("read_machine_kiosk", { what: "service" })).isError).toBe(true);
});
