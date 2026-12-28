import { DoorManagement } from "./DoorManagement";
import { useMerchant } from "./shared";
import { Notice, PaneTitle, Row, SaveBar, Section, Switch, TaskResult, field, plainButton, primaryButton, quietButton } from "./resource/ui";
import { useCallback, useEffect, useState } from "react";
import { Battery, BatteryWarning, KeyRound, Lock, RefreshCw } from "lucide-react";
import {
  Api,
  ApiError,
  type DoorPassageModeConfig,
  type DoorSummary,
  type Resource,
  type TTLockGateway,
  type TTLockRecordView,
} from "../../api";
import { useI18n } from "../../i18n";
import { date, staffMessage, useCopy } from "./shared";

const ALL_DAYS = [1, 2, 3, 4, 5, 6, 7] as const;
const WEEKDAY_LABELS: Readonly<Record<number, string>> = {
  1: "周一",
  2: "周二",
  3: "周三",
  4: "周四",
  5: "周五",
  6: "周六",
  7: "周日",
};

function minutesToTime(minutes: number | null | undefined, fallback: string): string {
  if (typeof minutes !== "number" || !Number.isFinite(minutes)) return fallback;
  const clamped = Math.max(0, Math.min(1439, Math.trunc(minutes)));
  const hh = String(Math.floor(clamped / 60)).padStart(2, "0");
  const mm = String(clamped % 60).padStart(2, "0");
  return `${hh}:${mm}`;
}

function timeToMinutes(value: string): number | null {
  const match = /^(\d{2}):(\d{2})$/.exec(value);
  if (!match) return null;
  const hours = Number(match[1]);
  const mins = Number(match[2]);
  if (hours < 0 || hours > 23 || mins < 0 || mins > 59) return null;
  return hours * 60 + mins;
}

function extractRetrySeconds(error: unknown): number | null {
  if (!(error instanceof ApiError) || !error.details || typeof error.details !== "object") {
    return null;
  }
  const raw = (error.details as { retryAfterSeconds?: unknown }).retryAfterSeconds;
  return typeof raw === "number" && Number.isFinite(raw) && raw > 0
    ? Math.ceil(raw)
    : null;
}

type DoorRecordsPage = {
  records: TTLockRecordView[];
  pageNo: number;
  pageSize: number;
  pages: number;
  total: number;
};

export type DoorView = "lock" | "hours" | "credentials" | "records";

/**
 * A TTLock door, one view at a time. It stays mounted from one to the other, so what TTLock was
 * asked for, and how long until it may be asked again, is kept.
 */
