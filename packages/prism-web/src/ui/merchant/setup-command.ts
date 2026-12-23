import type { HostInstall } from "../../api";

/**
 * The one line that sets a machine up: the platform's script downloads the installer and starts it.
 * `$PrismAgent` is set even when empty, so one left over from an earlier paste is never used.
 */
export function setupCommand({ wsUrl, launcherToken, agentToken }: HostInstall): string {
  const script = wsUrl.replace(/^ws/i, "http").replace(/\/node\/ws$/, "/node/setup.ps1");
  return `$PrismLauncher='${launcherToken}'; $PrismAgent='${agentToken ?? ""}'; irm ${script} | iex`;
}
