import { useCallback, useEffect, useState } from "react";
import { Plus, RefreshCw, RotateCcw, Trash2, Undo2 } from "lucide-react";
import {
  Api,
  type AgentCommandInput,
  type AgentStatus,
  type HostProgram,
  type KioskAccount,
  type KioskBlocked,
  type KioskProfile,
  type KioskState,
} from "../../api";
import { useI18n } from "../../i18n";
import { CopyButton } from "./CopyButton";
import { isAllowed, missingPrograms } from "./kiosk-programs";
import { SETUP_URL, kioskSetupCommand } from "./setup-command";
import { button, buttonDanger, buttonQuiet, input, primary } from "./shared";

type Confirming = "token" | "remove" | "restore" | "reboot" | "xml" | null;

/** Owner-only: what Windows kiosk mode allows on this machine, through its background service. */
export function HostKioskPanel({ machineId, programs, disabled, onServiceChanged }: {
  machineId: string;
  programs: readonly HostProgram[];
  disabled: boolean;
  /** The background service was enabled, re-keyed or removed. */
  onServiceChanged: () => void;
}) {
  const { t } = useI18n();
  const [status, setStatus] = useState<AgentStatus | null>(null);
  const [kiosk, setKiosk] = useState<KioskState | null>(null);
  const [blocked, setBlocked] = useState<KioskBlocked[] | null>(null);
  const [issued, setIssued] = useState<{ token: string; wsUrl: string } | null>(null);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  /** Written here just now; the machine only keeps track of changes it can check after a restart. */
  const [written, setWritten] = useState(false);
  const [confirming, setConfirming] = useState<Confirming>(null);
  const [newPath, setNewPath] = useState("");
  const [xmlDraft, setXmlDraft] = useState<string | null>(null);
  const [accounts, setAccounts] = useState<KioskAccount[] | null>(null);
  /** Empty for the account Windows creates and signs in itself. */
  const [account, setAccount] = useState("");

  async function run<T>(label: string, work: () => Promise<T>): Promise<T | null> {
    setBusy(label);
    setError("");
    setMessage("");
    setConfirming(null);
    try {
      return await work();
    } catch (e) {
      setError(e instanceof Error ? e.message : t("指令执行失败"));
      return null;
    } finally {
      setBusy("");
    }
  }

  const send = async <T,>(command: AgentCommandInput) => (await Api.agentCommand<T>(machineId, command)).result;

  const load = useCallback(async () => {
    setBusy("load");
    setError("");
    try {
      const next = await Api.agentStatus(machineId);
      setStatus(next);
      if (next.online) {
        setIssued(null);
        setKiosk((await Api.agentCommand<KioskState>(machineId, { action: "kiosk.get" })).result);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : t("读取失败"));
    } finally {
      setBusy("");
    }
  }, [machineId, t]);

  useEffect(() => {
    void load();
  }, [load]);

  async function change(label: string, command: AgentCommandInput) {
    const done = await run(label, async () => {
      const result = await send<{ changed: boolean; watched?: boolean }>(command);
      setKiosk(await send<KioskState>({ action: "kiosk.get" }));
      return result;
    });
    if (!done) return;
    setNewPath("");
    setXmlDraft(null);
    if (done.changed) setWritten(true);
    else setMessage(t("配置没有变化"));
  }

  const edit = (profile: KioskProfile, add: string[], remove: string[] = []) => kiosk
    ? change("kiosk", { action: "kiosk.edit", revision: kiosk.revision, profileId: profile.id, add, remove })
    : Promise.resolve();

  async function issue() {
    const next = await run("token", () => Api.agentToken(machineId));
    if (next) {
      setIssued(next);
      setStatus({ provisioned: true, online: false, version: null });
      onServiceChanged();
    }
  }

  /** Asks once more in place before doing something disruptive. */
  const guarded = (what: Exclude<Confirming, null>, label: string, question: string, act: () => void) =>
    confirming === what ? (
      <span className="flex flex-wrap items-center gap-2 text-xs">
        {t(question)}
        <button type="button" className={`${buttonDanger} min-h-8 px-3 text-xs`} disabled={!!busy} onClick={act}>{t("确定")}</button>
        <button type="button" className={`${buttonQuiet} min-h-8 text-xs`} onClick={() => setConfirming(null)}>{t("取消")}</button>
      </span>
    ) : (
      <button type="button" className={`${buttonQuiet} min-h-8 text-xs`} disabled={off} onClick={() => setConfirming(what)}>
        {what === "restore" ? <Undo2 size={13} aria-hidden="true" /> : what === "remove" ? <Trash2 size={13} aria-hidden="true" /> : <RotateCcw size={13} aria-hidden="true" />}
        {t(label)}
      </button>
    );

  const off = disabled || !!busy;
  const lists = kiosk?.profiles.filter((profile) => profile.kind === "allowed_apps") ?? [];
  const card = "grid gap-2.5 rounded-xl border border-ink/10 p-3.5";
  const install = issued ? kioskSetupCommand(issued.wsUrl, issued.token) : "";

  const refresh = (
    <button type="button" className={`${buttonQuiet} min-h-8 text-xs`} disabled={!!busy} onClick={() => void load()}>
      <RefreshCw size={13} className={busy === "load" ? "animate-spin" : ""} aria-hidden="true" />
      {t("刷新")}
    </button>
  );

  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-3.5">
      {status && !status.online && (
        <section className={card}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h4 className="text-sm font-semibold">{t(status.provisioned ? "等待后台服务连接" : "Kiosk 管理")}</h4>
            {refresh}
          </div>
          {!status.provisioned && (
            <>
              <p className="text-xs leading-relaxed text-ink/60">
                {t("在这里管理 Windows kiosk 允许运行的程序，不用再远程登录机台。需要在机台上安装一次后台服务，不用 kiosk 模式的机台不需要。")}
              </p>
              <button type="button" className={`${primary} justify-self-start`} disabled={off} onClick={() => void issue()}>
                {t("启用")}
              </button>
            </>
          )}
          {status.provisioned && !issued && (
            <p className="text-xs leading-relaxed text-ink/60">
              {t("请确认机台已开机联网。还没安装或命令已丢失时，在下方重新生成安装命令。")}
            </p>
          )}
          {issued && (
            <div className="grid gap-2 rounded-lg bg-ink/5 p-3">
              <div className="flex items-center justify-between gap-3">
                <span className="text-xs font-medium">{t("在机台上下载安装程序，用管理员 PowerShell 在其所在目录执行")}</span>
                <CopyButton value={install} label="复制命令" />
              </div>
              <code className="break-all text-xs">{install}</code>
              <p className="text-xs leading-relaxed text-ink/60">
                <a className="focus-ring underline" href={SETUP_URL}>prism-setup.exe</a>{" · "}
                {t("现有 Launcher 的配置会自动沿用。命令只显示这一次。")}
              </p>
            </div>
          )}
        </section>
      )}

      {error && (
        <div role="alert" className="flex items-center justify-between gap-2 rounded-lg bg-coral/10 px-3 py-2 text-xs text-coral">
          <span className="min-w-0">{error}</span>
          {!kiosk && status?.online !== false && refresh}
        </div>
      )}
      {message && <p role="status" className="rounded-lg bg-mint/10 px-3 py-2 text-xs">{message}</p>}

      {status?.online && kiosk && (
        <section className={card}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h4 className="text-sm font-semibold">{t("Windows kiosk 允许的程序")}</h4>
            <div className="flex flex-wrap items-center">
              {kiosk.canRestore && guarded("restore", "恢复上一份配置", "恢复到最近一次修改之前？", () => void change("restore", { action: "kiosk.restore" }))}
              {refresh}
            </div>
          </div>
          {(kiosk.pending || written) && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-amber-500/10 px-3 py-2 text-xs leading-relaxed">
              <p className="min-w-0 flex-1 basis-64">
                {t(kiosk.pending?.watched
                  ? "有修改等待重启生效。重启登录后 3 分钟内 Launcher 没有启动，会自动恢复原配置并再次重启。"
                  : "有修改等待重启生效。")}
              </p>
              {guarded("reboot", "重启机台", "正在运行的游戏会被关闭。", () => void run("reboot", () => Api.hostCommand(machineId, { action: "reboot" })).then((done) => {
                if (!done) return;
                setWritten(false);
                setMessage(t("机台即将重启"));
              }))}
            </div>
          )}
          {kiosk.lastRollback && (
            <p className="rounded-lg bg-coral/10 px-3 py-2 text-xs text-coral">
              {`${t("上次修改已自动撤销")}（${new Date(kiosk.lastRollback.at).toLocaleString()}）：${t(kiosk.lastRollback.reason)}`}
            </p>
          )}
          {!lists.length && (
            <p className="text-xs leading-relaxed text-ink/60">
              {t(kiosk.configured
                ? "当前是单应用 kiosk，没有允许列表。要允许多个程序，请重新生成配置。"
                : "这台机器还没有 kiosk 配置。")}
            </p>
          )}
          {!lists.length && accounts === null && (
            <button
              type="button"
              className={`${primary} justify-self-start`}
              disabled={off}
              onClick={() => void run("accounts", () => send<{ items: KioskAccount[] }>({ action: "kiosk.accounts" })).then((res) => {
                if (!res) return;
                setAccounts(res.items);
                setAccount(res.items.find((one) => one.autoLogon)?.name ?? "");
              })}
            >
              {t("生成 kiosk 配置")}
            </button>
          )}
          {!lists.length && accounts !== null && (
            <form
              className="grid gap-2 rounded-lg bg-ink/5 p-3"
              onSubmit={(e) => {
                e.preventDefault();
                void change("create", {
                  action: "kiosk.create",
                  revision: kiosk.revision,
                  account: account || null,
                  apps: missingPrograms({ id: "", kind: "allowed_apps", apps: [] }, programs),
                });
              }}
            >
              <label className="grid gap-1 text-xs">
                {t("进入 kiosk 的账号")}
                <select className={`${input} min-h-8 text-xs`} value={account} disabled={off} onChange={(e) => setAccount(e.target.value)}>
                  <option value="">{t("由 Windows 新建专用账号并自动登录")}</option>
                  {accounts.map((one) => (
                    <option key={one.name} value={one.name}>{one.autoLogon ? `${one.name}（${t("已设自动登录")}）` : one.name}</option>
                  ))}
                </select>
              </label>
              <p className="text-xs leading-relaxed text-ink/60">
                {t(account && !accounts.find((one) => one.name === account)?.autoLogon
                  ? "此账号没有设置自动登录，开机后需要手动登录。"
                  : "登录后自动启动 Launcher，并允许启动器里已配置的程序。")}
              </p>
              <button type="submit" className={`${primary} min-h-8 justify-self-start text-xs`} disabled={off}>{t("生成并写入")}</button>
            </form>
          )}
          {kiosk.launcherMoved && (
            <div className="grid gap-1.5 rounded-lg bg-amber-500/10 p-2.5 text-xs">
              <span>{t("kiosk 启动的还是旧位置的 Launcher。改为新位置：")}</span>
              <code className="break-all">{kiosk.launcherPath}</code>
              <button type="button" className={`${button} min-h-8 justify-self-start text-xs`} disabled={off} onClick={() => void change("relocate", { action: "kiosk.relocate", revision: kiosk.revision })}>
                {t("使用新位置")}
              </button>
            </div>
          )}
          {lists.map((profile) => {
            const missing = missingPrograms(profile, programs);
            return (
              <div key={profile.id} className="grid gap-2">
                {lists.length > 1 && <span className="font-mono text-[11px] text-ink/45">{profile.id}</span>}
                <ul className="grid gap-1">
                  {profile.apps.map((app) => {
                    const fixed = app.autoLaunch || /\\prism-launcher\.exe$/i.test(app.path);
                    return (
                      <li key={app.path} className="flex min-w-0 items-center justify-between gap-2 rounded-lg bg-ink/5 px-2.5 py-1.5">
                        <code className="min-w-0 break-all text-xs">{app.path}</code>
                        {fixed ? (
                          <span className="shrink-0 text-[11px] text-ink/45">{t(app.autoLaunch ? "自动启动" : "启动器")}</span>
                        ) : (
                          <button
                            type="button"
                            className={`${buttonQuiet} shrink-0 !px-2`}
                            aria-label={t("移除 {name}", { name: app.path })}
                            disabled={off}
                            onClick={() => void edit(profile, [], [app.path])}
                          >
                            <Trash2 size={13} aria-hidden="true" />
                          </button>
                        )}
                      </li>
                    );
                  })}
                </ul>
                {missing.length > 0 && (
                  <div className="grid gap-1.5 rounded-lg bg-amber-500/10 p-2.5 text-xs">
                    <span>{t("启动器里的这些程序还不在允许列表中：")}</span>
                    {missing.map((path) => <code key={path} className="break-all">{path}</code>)}
                    <button type="button" className={`${button} min-h-8 justify-self-start text-xs`} disabled={off} onClick={() => void edit(profile, missing)}>
                      <Plus size={13} aria-hidden="true" />
                      {t("全部允许")}
                    </button>
                  </div>
                )}
                <form
                  className="flex gap-2"
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (newPath.trim()) void edit(profile, [newPath.trim()]);
                  }}
                >
                  <input
                    className={`${input} min-h-8 min-w-0 flex-1 font-mono text-xs`}
                    placeholder="D:\Games\game.exe"
                    aria-label={t("要允许的 EXE 完整路径")}
                    value={newPath}
                    disabled={off}
                    onChange={(e) => setNewPath(e.target.value)}
                  />
                  <button type="submit" className={`${button} min-h-8 text-xs`} disabled={off || !newPath.trim()}>
                    <Plus size={13} aria-hidden="true" />
                    {t("允许")}
                  </button>
                </form>
                {blocked?.filter((item) => !isAllowed(profile, item.path)).map((item) => (
                  <div key={item.path} className="flex min-w-0 items-center justify-between gap-2 text-xs">
                    <span className="min-w-0">
                      <code className="break-all">{item.path}</code>
                      <span className="ml-1.5 text-ink/45">{t("{count} 次", { count: item.count })} · {new Date(item.lastAt).toLocaleString()}</span>
                    </span>
                    <button type="button" className={`${button} min-h-8 shrink-0 text-xs`} disabled={off || !/^[a-z]:\\/i.test(item.path)} onClick={() => void edit(profile, [item.path])}>
                      {t("允许")}
                    </button>
                  </div>
                ))}
              </div>
            );
          })}
          <div className="flex flex-wrap items-center gap-2">
            {lists.length > 0 && (
              <button
                type="button"
                className={`${buttonQuiet} min-h-8 text-xs`}
                disabled={off}
                onClick={() => void run("blocked", () => send<{ items: KioskBlocked[] }>({ action: "kiosk.blocked" })).then((res) => {
                  if (!res) return;
                  setBlocked(res.items);
                  if (!res.items.length) setMessage(t("最近 7 天没有程序被拦截"));
                })}
              >
                <RefreshCw size={13} aria-hidden="true" />
                {t("查看最近被拦截的程序")}
              </button>
            )}
            <button type="button" className={`${buttonQuiet} min-h-8 text-xs`} onClick={() => setXmlDraft(xmlDraft === null ? kiosk.xml : null)}>
              {t(xmlDraft === null ? "编辑完整 XML" : "收起 XML")}
            </button>
          </div>
          {xmlDraft !== null && (
            <div className="grid gap-2">
              <textarea
                rows={12}
                className={`${input} w-full font-mono text-xs`}
                aria-label="Assigned Access XML"
                spellCheck={false}
                value={xmlDraft}
                disabled={off}
                onChange={(e) => setXmlDraft(e.target.value)}
              />
              {xmlDraft.trim() && xmlDraft !== kiosk.xml && guarded("xml", "写入 XML", "这会替换整份 kiosk 配置。", () =>
                void change("xml", { action: "kiosk.replace", revision: kiosk.revision, xml: xmlDraft }))}
            </div>
          )}
        </section>
      )}

      {status?.provisioned && (
        <div className="flex flex-wrap items-center gap-1 px-1 text-xs text-ink/45">
          <span className="mr-auto">{t("后台服务")}{status.version ? ` v${status.version}` : ""}</span>
          {guarded("token", "重新生成安装命令", "旧令牌会立即失效，需要在机台上重新运行安装程序。", () => void issue())}
          {guarded("remove", "停用", "平台将不再管理此机台的 kiosk，机台上的服务需另行卸载。", () => void run("remove", async () => {
            await Api.agentRemove(machineId);
            setKiosk(null);
            setIssued(null);
            setStatus({ provisioned: false, online: false, version: null });
            onServiceChanged();
          }))}
        </div>
      )}
    </div>
  );
}