export function DoorControls({
  device,
  actionNames,
  busy,
  disabled,
  onSendAction,
  onSummaryChange,
  onChanged,
  view,
  brief = false,
  actionError,
  actionMessage,
  onRecords,
}: {
  view: DoorView;
  /** Just the lock and its buttons. */
  brief?: boolean;
  /** What the last action answered. */
  actionError: string;
  actionMessage: string;
  onRecords: () => void;
  device: Resource;
  actionNames: string[];
  busy: string;
  disabled: boolean;
  onSendAction: (
    action: string,
    extra?: Record<string, unknown>,
  ) => Promise<{ temporaryPassword?: string } | null>;
  onSummaryChange?: (summary: DoorSummary | null) => void;
  onChanged: () => void;
}) {
  const { t } = useI18n();
  const { can } = useMerchant();
  const canManageDoor = can("resources.manage");
  const canOperate = can("resources.operate");
  const [advancedPassage, setAdvancedPassage] = useState(false);
  const [copyState, copy] = useCopy();

  const [configured, setConfigured] = useState(true);
  // Nothing else is asked of TTLock before it is known that the shop has an account there.
  const [ready, setReady] = useState(false);
  const [summary, setSummary] = useState<DoorSummary | null>(device.door ?? null);
  const [gateways, setGateways] = useState<TTLockGateway[]>([]);
  const [cloudError, setCloudError] = useState("");
  const [refreshError, setRefreshError] = useState("");
  const [refreshing, setRefreshing] = useState<"" | "cloud" | "battery" | "open_state">("");
  const [batteryCooldown, setBatteryCooldown] = useState(0);
  const [openStateCooldown, setOpenStateCooldown] = useState(0);
  const [tempCode, setTempCode] = useState("");

  // Passage mode draft
  const [pmEnabled, setPmEnabled] = useState(device.door?.passageMode?.enabled ?? false);
  const [pmAllDay, setPmAllDay] = useState(device.door?.passageMode?.isAllDay ?? true);
  const [pmStart, setPmStart] = useState(minutesToTime(device.door?.passageMode?.startMinutes, "09:00"));
  const [pmEnd, setPmEnd] = useState(minutesToTime(device.door?.passageMode?.endMinutes, "22:00"));
  const [pmDays, setPmDays] = useState<number[]>(
    device.door?.passageMode?.weekDays?.length
      ? device.door.passageMode.weekDays
      : [...ALL_DAYS],
  );
  const [pmError, setPmError] = useState("");

  // Lazy-loaded records
  const [recordsLoading, setRecordsLoading] = useState(false);
  const [recordsError, setRecordsError] = useState("");
  const [recordsPage, setRecordsPage] = useState<DoorRecordsPage | null>(null);

  const applySummary = useCallback(
    (next: DoorSummary | null) => {
      setSummary(next);
      onSummaryChange?.(next);
      if (next?.passageMode) {
        setPmEnabled(next.passageMode.enabled);
        setPmAllDay(next.passageMode.isAllDay);
        setPmStart(minutesToTime(next.passageMode.startMinutes, "09:00"));
        setPmEnd(minutesToTime(next.passageMode.endMinutes, "22:00"));
        setPmDays(next.passageMode.weekDays.length ? next.passageMode.weekDays : [...ALL_DAYS]);
      }
    },
    [onSummaryChange],
  );

  // Sync cloud details when modal opens (cloud cache / gateway / passage config only; never BLE polling)
  useEffect(() => {
    let active = true;
    setSummary(device.door ?? null);
    setGateways([]);
    setCloudError("");
    setRefreshError("");
    setTempCode("");
    setRecordsPage(null);
    setRecordsError("");
    void Api
      .doorSummary(device.id, { sync: "cloud" })
      .then((res) => {
        if (!active) return;
        setConfigured(res.configured);
        setReady(true);
        setGateways(res.gateways);
        setCloudError(res.cloudError ?? "");
        applySummary(res.summary);
      })
      .catch((err) => {
        if (!active) return;
        setCloudError(err instanceof Error ? staffMessage(err) : t("无法读取门锁状态"));
      });
    return () => {
      active = false;
    };
    // Re-sync cloud summary only when switching to another door resource, not on every parent poll reload.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [device.id]);

  useEffect(() => {
    if (batteryCooldown <= 0) return;
    const id = window.setInterval(() => {
      setBatteryCooldown((prev) => (prev > 1 ? prev - 1 : 0));
    }, 1000);
    return () => window.clearInterval(id);
  }, [batteryCooldown]);

  useEffect(() => {
    if (openStateCooldown <= 0) return;
    const id = window.setInterval(() => {
      setOpenStateCooldown((prev) => (prev > 1 ? prev - 1 : 0));
    }, 1000);
    return () => window.clearInterval(id);
  }, [openStateCooldown]);

  async function handleRefresh(mode: "cloud" | "battery" | "open_state") {
    if (disabled || refreshing) return;
    setRefreshing(mode);
    setRefreshError("");
    setCloudError("");
    try {
      const res = await Api.doorRefresh(device.id, mode);
      if (res.gateways) setGateways(res.gateways);
      if (res.cloudError) setCloudError(res.cloudError);
      applySummary(res.summary);
      onChanged();
    } catch (err) {
      if (err instanceof ApiError) {
        if (err.code === "TTLOCK_BATTERY_COOLDOWN") {
          setBatteryCooldown(extractRetrySeconds(err) ?? 60);
        } else if (err.code === "TTLOCK_OPEN_STATE_COOLDOWN") {
          setOpenStateCooldown(extractRetrySeconds(err) ?? 15);
        }
      }
      setRefreshError(err instanceof Error ? staffMessage(err) : t("门锁刷新失败"));
    } finally {
      setRefreshing("");
    }
  }

  async function loadRecords(pageNo = 1) {
    if (recordsLoading) return;
    setRecordsLoading(true);
    setRecordsError("");
    try {
      const res = await Api.doorRecords(device.id, { pageNo, pageSize: 15, days: 7 });
      setRecordsPage(res);
    } catch (err) {
      setRecordsError(err instanceof Error ? staffMessage(err) : t("读取门锁开锁记录失败"));
    } finally {
      setRecordsLoading(false);
    }
  }

  // Read from TTLock when they come into view, once per lock; refreshing is up to whoever looks.
  const wantRecords = ready && configured && !brief && (view === "lock" || view === "records");
  useEffect(() => {
    if (wantRecords && !recordsPage && !recordsError && !recordsLoading) void loadRecords(1);
  }, [wantRecords, recordsPage, recordsError, recordsLoading]);

  async function handleDoorAction(action: string) {
    setRefreshError("");
    const res = await onSendAction(action);
    if (res?.temporaryPassword) {
      setTempCode(res.temporaryPassword);
    }
  }

  async function savePassageMode() {
    setPmError("");
    let startMinutes: number | null = null;
    let endMinutes: number | null = null;
    if (pmEnabled && !pmAllDay) {
      startMinutes = timeToMinutes(pmStart);
      endMinutes = timeToMinutes(pmEnd);
      if (startMinutes === null || endMinutes === null || endMinutes <= startMinutes) {
        setPmError(t("结束时间须晚于开始时间"));
        return;
      }
    }
    const payload: DoorPassageModeConfig = {
      enabled: pmEnabled,
      isAllDay: pmAllDay,
      startMinutes,
      endMinutes,
      weekDays: pmDays.length ? pmDays : [...ALL_DAYS],
    };
    const res = await onSendAction("door.passage_mode", { passageMode: payload });
    if (res) {
      if (summary) {
        applySummary({ ...summary, passageMode: payload });
      }
    }
  }

  const noGateway = summary?.hasGateway === false;
  const remoteDisabledByFeature = summary?.features?.remoteUnlock === false;
  const passageDisabledByFeature = summary?.features?.passageMode === false;
  const gatewayBlocked = !configured || noGateway;

  const hasUnlock = actionNames.includes("door.unlock");
  const hasLock = actionNames.includes("door.lock");
  const hasTempPwd = actionNames.includes("door.open");
  const hasPassage = actionNames.includes("door.passage_mode");

  const onlineGateways = gateways.filter((g) => g.isOnline);

  const temporary = tempCode && (
    <Notice tone="ok" action={<button type="button" className={plainButton} onClick={() => copy(tempCode)}>{t(copyState === "copied" ? "已复制" : "复制")}</button>}>
      {t("3 分钟临时开门密码")} <span className="select-all font-mono text-lg font-semibold tracking-wider">{tempCode}</span>
    </Notice>
  );
  const problem = !configured
    ? t("店铺还没有连接 TTLock 账号，请在「设置 → 设备与连接」中连接。")
    : noGateway
      ? t("这把锁没有绑定网关，只能生成临时密码。")
      : remoteDisabledByFeature
        ? t("这把锁没有开启「远程开锁」，请在通通锁 App 的门锁设置里开启。")
        : "";
  const records = (limit?: number) => (
    <>
      {recordsError && <Notice tone="bad">{recordsError}</Notice>}
      {!recordsPage && !recordsError && <p className="rw-note py-3">{t(configured ? "读取中…" : "没有记录")}</p>}
      {recordsPage && !recordsPage.records.length && <p className="rw-note py-3">{t("近 7 天没有人开锁")}</p>}
      {recordsPage?.records.slice(0, limit).map((one, index) => (
        <div key={`${one.recordId ?? "row"}-${one.lockDate}-${index}`} className="rw-row !min-h-[46px]">
          <div className="min-w-0 flex-1">
            {one.username || t("未知")}
            <span className="ml-2.5 text-[13px] text-[var(--admin-muted)]">{one.recordTypeLabel}</span>
            {!one.success && <span className="ml-2.5 text-[13px] text-[var(--admin-fail)]">{t("失败")}</span>}
          </div>
          <span className="shrink-0 text-[13px] tabular-nums text-[var(--admin-muted)]">{date(one.lockAt)}</span>
        </div>
      ))}
    </>
  );

  if (view === "records") return (
    <>
      <PaneTitle title={t("开锁记录")} action={
        <button type="button" className={plainButton} disabled={recordsLoading || !configured} onClick={() => void loadRecords(recordsPage?.pageNo ?? 1)}>
          <RefreshCw size={14} className={recordsLoading ? "animate-spin" : ""} aria-hidden="true" />{t("刷新")}
        </button>
      }>{recordsPage ? t("近 7 天，共 {count} 条", { count: recordsPage.total }) : t("近 7 天")}</PaneTitle>
      <div className="mt-4">{records()}</div>
      {recordsPage && recordsPage.pages > 1 && (
        <div className="mt-3 flex items-center justify-between gap-2">
          <button type="button" className={plainButton} disabled={recordsLoading || recordsPage.pageNo <= 1} onClick={() => void loadRecords(recordsPage.pageNo - 1)}>{t("上一页")}</button>
          <span className="text-[13px] tabular-nums text-[var(--admin-muted)]">{recordsPage.pageNo} / {recordsPage.pages}</span>
          <button type="button" className={plainButton} disabled={recordsLoading || recordsPage.pageNo >= recordsPage.pages} onClick={() => void loadRecords(recordsPage.pageNo + 1)}>{t("下一页")}</button>
        </div>
      )}
    </>
  );

  if (view === "credentials") return (
    <>
      <PaneTitle title={t("密码与卡片")}>{t("长期密码、IC 卡、指纹和门锁自身的设置")}</PaneTitle>
      <div className="mt-4">
        <DoorManagement key={device.id} deviceId={device.id} disabled={disabled || !!busy} onChanged={(command) => {
          if (command === "passage.set") setAdvancedPassage(true);
          onChanged();
          if (command === "passage.set" || command.startsWith("lock.") || command.startsWith("setting.")) void handleRefresh("cloud");
        }} />
      </div>
    </>
  );

  if (view === "hours") {
    const advanced = advancedPassage || !!summary?.passageMode?.advanced;
    const passageOff = disabled || !!busy || gatewayBlocked || passageDisabledByFeature || !hasPassage;
    const stored = summary?.passageMode;
    const draft = JSON.stringify([pmEnabled, ...(pmEnabled ? [pmAllDay, ...(pmAllDay ? [] : [pmStart, pmEnd]), pmDays] : [])]);
    const now = JSON.stringify([stored?.enabled ?? false, ...(stored?.enabled ? [stored.isAllDay, ...(stored.isAllDay ? [] : [minutesToTime(stored.startMinutes, "09:00"), minutesToTime(stored.endMinutes, "22:00")]), stored.weekDays.length ? stored.weekDays : [...ALL_DAYS]] : [])]);
    return (
      <>
        <PaneTitle title={t(advanced ? "常开时段" : stored?.enabled ? "已设置常开" : "常开已关闭")}>{t("在这些时间里，门一直开着，不用开锁。")}</PaneTitle>
        <div className="mt-4">
          {advanced ? (
            <Notice>{t(canManageDoor ? "这把锁设置了多个常开时段或自动开锁，请在「密码与卡片」里查询和修改。" : "这把锁设置了多个常开时段或自动开锁。")}</Notice>
          ) : (
            <>
              <Row label={t("常开")} note={passageDisabledByFeature ? t("这把锁不支持常开。") : gatewayBlocked ? problem : undefined}>
                <Switch label={t("常开")} checked={pmEnabled} disabled={passageOff} onChange={(on) => { setPmEnabled(on); setPmError(""); }} />
              </Row>
              {pmEnabled && !passageDisabledByFeature && (
                <>
                  <Row label={t("全天")}>
                    <Switch label={t("全天")} checked={pmAllDay} disabled={passageOff} onChange={(on) => { setPmAllDay(on); setPmError(""); }} />
                  </Row>
                  {!pmAllDay && (
                    <Row label={t("时间")}>
                      <input type="time" className={field} aria-label={t("开始时间")} value={pmStart} disabled={passageOff} onChange={(event) => { setPmStart(event.target.value); setPmError(""); }} />
                      <span aria-hidden="true">–</span>
                      <input type="time" className={field} aria-label={t("结束时间")} value={pmEnd} disabled={passageOff} onChange={(event) => { setPmEnd(event.target.value); setPmError(""); }} />
                    </Row>
                  )}
                  <Row wide label={t("哪几天")}>
                    <span className="flex flex-wrap gap-1.5">
                      {ALL_DAYS.map((day) => (
                        <button key={day} type="button" className="focus-ring rw-chip" aria-pressed={pmDays.includes(day)} disabled={passageOff}
                          onClick={() => setPmDays((previous) => previous.includes(day) ? previous.filter((one) => one !== day) : [...previous, day].sort((a, b) => a - b))}>
                          {t(WEEKDAY_LABELS[day]!)}
                        </button>
                      ))}
                    </span>
                  </Row>
                </>
              )}
              <SaveBar shown={draft !== now} busy={busy === "door.passage_mode"} error={pmError || actionError} problem={passageOff && !busy ? t("现在不能修改") : pmEnabled && !pmDays.length ? t("请至少选择一天") : null}
                onSave={() => void savePassageMode()} onReset={() => { setPmError(""); applySummary(summary); if (!summary?.passageMode) { setPmEnabled(false); } }} />
            </>
          )}
        </div>
      </>
    );
  }

  const gatewayText = gateways.length
    ? onlineGateways.length ? t("网关在线") : t("网关离线")
    : summary?.hasGateway === true ? t("已绑定网关") : summary?.hasGateway === false ? t("没有网关") : "";
  const battery = summary?.electricQuantity;
  return (
    <>
      <PaneTitle title={summary?.openState === "locked" ? t("已上锁") : summary?.openState === "unlocked" ? t("没有上锁") : t("锁的状态未知")}>
        <span className={`inline-flex items-center gap-1.5 ${summary?.lowBattery ? "text-[var(--admin-fail)]" : ""}`}>
          {summary?.lowBattery ? <BatteryWarning size={17} aria-hidden="true" /> : <Battery size={17} aria-hidden="true" />}
          {[battery !== null && battery !== undefined ? t("电量 {pct}%", { pct: battery }) : t("电量未知"), gatewayText].filter(Boolean).join("，")}
        </span>
      </PaneTitle>
      {canOperate && (
        <div className="rw-ops mt-5">
          {hasUnlock && (
            <button type="button" className={primaryButton} disabled={disabled || !!busy || gatewayBlocked || remoteDisabledByFeature} onClick={() => void handleDoorAction("door.unlock")}>
              {t(busy === "door.unlock" ? "开锁中…" : "远程开锁")}
            </button>
          )}
          {hasTempPwd && (
            <button type="button" className={plainButton} disabled={disabled || !!busy || !configured} onClick={() => void handleDoorAction("door.open")}>
              <KeyRound size={16} aria-hidden="true" />{t(busy === "door.open" ? "生成中…" : "3 分钟临时密码")}
            </button>
          )}
          {hasLock && (
            <button type="button" className={plainButton} disabled={disabled || !!busy || gatewayBlocked || remoteDisabledByFeature} onClick={() => void handleDoorAction("door.lock")}>
              <Lock size={15} aria-hidden="true" />{t(busy === "door.lock" ? "闭锁中…" : "远程闭锁")}
            </button>
          )}
        </div>
      )}
      <div className="mt-3 grid gap-2.5">
        {temporary}
        {problem && <Notice>{problem}</Notice>}
        <TaskResult error={actionError || refreshError || cloudError} message={tempCode ? "" : actionMessage} />
      </div>
      {!brief && (
        <>
          <Section title="最近开锁" action={<button type="button" className={quietButton} onClick={onRecords}>{t("全部记录")}</button>}>{records(5)}</Section>
          <Section title="状态">
            <Row label={t("锁舌")} note={summary?.openStateUpdatedAt ? t("{time} 读取", { time: date(summary.openStateUpdatedAt) }) : undefined}>
              <button type="button" className={plainButton} disabled={disabled || !!refreshing || gatewayBlocked || openStateCooldown > 0} onClick={() => void handleRefresh("open_state")}>
                {refreshing === "open_state" ? t("查询中…") : openStateCooldown > 0 ? t("{seconds} 秒后可查", { seconds: openStateCooldown }) : t("重新查询")}
              </button>
            </Row>
            <Row label={t("电量")} note={summary?.electricUpdatedAt ? t("{time} 读取", { time: date(summary.electricUpdatedAt) }) : undefined}>
              <button type="button" className={plainButton} disabled={disabled || !!refreshing || !configured || batteryCooldown > 0} onClick={() => void handleRefresh("battery")}>
                {refreshing === "battery" ? t("读取中…") : batteryCooldown > 0 ? t("{seconds} 秒后可查", { seconds: batteryCooldown }) : t("重新查询")}
              </button>
            </Row>
            <Row label={t("门锁信息")} note={[summary?.modelNum, summary?.firmwareRevision, ...gateways.map((one) => `${one.gatewayName || one.gatewayMac}（${t(one.isOnline ? "在线" : "离线")}）`)].filter(Boolean).join("，") || undefined}>
              <button type="button" className={plainButton} disabled={disabled || !!refreshing || !configured} onClick={() => void handleRefresh("cloud")}>
                <RefreshCw size={14} className={refreshing === "cloud" ? "animate-spin" : ""} aria-hidden="true" />{t("同步")}
              </button>
            </Row>
          </Section>
        </>
      )}
    </>
  );
}
