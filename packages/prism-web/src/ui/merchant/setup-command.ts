/** The installer for the newest Launcher release. */
export const SETUP_URL = "https://github.com/nerimoe/PRiSM/releases/download/launcher-updates/prism-setup.exe";

/** A kiosk machine keeps the Launcher token it has; only the background service needs one. */
export const kioskSetupCommand = (url: string, agentToken: string) =>
  `.\\prism-setup.exe --kiosk --url "${url}" --agent-token "${agentToken}"`;

export const launcherSetupCommand = (url: string, launcherToken: string) =>
  `.\\prism-setup.exe --url "${url}" --launcher-token "${launcherToken}"`;
