import type { HostProgram, KioskProfile } from "../../api";

const CMD = "C:\\Windows\\System32\\cmd.exe";

const pathKey = (path: string) => path.trim().replace(/\//g, "\\").toLowerCase();

export function isAllowed(profile: KioskProfile, path: string): boolean {
  return profile.apps.some((app) => pathKey(app.resolved) === pathKey(path));
}

/**
 * Executables the Launcher's programs need that this kiosk profile would block.
 * A batch file itself is not an executable: Windows checks `cmd.exe`, and what the
 * script starts is only known once it is blocked or added by hand.
 */
export function missingPrograms(profile: KioskProfile, programs: readonly Pick<HostProgram, "path">[]): string[] {
  const needed = programs.map(({ path }) => (/\.(bat|cmd)$/i.test(path.trim()) ? CMD : path.trim().replace(/\//g, "\\")));
  const seen = new Set<string>();
  return needed.filter((path) => {
    if (!/\.exe$/i.test(path) || isAllowed(profile, path) || seen.has(pathKey(path))) return false;
    seen.add(pathKey(path));
    return true;
  });
}
