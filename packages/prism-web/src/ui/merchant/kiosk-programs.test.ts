import { expect, test } from "bun:test";
import type { KioskProfile } from "../../api";
import { missingPrograms } from "./kiosk-programs";

const profile: KioskProfile = {
  id: "a",
  kind: "allowed_apps",
  apps: [{ path: "%ProgramFiles%\\G\\one.exe", resolved: "C:\\Program Files\\G\\one.exe", autoLaunch: false }],
};

test("lists each blocked executable once, and cmd.exe for batch files", () => {
  expect(missingPrograms(profile, [
    { path: "c:/program files/g/ONE.exe" },
    { path: "D:\\Games\\two.exe" },
    { path: "d:\\games\\TWO.exe" },
    { path: "D:\\Games\\start.bat" },
    { path: "D:\\Games\\other.cmd" },
  ])).toEqual(["D:\\Games\\two.exe", "C:\\Windows\\System32\\cmd.exe"]);
});
