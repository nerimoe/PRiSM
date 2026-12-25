import { useEffect, useState } from "react";
import { Api, type AgentSelf } from "../../../api";
import { useI18n } from "../../../i18n";
import { staffMessage } from "../shared";
import { Confirm, Notice, Row, Section, plainButton, quietButton } from "./ui";
import type { Kiosk } from "./use-kiosk";

const POLL_MS = 10_000;

/** The background service itself: its version, how its updates went, and removing it. */
export function ServiceSection({ machineId, kiosk, disabled, onInstall }: {
  machineId: string; kiosk: Kiosk; disabled: boolean; onInstall: () => void;
}) {
  const { t } = useI18n();
  const { status } = kiosk;
  const online = !!status?.online;
  const [self, setSelf] = useState<AgentSelf | null>(null);
  /** From before 0.3.17, or built without the key: only the installer can replace it. */
  const [manual, setManual] = useState(false);
  const [updating, setUpdating] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [current, setCurrent] = useState(false);

  const read = async () => (await Api.agentCommand<AgentSelf>(machineId, { action: "self.get" })).result;
  useEffect(() => {
    if (!online) return;
    let live = true;
    void read().then((next) => {
      if (!live) return;
      setSelf(next);
      setManual(!next.supported);
      setUpdating(next.updating);
    }).catch((caught) => {
      if (live && caught instanceof Error && caught.message.includes("不支持的 Agent 指令")) setManual(true);
    });
    return () => { live = false; };
  }, [machineId, online]);

  // The service disconnects while it is replaced; what came of it is known once it is back.
  useEffect(() => {
    if (!updating) return;
    let live = true;
    const timer = setInterval(() => {
      void (async () => {
        if (!(await Api.agentStatus(machineId)).online) return;
        const next = await read();
        if (!live || next.updating || (next.version !== updating && next.failure?.version !== updating)) return;
        setSelf(next);
        setUpdating(null);
        kiosk.setStatus({ provisioned: true, online: true, version: next.version });
      })().catch(() => { /* Not back yet. */ });
    }, POLL_MS);
    return () => { live = false; clearInterval(timer); };
  }, [machineId, updating]);

  async function update() {
    setBusy(true);
    setError("");
    setCurrent(false);
    try {
      const { result } = await Api.agentCommand<{ status: "current" | "updating"; version: string | null }>(machineId, { action: "self.update" });
      if (result.version) setUpdating(result.version);
      else setCurrent(true);
    } catch (caught) {
      setError(caught instanceof Error ? staffMessage(caught) : t("指令执行失败"));
    } finally {
      setBusy(false);
    }
  }

  const off = disabled || busy || !!updating;
  const failure = updating ? null : self?.failure;
  const version = self?.version ?? status?.version;
  return (
    <Section title="管理服务">
      {updating && <Notice>{t("正在更新到 v{version}，后台服务会断开一会儿，游戏不受影响。新版没连上平台会自动换回旧版。", { version: updating })}</Notice>}
      {failure && <Notice tone="bad">{`${t("更新到 v{version} 没有成功，已换回旧版", { version: failure.version })}（${new Date(failure.at).toLocaleString()}）：${t(failure.reason)}`}</Notice>}
      {error && <Notice tone="bad">{error}</Notice>}
      {current && <Notice tone="ok">{t("已是最新版本")}</Notice>}
      <Row label={t("后台服务")} note={<>
        {version && `v${version}`}
        {online && manual ? <span className="block">{t("这个版本不能自动更新，重新安装一次后就可以。")}</span>
          : self && <span className="block">{t(self.auto ? "会自动更新" : "自动更新已关闭")}</span>}
      </>}>
        {online && self && !manual && <button type="button" className={plainButton} disabled={off} onClick={() => void update()}>{t(busy ? "检查更新中…" : "检查更新")}</button>}
        <button type="button" className={self && !manual ? quietButton : plainButton} disabled={off} onClick={onInstall}>{t("重新安装")}</button>
        <Confirm className={quietButton} label={t("停用")} disabled={off} question={t("平台将不再管理这台机台的 kiosk，机台上的服务要另外卸载。")} confirm="停用"
          onConfirm={() => void kiosk.run("remove", async () => {
            await Api.agentRemove(machineId);
            kiosk.setKiosk(null);
            kiosk.setStatus({ provisioned: false, online: false, version: null });
          })} />
      </Row>
    </Section>
  );
}
