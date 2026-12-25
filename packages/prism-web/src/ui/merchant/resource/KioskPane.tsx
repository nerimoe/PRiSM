import { useState } from "react";
import { Plus, RefreshCw, RotateCcw } from "lucide-react";
import { Api, type HostProgram } from "../../../api";
import { useI18n } from "../../../i18n";
import { isAllowed } from "../kiosk-programs";
import { gamesOf } from "./items";
import { QuietSection } from "./QuietSection";
import { Confirm, Notice, PaneTitle, Row, Section, TaskResult, field, plainButton, primaryButton, quietButton } from "./ui";
import type { PaneContext } from "./use-actions";
import type { Kiosk } from "./use-kiosk";

const CMD = /\\cmd\.exe$/i;
const LAUNCHER = /\\prism-launcher\.exe$/i;

/** Owner-only: what Windows kiosk mode allows on this machine, through its background service. */
export function KioskPane({ context, kiosk, onInstall }: {
  context: PaneContext; kiosk: Kiosk;
  /** Opens the installer flow, at the kiosk settings when the machine is connected already. */
  onInstall: (step: "choose" | "kiosk") => void;
}) {
  const { t } = useI18n();
  const { device } = context;
  const games: HostProgram[] = gamesOf(device);
  const [path, setPath] = useState("");
  const [adding, setAdding] = useState(false);
  const [xml, setXml] = useState<string | null>(null);
  const { status, kiosk: state, profile, blocked } = kiosk;
  const off = !device.enabled || !!kiosk.busy;
  const nameOf = (game: HostProgram) => game.title ?? game.name;

  const refresh = (
    <button type="button" className={quietButton} disabled={!!kiosk.busy} aria-label={t("刷新")} onClick={() => void kiosk.load()}>
      <RefreshCw size={16} className={kiosk.busy === "load" ? "animate-spin" : ""} aria-hidden="true" />
    </button>
  );
  const waiting = games.filter((game) => kiosk.ofGame(game).missing.length);
  // The Launcher, the games' own programs and the console that runs their scripts come with the list on the left.
  const others = profile?.apps.filter((app) => !app.autoLaunch && !LAUNCHER.test(app.path)
    && !(CMD.test(app.resolved) && games.some((game) => /\.(bat|cmd)$/i.test(game.path)))
    && !games.some((game) => game.path.trim().replace(/\//g, "\\").toLowerCase() === app.resolved.toLowerCase())) ?? [];
  const stopped = profile ? blocked.filter((one) => !isAllowed(profile, one.path)) : [];

  async function reboot() {
    const done = await kiosk.run("reboot", () => Api.hostCommand(device.id, { action: "reboot" }));
    if (!done) return;
    kiosk.setWritten(false);
    kiosk.setMessage(t("机台即将重启"));
  }

  return (
    <div>
      <PaneTitle title="kiosk" action={refresh}>
        {profile ? t("开机后只能运行这台机台的游戏和下面允许的程序。")
          : state ? t(state.hidden ? "机台上已有 kiosk 配置，但 Windows 没有提供它的内容。" : state.configured ? "当前是单应用 kiosk，没有允许列表。" : "这台机器还没有 kiosk 配置。")
          : status?.online === false ? t(status.provisioned ? "kiosk 管理未连接，请确认机台已开机联网。" : "让机台开机后只能运行指定的游戏，不用再远程登录去改。")
          : kiosk.busy ? t("读取中…") : null}
      </PaneTitle>

      <div className="mt-5 grid gap-2.5">
        {profile && kiosk.pending && (
          <Notice action={<Confirm className={plainButton} disabled={off} label={<><RotateCcw size={14} aria-hidden="true" />{t("重启机台")}</>} question={t("正在运行的游戏会被关闭。")} confirm="重启" onConfirm={() => void reboot()} />}>
            {t(state?.pending?.watched ? "修改要重启机台后才生效。重启登录后 3 分钟内启动器没有起来，会自动恢复原来的配置。" : "修改要重启机台后才生效。")}
          </Notice>
        )}
        {waiting.length > 0 && (
          <Notice action={<button type="button" className={plainButton} disabled={off} onClick={() => void kiosk.edit([...new Set(waiting.flatMap((game) => kiosk.ofGame(game).missing))])}>{t("允许")}</button>}>
            {t("{names}还不能在 kiosk 里启动", { names: waiting.map((game) => `「${nameOf(game)}」`).join("") })}
          </Notice>
        )}
        {state?.launcherMoved && (
          <Notice action={<button type="button" className={plainButton} disabled={off} onClick={() => void kiosk.change("relocate", { action: "kiosk.relocate", revision: state.revision })}>{t("使用新位置")}</button>}>
            {t("kiosk 启动的还是旧位置的启动器。")}<code className="block break-all text-xs">{state.launcherPath}</code>
          </Notice>
        )}
        {state?.lastRollback && (
          <Notice tone="bad">{`${t("上次修改已自动撤销")}（${new Date(state.lastRollback.at).toLocaleString()}）：${t(state.lastRollback.reason)}`}</Notice>
        )}
        <TaskResult error={kiosk.error} message={kiosk.message} />
      </div>

      {status && !status.online && (
        <button type="button" className={`${status.provisioned ? plainButton : primaryButton} mt-4`} disabled={off} onClick={() => onInstall("choose")}>
          {t(status.provisioned ? "重新安装" : "安装")}
        </button>
      )}
      {state && !profile && (
        <button type="button" className={`${primaryButton} mt-4`} disabled={off} onClick={() => onInstall("kiosk")}>{t("设置 kiosk")}</button>
      )}

      {status?.online && state && (
        <Section>
          {profile && (
            <Row wide label={t("另外允许的程序")} note={t("游戏以外的工具，例如驱动面板")}>
              {others.map((app) => (
                <div key={app.path} className="flex items-center justify-between gap-3">
                  <span className="min-w-0 text-xs"><code className="break-all">{app.path}</code>
                    {games.filter((game) => kiosk.ofGame(game).allowed.includes(app.resolved)).slice(0, 1).map((game) => <span key={game.name} className="block text-[var(--admin-muted)]">{t("在「{name}」的目录里", { name: nameOf(game) })}</span>)}
                  </span>
                  <button type="button" className={quietButton} disabled={off} aria-label={t("移除 {name}", { name: app.path })} onClick={() => void kiosk.edit([], [app.path])}>{t("移除")}</button>
                </div>
              ))}
              {adding ? (
                <form className="flex gap-2" onSubmit={(event) => { event.preventDefault(); if (path.trim()) void kiosk.edit([path.trim()]).then((done) => { if (done) { setPath(""); setAdding(false); } }); }}>
                  <input autoFocus className={`${field} is-path flex-1`} spellCheck={false} placeholder="D:\Tools\panel.exe" aria-label={t("要允许的 EXE 完整路径")} value={path} disabled={off} onChange={(event) => setPath(event.target.value)} />
                  <button type="submit" className={plainButton} disabled={off || !path.trim()}>{t("允许")}</button>
                </form>
              ) : (
                <button type="button" className={`${plainButton} justify-self-start`} disabled={off} onClick={() => setAdding(true)}><Plus size={14} aria-hidden="true" />{t("添加")}</button>
              )}
            </Row>
          )}
          {profile && (
            <Row wide={stopped.length > 0} label={t("最近 7 天被拦截的程序")} note={stopped.length ? undefined : t("没有")}>
              {stopped.map((one) => (
                <div key={one.path} className="flex items-center justify-between gap-3">
                  <span className="min-w-0 text-xs"><code className="break-all">{one.path}</code><span className="block text-[var(--admin-muted)]">{t("{count} 次", { count: one.count })}，{new Date(one.lastAt).toLocaleString()}</span></span>
                  <button type="button" className={plainButton} disabled={off || !/^[a-z]:\\/i.test(one.path)} onClick={() => void kiosk.edit([one.path])}>{t("允许")}</button>
                </div>
              ))}
            </Row>
          )}
          <Row wide={xml !== null} label={t("完整配置")} note={state.hidden ? t("有当初的 XML 时，粘贴进来即可接管") : "Assigned Access XML"}>
            {xml === null
              ? <button type="button" className={plainButton} onClick={() => setXml(state.xml)}>{t("查看")}</button>
              : <>
                <textarea rows={12} className={`${field} w-full font-mono !text-xs`} aria-label="Assigned Access XML" spellCheck={false} value={xml} disabled={off} onChange={(event) => setXml(event.target.value)} />
                <span className="flex flex-wrap gap-2">
                  {xml.trim() && xml !== state.xml && (
                    <Confirm className={primaryButton} disabled={off} label={t("写入")} question={t("这会替换整份 kiosk 配置。")} onConfirm={() => void kiosk.change("xml", { action: "kiosk.replace", revision: state.revision, xml }).then((done) => { if (done) setXml(null); })} />
                  )}
                  <button type="button" className={quietButton} onClick={() => setXml(null)}>{t("收起")}</button>
                </span>
              </>}
          </Row>
          {state.canRestore && (
            <Row label={t("上一份配置")} note={t("恢复到最近一次修改之前")}>
              <Confirm label={t("恢复")} disabled={off} question={t("替换现在的配置？")} onConfirm={() => void kiosk.change("restore", { action: "kiosk.restore" })} />
            </Row>
          )}
        </Section>
      )}

      {status?.online && <QuietSection machineId={device.id} disabled={off} />}

      {status?.provisioned && (
        <Section title="管理服务">
          <Row label={t("后台服务")} note={status.version ? `v${status.version}` : undefined}>
            <button type="button" className={plainButton} disabled={off} onClick={() => onInstall("choose")}>{t("重新安装")}</button>
            <Confirm className={quietButton} label={t("停用")} disabled={off} question={t("平台将不再管理这台机台的 kiosk，机台上的服务要另外卸载。")} confirm="停用"
              onConfirm={() => void kiosk.run("remove", async () => {
                await Api.agentRemove(device.id);
                kiosk.setKiosk(null);
                kiosk.setStatus({ provisioned: false, online: false, version: null });
              })} />
          </Row>
        </Section>
      )}
    </div>
  );
}
