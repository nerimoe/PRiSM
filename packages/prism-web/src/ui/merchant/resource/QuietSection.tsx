import { Fragment, useEffect, useState } from "react";
import { Api, type QuietState } from "../../../api";
import { useI18n } from "../../../i18n";
import { staffMessage } from "../shared";
import { Confirm, Notice, Row, Section, Switch, plainButton, quietButton } from "./ui";

const ITEMS: Record<string, { label: string; note: string }> = {
  firewall: { label: "防火墙询问", note: "“是否允许访问网络”。屏蔽后自动放行 kiosk 允许的程序" },
  network: { label: "新网络询问", note: "“是否允许其他设备发现你的电脑”" },
  crash: { label: "程序崩溃提示", note: "“已停止工作”会挡住游戏自动重启" },
  notifications: { label: "右下角通知", note: "系统通知和 Defender 提示" },
  update_notices: { label: "Windows 更新提醒", note: "包括重启前的警告" },
  update_restart: { label: "更新后自动重启", note: "照常安装更新，等下次开关机时生效" },
  welcome: { label: "更新后的欢迎页", note: "“完成设备设置”和功能推荐" },
  autoplay: { label: "U 盘自动播放", note: "插入 U 盘或其他设备时的提示" },
  sticky_keys: { label: "粘滞键提示", note: "连按五次 Shift 等快捷键" },
};

/** Which of Windows' own dialogs may show up on a machine nobody can click on, and what was changed for that. */
export function QuietSection({ machineId, disabled }: { machineId: string; disabled: boolean }) {
  const { t } = useI18n();
  const [state, setState] = useState<QuietState | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("load");
  const [changed, setChanged] = useState(false);
  const [open, setOpen] = useState(false);

  async function send(label: string, command: Parameters<typeof Api.agentCommand>[1], live = () => true) {
    setBusy(label);
    setError("");
    try {
      const next = (await Api.agentCommand<QuietState>(machineId, command)).result;
      if (!live()) return;
      setState(next);
      if (command.action === "quiet.set") setChanged(true);
    } catch (caught) {
      if (!live()) return;
      const message = caught instanceof Error ? staffMessage(caught) : t("读取失败");
      setError(message.includes("不支持的 Agent 指令") ? t("后台服务版本太旧，请重新安装后再管理弹窗。") : message);
    } finally {
      if (live()) setBusy("");
    }
  }
  useEffect(() => {
    let live = true;
    void send("load", { action: "quiet.get" }, () => live);
    return () => { live = false; };
  }, [machineId]);

  const off = disabled || !!busy || !!state?.error;
  const nameOf = (id: string) => t(ITEMS[id]?.label ?? id);
  const setAll = (on: boolean) => send("all", { action: "quiet.set", items: Object.fromEntries(state!.items.map((item) => [item.id, on])) });
  const value = (one: string | number | null) => (one === null ? t("没有设置") : String(one));
  const changes = state?.items.flatMap((item) => item.changes.map((change) => ({ ...change, item: item.id }))) ?? [];

  return (
    <Section title="屏蔽 Windows 弹窗" action={state && (state.items.some((item) => item.on)
      ? <Confirm className={quietButton} disabled={off} label={t("全部还原")} question={t("所有弹窗设置都会恢复成修改前的样子。")} confirm="还原" onConfirm={() => void setAll(false)} />
      : <button type="button" className={quietButton} disabled={off} onClick={() => void setAll(true)}>{t("全部屏蔽")}</button>)}>
      {(error || state?.error) && <Notice tone="bad">{error || state?.error}</Notice>}
      {!state && !error && <p className="rw-note py-2">{t("读取中…")}</p>}
      {changed && !error && <Notice tone="ok">{t("已保存。有些设置要重启机台后才生效。")}</Notice>}
      {state?.items.map((item) => (
        <Row key={item.id} label={nameOf(item.id)} note={<>
          {ITEMS[item.id] && t(ITEMS[item.id]!.note)}
          {item.error ? <span className="block text-coral">{item.error}</span>
            : item.waiting && <span className="block text-[var(--admin-warn)]">{t(item.on ? "kiosk 账号登录后生效" : "kiosk 账号登录后还原")}</span>}
        </>}>
          <Switch label={t("屏蔽{name}", { name: nameOf(item.id) })} checked={item.on} disabled={off} onChange={(on) => void send(item.id, { action: "quiet.set", items: { [item.id]: on } })} />
        </Row>
      ))}
      {state && (
        <Row wide={open} label={t("修改记录")} note={t("改了哪些系统设置、原来是什么")}>
          {!open ? <button type="button" className={plainButton} onClick={() => setOpen(true)}>{t("查看")}</button> : <>
            {changes.length === 0 ? <p className="rw-note">{t("现在没有改动任何系统设置。")}</p> : (
              <dl className="grid gap-3 text-xs">
                {changes.map((change, index) => (
                  <Fragment key={`${change.place}-${change.name}-${change.account}`}>
                    {change.item !== changes[index - 1]?.item && <dt className="mt-1 text-[13px] font-medium">{nameOf(change.item)}</dt>}
                    <dd className="min-w-0">
                      <code className="break-all">{change.place}</code>
                      <span className="mt-0.5 block">
                        <code>{change.name}</code>{"："}<span className="text-[var(--admin-muted)]">{value(change.before)}</span>{" → "}<strong className="font-medium">{value(change.after)}</strong>
                      </span>
                      <span className="block text-[var(--admin-muted)]">{change.account && `${t("账号 {name}", { name: change.account })} · `}{new Date(change.at).toLocaleString()}</span>
                    </dd>
                  </Fragment>
                ))}
              </dl>
            )}
            {state.history.length > 0 && <>
              <h4 className="mt-2 text-[13px] font-medium">{t("操作历史")}</h4>
              <ul className="grid gap-1 text-xs">
                {state.history.map((note, index) => (
                  <li key={index} className="break-all"><span className="tabular-nums text-[var(--admin-muted)]">{new Date(note.at).toLocaleString()}</span>{` ${nameOf(note.item)}：${t(note.text)}`}</li>
                ))}
              </ul>
            </>}
            <button type="button" className={`${quietButton} justify-self-start`} onClick={() => setOpen(false)}>{t("收起")}</button>
          </>}
        </Row>
      )}
    </Section>
  );
}
