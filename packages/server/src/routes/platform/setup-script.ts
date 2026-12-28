import { Hono, type Context } from "hono";
import type { AppBindings } from "../../bindings.js";
import { nodeWsUrl } from "./merchant-nodes.js";
import { copyBinaryHeaders, defaultCache, putInCache, releaseAssetUrl, type FetchLike } from "./launcher-updates.js";

/** What `irm …/node/setup.ps1 | iex` runs. Tokens stay in the caller's variables, so no URL ever carries one. */
export function setupScript(wsUrl: string): string {
  const quoted = (text: string) => `'${text.replace(/'/g, "''")}'`;
  const download = wsUrl.replace(/^ws/i, "http").replace(/\/node\/ws$/, "/node/setup/prism-setup.exe");
  return `& {
  $ErrorActionPreference = 'Stop'
  if ($env:PROCESSOR_ARCHITECTURE -ne 'AMD64') { Write-Host 'PRiSM 需要 64 位 Windows 和 64 位 PowerShell' -ForegroundColor Red; return }
  $exe = Join-Path ([IO.Path]::GetTempPath()) ('prism-setup-' + [guid]::NewGuid().ToString('N') + '.exe')
  Write-Host '正在下载 PRiSM 安装程序…'
  # curl.exe ships with Windows and, unlike Invoke-WebRequest, fails on a cut-off download.
  & "$env:SystemRoot\\System32\\curl.exe" --fail --location --retry 3 --progress-bar --output $exe ${quoted(download)}
  if ($LASTEXITCODE -ne 0) { Write-Host '下载安装程序失败，请检查机台网络后重新执行' -ForegroundColor Red; return }
  $options = @('--url', ${quoted(wsUrl)})
  if ($PrismLauncher) { $options += '--launcher-token', $PrismLauncher }
  if ($PrismAgent) { $options += '--kiosk', '--agent-token', $PrismAgent } else { $options += '--normal' }
  & $exe @options
}
`;
}

/** Public: the script holds no secret and the installer is a public release file. */
export function createSetupScriptRouter(fetchImpl: FetchLike = fetch): Hono<AppBindings> {
  const router = new Hono<AppBindings>();

  router.get("/setup.ps1", (c) => c.body(setupScript(nodeWsUrl(c as Context<AppBindings>)), 200, {
    // Windows PowerShell decodes by this charset.
    "Content-Type": "text/plain; charset=utf-8",
    "Cache-Control": "no-store",
  }));

  router.get("/setup/prism-setup.exe", async (c) => {
    const upstreamUrl = releaseAssetUrl(c.env, "launcher-updates", "prism-setup.exe");
    const cache = defaultCache();
    const key = new Request(`https://launcher-updates.internal/setup?u=${encodeURIComponent(upstreamUrl)}`);
    const cached = await cache?.match(key).catch(() => undefined);
    if (cached?.ok) return new Response(cached.body, { headers: copyBinaryHeaders(cached.headers, 200) });

    const upstream = await fetchImpl(upstreamUrl, { redirect: "follow", headers: { "User-Agent": "PRiSM-Platform-Relay/1.0" } })
      .catch(() => null);
    if (!upstream?.ok || !upstream.body) return c.json({ error: "installer is not available" }, 502);
    const headers = copyBinaryHeaders(upstream.headers, 200);
    // Short: the same address serves the next release.
    if (cache) {
      const kept = new Headers(headers);
      kept.set("Cache-Control", "public, max-age=300");
      putInCache(c, key, new Response(upstream.clone().body, { headers: kept }));
    }
    return new Response(upstream.body, { headers });
  });

  return router;
}

export const setupScriptRouter = createSetupScriptRouter();
