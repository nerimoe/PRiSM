import { useCallback, useEffect, useState } from "react";
import { RefreshCw } from "lucide-react";
import { api, type ResourceOccupancyView } from "../../../api";
import { useI18n } from "../../../i18n";
import { ClimateControls, climateSummary } from "../../ClimateControls";
import { billTime } from "../../bill-time";
import { isDirectConnect, resourceCapabilities } from "../resource-capabilities";
import { useMerchant } from "../shared";
import { ConfigSection, RemoveCapability } from "./ConfigSection";
import { MachinePlay } from "./MachinePlay";
import { PaneTitle, Row, Section, TaskResult, plainButton, primaryButton, useTask } from "./ui";
import { useActions, type PaneContext } from "./use-actions";

type PaneProps = { context: PaneContext; onRemoved: () => void };

/** A machine without a game list is its own one game: played here, with its buttons and coin set below. */
export function PlayPane({ context, occupancy, onRemoved }: PaneProps & { occupancy?: ResourceOccupancyView }) {
  const caps = resourceCapabilities(context.device);
  return (
    <>
      <MachinePlay context={context} game={null} occupancy={occupancy} />
      {context.canManage && !context.brief && (
        <>
          <Section title="按键与投币"><ConfigSection context={context} panes={caps.coin ? ["keys", "coin"] : caps.keys ? ["keys"] : []} adding="keys" /></Section>
          {caps.coin && <RemoveCapability context={context} capability="coin" label="不再从平台投币" question="会移除投币设置，按键保留。" onRemoved={onRemoved} />}
        </>
      )}
    </>
  );
}

export function PowerPane({ context, powerOffAt, onRemoved }: PaneProps & { powerOffAt?: string }) {
  const { t } = useI18n();
  const { timeZone } = useMerchant();
  const { device, state, canManage, canOperate, brief } = context;
  const actions = useActions(context);
  const on = state?.power === "on";
  const known = state?.power === "on" || state?.power === "off";
  const off = !device.enabled || !!actions.busy;
  const set = (next: boolean, className: string) => (
    <button type="button" className={className} disabled={off} onClick={() => void actions.send(next ? "power.on" : "power.off")}>
      {t(next ? (actions.busy === "power.on" ? "开机中…" : "开机") : actions.busy === "power.off" ? "关机中…" : "关机")}
    </button>
  );
  return (
    <>
      <PaneTitle title={known ? t(on ? "已开机" : "已关机") : t(state?.power === undefined ? "正在读取电源" : "电源状态未知")}>
        {powerOffAt && state?.power !== "off" ? t("没有人用，{time} 自动关机", { time: billTime(powerOffAt, timeZone || undefined).time }) : null}
      </PaneTitle>
      {canOperate && (
        <div className="rw-ops mt-5">
          {(!known || !on) && set(true, primaryButton)}
          {(!known || on) && set(false, known ? primaryButton : plainButton)}
          {powerOffAt && on && device.actions?.some((one) => one.name === "power.keep") && (
            <button type="button" className={plainButton} disabled={off} onClick={() => void actions.send("power.keep")}>{t("先不关")}</button>
          )}
        </div>
      )}
      <div className="mt-3"><TaskResult error={actions.error} message="" /></div>
      {canManage && !brief && (
        <>
          <Section title="设置"><ConfigSection context={context} panes={["power"]} /></Section>
          <RemoveCapability context={context} capability="power" label="移除电源控制" question="之后不能再从平台开关电源。" onRemoved={onRemoved} />
        </>
      )}
    </>
  );
}

export function ClimatePane({ context, powerOffAt, onRemoved }: PaneProps & { powerOffAt?: string }) {
  const { t } = useI18n();
  const { timeZone } = useMerchant();
  const { device, state, canManage, canOperate, brief } = context;
  const actions = useActions(context);
  return (
    <>
      <PaneTitle title={climateSummary(state?.climate ?? null, t).replaceAll(" · ", "，")}>
        {powerOffAt && state?.climate && state.climate.mode !== "off" ? t("没有人用，{time} 自动关机", { time: billTime(powerOffAt, timeZone || undefined).time }) : null}
      </PaneTitle>
      {canOperate && (
        <div className="mt-5">
          <ClimateControls state={state?.climate ?? null} busy={actions.busy} disabled={!device.enabled} send={(action, extra) => void actions.send(action, extra)} powerClass={`${primaryButton} justify-self-start max-md:!min-h-[52px] max-md:w-full`} />
        </div>
      )}
      <div className="mt-3"><TaskResult error={actions.error} message="" /></div>
      {canManage && !brief && (
        <>
          <Section title="设置"><ConfigSection context={context} panes={["climate"]} /></Section>
          <RemoveCapability context={context} capability="climate" label="移除空调" question="之后不能再从平台控制空调。" onRemoved={onRemoved} />
        </>
      )}
    </>
  );
}

