import { useCallback, useEffect, useRef, useState } from "react";
import { Check, Download, LoaderCircle, Lock, Monitor } from "lucide-react";
import { Api, type HostInstall, type HostProgram, type HostStatus, type KioskAccount, type KioskState } from "../../api";
import { useI18n } from "../../i18n";
import { CopyButton } from "./CopyButton";
import { missingPrograms } from "./kiosk-programs";
import { SETUP_URL, setupCommand } from "./setup-command";
import { button, buttonQuiet, input, primary, useMerchant } from "./shared";

export type InstallStep = "choose" | "run" | "kiosk" | "restart" | "done";

const POLL_MS = 3000;

/**
 * Sets a machine up from nothing to running, or adds to one that already runs.
 * The Launcher and the kiosk background service are installed together; which of
 * them does what is not something the person installing has to know.
 */
export function HostInstallWizard({ machineId, machineName, hasLauncherToken, status, programs, start, disabled, onClose, onChanged }: {
  machineId: string;
  machineName: string;
  /** Someone issued this machine's Launcher a token before, so it may be installed already. */
  hasLauncherToken: boolean;
  status: HostStatus | null;
  programs: readonly HostProgram[];
  start: { step: "choose" | "kiosk"; kiosk: boolean | null };
  disabled: boolean;
  /** Missing when there is nothing to go back to. */
  onClose?: () => void;
  onChanged: () => void;
}) {
  const { t } = useI18n();
  const { isOwner } = useMerchant();
  const [step, setStep] = useState<InstallStep>(start.step);
  const [kiosk, setKiosk] = useState<boolean | null>(start.step === "kiosk" ? true : start.kiosk);
  /** Whether the machine still has its Launcher configuration; asked only when that is not certain. */
  const [keep, setKeep] = useState<boolean | null>(!hasLauncherToken ? false : status?.online ? true : null);
  const [install, setInstall] = useState<HostInstall | null>(null);
  const [state, setState] = useState<KioskState | null>(null);
  const [accounts, setAccounts] = useState<KioskAccount[]>([]);
  /** Empty for the account Windows creates and signs in itself. */
  const [account, setAccount] = useState("");
  /** Agreed to replace a kiosk that cannot be read, and so cannot be restored. */
  const [replace, setReplace] = useState(false);
  const [skipped, setSkipped] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  /** Connections from before the step being waited on: only a new one shows that it happened. */
  const before = useRef<{ launcher: string | null; service: string | null; rollback: number | null }>({ launcher: null, service: null, rollback: null });

  const changed = useRef(onChanged);
  changed.current = onChanged;

  async function attempt(work: () => Promise<void>) {
    setBusy(true);
    setError("");
    try {
      await work();
    } catch (e) {
      setError(e instanceof Error ? e.message : t("指令执行失败"));
    } finally {
      setBusy(false);
    }
  }

  const remember = async () => {
    const now = await Api.hostStatus(machineId);
    before.current = { ...before.current, launcher: now.connection ?? null, service: now.service?.connection ?? null };
  };

  const loadKiosk = useCallback(async () => {
    const [next, found] = await Promise.all([
      Api.agentCommand<KioskState>(machineId, { action: "kiosk.get" }),
      Api.agentCommand<{ items: KioskAccount[] }>(machineId, { action: "kiosk.accounts" }),
    ]);
    setState(next.result);
    setAccounts(found.result.items);
    setAccount(found.result.items.find((one) => one.autoLogon)?.name ?? "");
  }, [machineId]);

  useEffect(() => {
    if (step !== "kiosk") return;
    setState(null);
    loadKiosk().catch((e) => setError(e instanceof Error ? e.message : String(e)));
  }, [loadKiosk, step]);

  useEffect(() => {
    if (step !== "run" && step !== "restart") return;
    let current = true;
    let checked: string | null = null;
    const look = async () => {
      const now = await Api.hostStatus(machineId).catch(() => null);
      if (!current || !now) return;
      const launcherBack = now.online && now.connection !== before.current.launcher;
      const service = now.service?.online ? now.service.connection ?? null : null;
      const serviceBack = !!now.service?.online && service !== before.current.service;
      if (step === "run") {
        if (kiosk ? serviceBack : launcherBack) {
          changed.current();
          setStep(kiosk ? "kiosk" : "done");
        }
        return;
      }
      if (launcherBack && serviceBack) {
        changed.current();
        setStep("done");
        return;
      }
      setNote(serviceBack ? "机台已重启，正在等待登录和 Launcher 启动" : "");
      // The service restarts the machine once more when it undoes a configuration, so each connection is asked once.
      if (serviceBack && service !== checked) {
        checked = service;
        const undone = await Api.agentCommand<KioskState>(machineId, { action: "kiosk.get" }).catch(() => null);
        if (current && undone?.result.lastRollback && undone.result.lastRollback.at !== before.current.rollback) {
          setError(t("重启后 Launcher 没有启动，已自动恢复原来的 kiosk 配置。请检查所选账号和程序后重试。"));
          setStep("kiosk");
        }
      }
    };
    const timer = setInterval(() => void look(), POLL_MS);
    void look();
    return () => {
      current = false;
      clearInterval(timer);
    };
  }, [kiosk, machineId, step, t]);

  const issue = () => attempt(async () => {
    await remember();
    setInstall(await Api.hostInstall(machineId, { kiosk: kiosk === true, reissueLauncher: hasLauncherToken && keep === false }));
    setStep("run");
  });

  const profile = state?.profiles.find((one) => one.kind === "allowed_apps") ?? null;
  const missing = missingPrograms(profile ?? { id: "", kind: "allowed_apps", apps: [] }, programs);
  const chosen = missing.filter((path) => !skipped.includes(path));
  const changes = !profile || !!state?.launcherMoved || chosen.length > 0 || !!state?.pending;

  const apply = () => attempt(async () => {
    if (!state) return;
    if (!profile) {
      await Api.agentCommand(machineId, { action: "kiosk.create", revision: state.revision, account: account || null, apps: chosen, ...(state.hidden ? { overwrite: true } : {}) });
    } else {
      let { revision } = state;
      if (state.launcherMoved) {
        await Api.agentCommand(machineId, { action: "kiosk.relocate", revision });
        ({ revision } = (await Api.agentCommand<KioskState>(machineId, { action: "kiosk.get" })).result);
      }
      if (chosen.length) await Api.agentCommand(machineId, { action: "kiosk.edit", revision, profileId: profile.id, add: chosen });
    }
    before.current.rollback = state.lastRollback?.at ?? null;
    await remember();
    await Api.hostCommand(machineId, { action: "reboot" });
    setNote("");
    setStep("restart");
  });

  const steps: { id: InstallStep; label: string }[] = [
    { id: "choose", label: "机台类型" },
    { id: "run", label: "在机台上安装" },
    ...(kiosk === false ? [] : [{ id: "kiosk" as const, label: "设置 kiosk" }, { id: "restart" as const, label: "重启生效" }]),
  ];
  const at = step === "done" ? steps.length : steps.findIndex((one) => one.id === step);
  const command = install ? setupCommand(install) : "";
  const waiting = (text: string) => (
    <p role="status" className="flex items-center gap-2 text-sm text-ink/70">
      <LoaderCircle size={15} className="shrink-0 animate-spin" aria-hidden="true" />
      {t(text)}
    </p>
  );
  const option = (value: boolean, Icon: typeof Monitor, title: string, text: string, locked = false) => (
    <button
      type="button"
      aria-pressed={kiosk === value}
      disabled={disabled || busy || locked}
      onClick={() => setKiosk(value)}
      className={`focus-ring grid content-start gap-1.5 rounded-xl border p-4 text-left transition-colors disabled:opacity-50 ${
        kiosk === value ? "border-[var(--admin-accent,rgb(var(--color-mint)))] bg-ink/[0.03]" : "border-ink/10 hover:bg-ink/[0.02]"
      }`}
    >
      <span className="flex items-center gap-2 text-sm font-semibold"><Icon size={16} aria-hidden="true" />{t(title)}</span>
      <span className="text-xs leading-relaxed text-ink/60">{t(locked ? "需要店铺负责人来安装" : text)}</span>
    </button>
  );

  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 className="text-sm font-semibold">{t("安装到「{name}」", { name: machineName })}</h4>
        {onClose && step !== "done" && (
          <button type="button" className={`${buttonQuiet} min-h-8 text-xs`} onClick={onClose}>{t("退出安装")}</button>
        )}
      </div>
      <ol className="flex flex-wrap gap-x-5 gap-y-2 text-xs">
        {steps.map((one, index) => (
          <li key={one.id} aria-current={index === at ? "step" : undefined} className={`flex items-center gap-1.5 ${index === at ? "font-semibold text-ink" : "text-ink/45"}`}>
            <span className={`grid size-5 place-items-center rounded-full text-[11px] ${index < at ? "bg-mint/20" : index === at ? "bg-ink text-panel" : "bg-ink/10"}`}>
              {index < at ? <Check size={12} aria-hidden="true" /> : index + 1}
            </span>
            {t(one.label)}
          </li>
        ))}
      </ol>

      {error && <p role="alert" className="rounded-lg bg-coral/10 px-3 py-2 text-xs text-coral">{error}</p>}

      {step === "choose" && (
        <>
          <div className="grid gap-3 sm:grid-cols-2">
            {option(false, Monitor, "普通机台", "Windows 桌面照常使用。登录后自动运行启动器。")}
            {option(true, Lock, "kiosk 机台", "玩家只能使用允许的程序，插上键盘鼠标也打不开别的。允许哪些程序在网页上管理。", !isOwner)}
          </div>
          {hasLauncherToken && kiosk !== null && !status?.online && (
            <fieldset className="grid gap-2 text-sm">
              <legend className="mb-1 text-xs text-ink/60">{t("这台机器以前装过启动器吗？")}</legend>
              <label className="flex items-center gap-2"><input type="radio" name="keep" checked={keep === true} onChange={() => setKeep(true)} />{t("装过，沿用原来的设置")}</label>
              <label className="flex items-center gap-2"><input type="radio" name="keep" checked={keep === false} onChange={() => setKeep(false)} />{t("没有，或已经重装过系统")}</label>
            </fieldset>
          )}
          <button type="button" className={`${primary} justify-self-start`} disabled={disabled || busy || kiosk === null || keep === null} onClick={() => void issue()}>
            {t("生成安装命令")}
          </button>
        </>
      )}

      {step === "run" && (
        <>
          <ol className="grid list-decimal gap-3 pl-5 text-sm">
            <li>
              {t("在机台上下载安装程序")}{" "}
              <a className="focus-ring inline-flex items-center gap-1 underline" href={SETUP_URL}><Download size={13} aria-hidden="true" />prism-setup.exe</a>
            </li>
            <li className="min-w-0">
              {t("在下载目录打开管理员 PowerShell，执行：")}
              <div className="mt-2 grid gap-1.5 rounded-lg bg-ink/5 p-3">
                <code className="break-all text-xs">{command}</code>
                <span className="justify-self-end"><CopyButton value={command} label="复制命令" /></span>
              </div>
              <span className="mt-1.5 block text-xs text-ink/60">{t(kiosk
                ? "过程中会让你设置维护口令，用于以后远程执行系统命令，可以直接按回车跳过。"
                : "装完后重新登录机台，启动器就会运行。")}</span>
            </li>
          </ol>
          {waiting("等待机台连接，装好后会自动进入下一步")}
          <button type="button" className={`${buttonQuiet} min-h-8 justify-self-start text-xs`} onClick={() => setStep("choose")}>{t("返回上一步")}</button>
        </>
      )}

      {step === "kiosk" && !state && !error && waiting("正在读取机台上的设置")}
      {step === "kiosk" && state && (
        <>
          {state.hidden && (
            <div className="grid gap-2 rounded-lg bg-amber-500/10 px-3 py-2.5 text-sm leading-relaxed">
              <p>{t("机台上已有 kiosk 配置，但读不到它的内容。有当初的 XML 时，建议退出安装，到 Kiosk 页的「编辑完整 XML」粘贴进来，原来的设置就能保留。")}</p>
              <label className="flex items-start gap-2">
                <input type="checkbox" className="mt-1" checked={replace} disabled={busy} onChange={(e) => setReplace(e.target.checked)} />
                {t("重新生成并替换原来的配置。出问题时无法自动恢复。")}
              </label>
            </div>
          )}
          {profile ? (
            <p className="text-sm">{t(changes ? "机台上已有 kiosk 配置，会保留它并做以下修改：" : "机台上已有 kiosk 配置，不需要修改。")}</p>
          ) : (
            <label className="grid gap-1.5 text-sm">
              {t("开机后使用哪个账号？")}
              <select className={`${input} text-sm`} value={account} disabled={busy} onChange={(e) => setAccount(e.target.value)}>
                <option value="">{t("新建一个专用账号并自动登录")}</option>
                {accounts.map((one) => (
                  <option key={one.name} value={one.name}>{one.autoLogon ? `${one.name}（${t("已设自动登录")}）` : one.name}</option>
                ))}
              </select>
              {account && !accounts.find((one) => one.name === account)?.autoLogon && (
                <span className="text-xs text-ink/60">{t("此账号没有设置自动登录，开机后需要手动登录。")}</span>
              )}
            </label>
          )}
          {state.launcherMoved && <p className="text-xs text-ink/70">{t("改用新安装的启动器")}</p>}
          {missing.length > 0 ? (
            <fieldset className="grid gap-1.5 text-sm">
              <legend className="mb-1.5">{t("允许这些程序运行")}</legend>
              {missing.map((path) => (
                <label key={path} className="flex items-center gap-2 rounded-lg bg-ink/5 px-2.5 py-2">
                  <input type="checkbox" checked={!skipped.includes(path)} disabled={busy} onChange={(e) => setSkipped(e.target.checked ? skipped.filter((one) => one !== path) : [...skipped, path])} />
                  <code className="min-w-0 break-all text-xs">{path}</code>
                </label>
              ))}
              <span className="text-xs text-ink/60">{t("启动器会自动允许。游戏还会启动别的程序时，装好后可以在 Kiosk 页补上。")}</span>
            </fieldset>
          ) : !profile && (
            <p className="text-xs text-ink/60">{t("还没有在启动器里添加游戏。装好后再添加也可以，到时在 Kiosk 页允许即可。")}</p>
          )}
          <div className="flex flex-wrap items-center gap-2">
            {changes ? (
              <button type="button" className={primary} disabled={disabled || busy || (!!state.hidden && !replace)} onClick={() => void apply()}>{t(busy ? "写入中…" : "写入并重启机台")}</button>
            ) : (
              <button type="button" className={primary} onClick={() => setStep("done")}>{t("完成")}</button>
            )}
            {changes && onClose && <button type="button" className={buttonQuiet} disabled={busy} onClick={onClose}>{t("稍后再设置")}</button>}
          </div>
        </>
      )}

      {step === "restart" && (
        <>
          {waiting(note || "机台正在重启")}
          <p className="text-xs leading-relaxed text-ink/60">{t(state?.hidden ? "可以离开此页，不影响重启。" : "登录后 3 分钟内启动器没有运行，会自动恢复原来的配置。可以离开此页，不影响重启。")}</p>
        </>
      )}

      {step === "done" && (
        <div className="grid justify-items-start gap-3">
          <p role="status" className="flex items-center gap-2 text-sm font-medium"><Check size={17} className="text-mint" aria-hidden="true" />{t("机台已就绪")}</p>
          {onClose && <button type="button" className={button} onClick={onClose}>{t("开始使用")}</button>}
        </div>
      )}
    </div>
  );
}
