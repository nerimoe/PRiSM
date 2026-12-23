import { expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSetupScriptRouter } from "../src/routes/platform/setup-script.js";

const env = { APP_ORIGIN: "https://prism.test" } as any;

it("serves a script for this platform and relays the released installer", async () => {
  const asked: string[] = [];
  const router = createSetupScriptRouter(async (url) => {
    asked.push(String(url));
    return new Response("MZ-installer", { headers: { "content-length": "12" } });
  });
  const script = await router.request("/setup.ps1", {}, env);
  expect(script.headers.get("content-type")).toBe("text/plain; charset=utf-8");
  const text = await script.text();
  expect(text).toContain("'https://prism.test/node/setup/prism-setup.exe'");
  expect(text).toContain("'wss://prism.test/node/ws'");
  const exe = await router.request("/setup/prism-setup.exe", {}, env);
  expect(await exe.text()).toBe("MZ-installer");
  expect(asked).toEqual(["https://github.com/nerimoe/PRiSM/releases/download/launcher-updates/prism-setup.exe"]);

  const missing = createSetupScriptRouter(async () => new Response("no", { status: 404 }));
  expect((await missing.request("/setup/prism-setup.exe", {}, env)).status).toBe(502);
});

// The real pipeline, with a program that prints its arguments in place of the installer.
it.skipIf(process.platform !== "win32")("runs through irm | iex in Windows PowerShell", async () => {
  const windows = process.env.SystemRoot ?? "C:\\Windows";
  const dir = mkdtempSync(join(tmpdir(), "prism-setup-script-"));
  let router: ReturnType<typeof createSetupScriptRouter>;
  const server = Bun.serve({ port: 0, fetch: (request) => {
    const url = new URL(request.url);
    return router.request(url.pathname.replace(/^\/node/, ""), {}, { APP_ORIGIN: url.origin } as any);
  } });
  try {
    const source = join(dir, "echo.cs");
    const exe = join(dir, "echo.exe");
    writeFileSync(source, "class P { static void Main(string[] a) { System.Console.WriteLine(\"ARGS \" + string.Join(\"|\", a)); } }");
    expect(Bun.spawnSync([join(windows, "Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe"), "/nologo", `/out:${exe}`, source]).exitCode).toBe(0);
    router = createSetupScriptRouter(async () => new Response(readFileSync(exe)));
    const run = async (variables: string) => {
      // Pasted into an open console, as on a machine.
      const child = Bun.spawn([join(windows, "System32\\WindowsPowerShell\\v1.0\\powershell.exe"), "-NoProfile"], {
        stdin: "pipe", stdout: "pipe", stderr: "ignore", env: { ...process.env, TEMP: dir, TMP: dir },
      });
      child.stdin.write(`${variables}; irm http://127.0.0.1:${server.port}/node/setup.ps1 | iex\r\nexit\r\n`);
      child.stdin.end();
      return (await new Response(child.stdout).text()).split(/\r?\n/).find((line) => line.startsWith("ARGS "));
    };
    const url = `ws://127.0.0.1:${server.port}/node/ws`;
    expect(await run("$PrismLauncher='ln'; $PrismAgent='ag'")).toBe(`ARGS --url|${url}|--launcher-token|ln|--kiosk|--agent-token|ag`);
    expect(await run("$PrismLauncher=''; $PrismAgent=''")).toBe(`ARGS --url|${url}|--normal`);
  } finally {
    server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);
