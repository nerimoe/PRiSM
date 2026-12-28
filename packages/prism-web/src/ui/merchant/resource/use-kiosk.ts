import { useCallback, useEffect, useState } from "react";
import { Api, type AgentCommandInput, type AgentStatus, type HostProgram, type KioskBlocked, type KioskState } from "../../../api";
import { useI18n } from "../../../i18n";
import { isAllowed, missingPrograms } from "../kiosk-programs";
import { staffMessage } from "../shared";

const folderOf = (path: string) => path.trim().replace(/\//g, "\\").toLowerCase().replace(/[^\\]*$/, "");

/** What Windows kiosk mode allows on this machine, shared by the kiosk item and every game. Owners only. */
export function useKiosk(machineId: string, enabled: boolean) {
  const { t } = useI18n();
  const [status, setStatus] = useState<AgentStatus | null>(null);
  const [kiosk, setKiosk] = useState<KioskState | null>(null);
  const [blocked, setBlocked] = useState<KioskBlocked[]>([]);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  /** Written here just now; the machine only keeps track of changes it can check after a restart. */
  const [written, setWritten] = useState(false);

  const send = useCallback(async <T,>(command: AgentCommandInput) => (await Api.agentCommand<T>(machineId, command)).result, [machineId]);

  const run = async <T,>(label: string, work: () => Promise<T>): Promise<T | null> => {
    setBusy(label);
    setError("");
    setMessage("");
    try {
      return await work();
    } catch (caught) {
      setError(caught instanceof Error ? staffMessage(caught) : t("指令执行失败"));
      return null;
    } finally {
      setBusy("");
    }
  };

  const load = useCallback(async () => {
    setBusy("load");
    setError("");
    try {
      const next = await Api.agentStatus(machineId);
      setStatus(next);
      if (!next.online) return;
      const state = await send<KioskState>({ action: "kiosk.get" });
      setKiosk(state);
      if (state.profiles.some((profile) => profile.kind === "allowed_apps"))
        setBlocked((await send<{ items: KioskBlocked[] }>({ action: "kiosk.blocked" }).catch(() => ({ items: [] }))).items);
    } catch (caught) {
      setError(caught instanceof Error ? staffMessage(caught) : t("读取失败"));
    } finally {
      setBusy("");
    }
  }, [machineId, send, t]);

  useEffect(() => {
    setStatus(null);
    setKiosk(null);
    setBlocked([]);
    setWritten(false);
    if (enabled) void load();
  }, [enabled, load]);

  async function change(label: string, command: AgentCommandInput): Promise<boolean> {
    const done = await run(label, async () => {
      const result = await send<{ changed: boolean; watched?: boolean }>(command);
      setKiosk(await send<KioskState>({ action: "kiosk.get" }));
      return result;
    });
    if (!done) return false;
    if (done.changed) setWritten(true);
    else setMessage(t("配置没有变化"));
    return true;
  }

  const profile = kiosk?.profiles.find((one) => one.kind === "allowed_apps") ?? null;
  const edit = (add: string[], remove: string[] = []) => kiosk && profile
    ? change("edit", { action: "kiosk.edit", revision: kiosk.revision, profileId: profile.id, add, remove })
    : Promise.resolve(false);

  /** What a game needs that is not allowed yet, what it started that was stopped, and what of its folder is allowed. */
  const ofGame = (game: Pick<HostProgram, "path">) => {
    const folder = folderOf(game.path);
    const inFolder = (path: string) => folder.length > 3 && path.toLowerCase().startsWith(folder);
    return {
      missing: profile ? missingPrograms(profile, [game]) : [],
      blocked: profile ? blocked.filter((one) => inFolder(one.path) && !isAllowed(profile, one.path)) : [],
      allowed: profile?.apps.filter((one) => inFolder(one.resolved)).map((one) => one.resolved) ?? [],
    };
  };

  return {
    status, setStatus, kiosk, setKiosk, profile, blocked, busy, error, message, setMessage,
    pending: !!kiosk?.pending || written, setWritten, run, load, change, edit, ofGame,
  };
}
export type Kiosk = ReturnType<typeof useKiosk>;
