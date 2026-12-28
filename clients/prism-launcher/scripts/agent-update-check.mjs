// Runs the Agent as a real LocalSystem service and lets it update itself: once to a version that
// works, once to one that never reaches the platform. Installs a service and writes to Program
// Files and the registry, so it only runs on a disposable CI machine.
//   node agent-update-check.mjs <old.exe> <old version> <good.exe> <good version> <bad.exe> <bad version>
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

if (process.env.GITHUB_ACTIONS !== "true") throw new Error("Only for a disposable CI machine");
const [oldExe, oldVersion, goodExe, goodVersion, badExe, badVersion] = process.argv.slice(2);
const dir = "C:\\Program Files\\PRiSM\\Agent";
const data = join(dir, "data");
const service = "PRiSMAgent";
const manifestScript = join(dirname(fileURLToPath(import.meta.url)), "update-manifest.mjs");
const run = (tool, ...args) => execFileSync(tool, args, { encoding: "utf8" });
const powershell = (script) => run("powershell.exe", "-NoProfile", "-Command", script).trim();
const sha = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");
const wait = (ms) => new Promise((done) => setTimeout(done, ms));

let offered = null;
let refusing = false;
let connected = null;
const server = createServer((request, response) => {
  if (request.headers.authorization !== "Bearer test-token") return response.writeHead(401).end();
  if (request.url === "/node/launcher/agent.json" && offered) return response.end(offered.manifest);
  if (request.url === "/agent.exe" && offered) return response.end(readFileSync(offered.exe));
  response.writeHead(404).end();
});
server.on("upgrade", (request, socket) => {
  socket.on("error", () => {});
  if (refusing) return socket.end("HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
  const accept = createHash("sha1").update(`${request.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  connected = socket;
  socket.on("data", () => {});
  socket.on("close", () => { if (connected === socket) connected = null; });
});
await new Promise((done) => server.listen(0, "127.0.0.1", done));
const origin = `127.0.0.1:${server.address().port}`;

function offer(exe, version) {
  offered = { exe, manifest: run(process.execPath, manifestScript, "manifest", "prism-agent", version, exe, `http://${origin}/agent.exe`) };
}
const installed = join(dir, "prism-agent.exe");
const record = join(data, "update.json");
const history = () => JSON.parse(readFileSync(join(data, "update-history.json"), "utf8"));
const serviceProcess = () => powershell(`$s = Get-CimInstance Win32_Service -Filter "Name='${service}'"; $p = Get-CimInstance Win32_Process -Filter "ProcessId=$($s.ProcessId)"; "$($s.State) $($s.StartName) $($p.ExecutablePath)"`);
const hasTask = () => powershell("[bool](Get-ScheduledTask -TaskName 'PRiSM Agent Update' -ErrorAction SilentlyContinue)") === "True";

async function until(what, seconds, check) {
  const deadline = Date.now() + seconds * 1000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out: ${what}`);
    await wait(250);
  }
  console.log(`ok: ${what}`);
}
function same(actual, expected, what) {
  if (actual !== expected) throw new Error(`${what}: ${actual} instead of ${expected}`);
  console.log(`ok: ${what}`);
}

try {
  mkdirSync(data, { recursive: true });
  copyFileSync(oldExe, installed);
  writeFileSync(join(data, "agent.json"), JSON.stringify({ url: `ws://${origin}/node/ws`, token: "test-token" }));
  run("sc.exe", "create", service, "binPath=", `"${installed}" service`, "start=", "auto");
  run("sc.exe", "failure", service, "reset=", "86400", "actions=", "restart/5000/restart/30000/restart/60000");
  run("sc.exe", "failureflag", service, "1");
  run("sc.exe", "start", service);
  await until(`${oldVersion} connects`, 30, () => connected);

  offer(goodExe, goodVersion);
  await until(`${goodVersion} is put in place`, 60, () => existsSync(installed) && sha(installed) === sha(goodExe));
  await until("and confirmed", 40, () => existsSync(join(data, "update-history.json")) && !existsSync(record) && !hasTask());
  same(history().updatedFrom, oldVersion, "the history names the version before");
  same(serviceProcess(), `Running LocalSystem ${installed}`, "the service runs from its usual place");
  same(!!connected, true, "and is connected");

  offer(badExe, badVersion);
  await until("the next version is tried", 60, () => existsSync(installed) && sha(installed) === sha(badExe));
  refusing = true;
  connected?.destroy();
  same(hasTask(), true, "a task would continue after losing power");
  await until(`${goodVersion} is put back`, 90, () => existsSync(installed) && sha(installed) === sha(goodExe));
  refusing = false;
  await until("and connects again", 60, () => connected && !existsSync(record) && !hasTask());
  same(history().failure.version, badVersion, "the failure is remembered");
  same(serviceProcess(), `Running LocalSystem ${installed}`, "the service runs from its usual place");
} catch (error) {
  for (const name of existsSync(data) ? readdirSync(data).filter((name) => /\.log$|^update/.test(name)) : []) {
    console.log(`--- ${name}\n${readFileSync(join(data, name), "utf8")}`);
  }
  throw error;
} finally {
  try { console.log(run(installed, "uninstall")); } catch (error) { console.log(String(error)); }
  server.close();
  server.closeAllConnections();
  connected?.destroy();
}
process.exit(0);