type Books = { players: Array<{ credit: number; remain: number }>; bookkeeping: { totalCoin: number } } | { error: string };
type Io = {
  version: string | null;
  readers: Array<{ chipId: string | null; firmwareTimestamp: number | null; commitHash: string | null }> | null;
  online: boolean;
};

/** The card reader's side of the machine: HINATA IO, what is plugged into it, and the cabinet's own books. */
export function ReaderPane({ context, onRemoved }: PaneProps) {
  const { t } = useI18n();
  const { device, reload, canManage, canOperate } = context;
  const direct = isDirectConnect(device);
  const [books, setBooks] = useState<Books | null | undefined>(undefined);
  const [io, setIo] = useState<Io | null>(null);
  const task = useTask();
  const read = useCallback(() => api<{ cabinet: Books | null; io?: Io }>(`/api/v1/merchant/machines/${device.id}/cabinet`)
    .then((answer) => { setBooks(answer.cabinet); setIo(answer.io ?? null); })
    .catch(() => setBooks(null)), [device.id]);
  useEffect(() => { if (direct) void read(); }, [direct, read]);
  const readers = io?.readers ?? null;
  return (
    <>
      <PaneTitle title={device.relayOnline === true ? readers && !readers.length ? t("没有连接读卡器") : t("读卡器已连接") : device.relayOnline === false ? t("未连接") : direct ? t("连接状态未知") : t("通过外部中继连接")}>
        {io?.version ? `HINATA IO ${io.version}` : "HINATA IO"}
      </PaneTitle>
      {direct && (
        <Section>
          {readers?.map((reader, index) => (
            <Row key={reader.chipId ?? index} label={readers.length > 1 ? t("读卡器 {count}", { count: index + 1 }) : t("读卡器")} note={io?.online ? undefined : t("离线，显示最后上报的信息")}>
              <code className="break-all text-xs text-[var(--admin-muted)]">{[reader.firmwareTimestamp, reader.commitHash].filter(Boolean).join("-") || "—"}</code>
            </Row>
          ))}
          <Row label={t("机台账本")} note={books === undefined ? t("读取中…")
            : books === null ? t("未上报币数（游戏没有 sysfile.dat，或 IO 版本太旧）")
            : "error" in books ? t("币数读取失败：{error}", { error: books.error })
            : t("当前 {credit} 币，累计投币 {coins}", { credit: books.players[0]?.credit ?? 0, coins: books.bookkeeping.totalCoin })}>
            {canOperate && (
              <button type="button" className={plainButton} disabled={!!task.busy} onClick={() => void task.run("books", async () => {
                setBooks((await api<{ cabinet: Books }>(`/api/v1/merchant/machines/${device.id}/cabinet/refresh`, { method: "POST" })).cabinet);
                void reload();
              })}><RefreshCw size={14} className={task.busy ? "animate-spin" : ""} aria-hidden="true" />{t("重新读取")}</button>
            )}
          </Row>
          <TaskResult error={task.error} message="" />
        </Section>
      )}
      {canManage && (
        <>
          <Section title="设置"><ConfigSection context={context} panes={["hinata_io"]} /></Section>
          <RemoveCapability context={context} capability="hinata_io" label="移除读卡器" question="之后不能再刷卡，也读不到机台里的币数。" onRemoved={onRemoved} />
        </>
      )}
    </>
  );
}

export function IotPane({ context, onRemoved }: PaneProps) {
  const { t } = useI18n();
  const { device, canManage } = context;
  return (
    <>
      <PaneTitle title={t(device.iotOnline === true ? "控制器在线" : device.iotOnline === false ? "控制器离线" : "控制器状态未知")}>
        {[device.iotModel, device.iotVersion && `v${device.iotVersion}`].filter(Boolean).join("，") || null}
      </PaneTitle>
      {canManage && (
        <>
          <Section title="设置"><ConfigSection context={context} panes={["iot"]} /></Section>
          <RemoveCapability context={context} capability="iot" label="移除 IoT 控制器" question="它的令牌会失效，由它控制的引脚不再可用。" onRemoved={onRemoved} />
        </>
      )}
    </>
  );
}
