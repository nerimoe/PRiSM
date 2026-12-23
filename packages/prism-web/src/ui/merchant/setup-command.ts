import type { HostInstall } from "../../api";

/** The installer for the newest Launcher release. */
export const SETUP_URL = "https://github.com/nerimoe/PRiSM/releases/download/launcher-updates/prism-setup.exe";

/** The one command that sets a machine up. Without a Launcher token the installer keeps the configuration it finds. */
export function setupCommand({ wsUrl, launcherToken, agentToken }: HostInstall): string {
  return [
    ".\\prism-setup.exe",
    agentToken ? "--kiosk" : "--normal",
    `--url "${wsUrl}"`,
    ...(launcherToken ? [`--launcher-token "${launcherToken}"`] : []),
    ...(agentToken ? [`--agent-token "${agentToken}"`] : []),
  ].join(" ");
}
