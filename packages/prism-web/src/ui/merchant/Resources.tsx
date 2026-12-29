import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import {
  AirVent,
  Battery,
  BatteryWarning,
  Coins,
  Cpu,
  CreditCard,
  Gamepad2,
  History,
  Keyboard,
  LayoutGrid,
  Lock,
  Monitor,
  MoreHorizontal,
  Pencil,
  Plus,
  Power,
  QrCode,
  RefreshCw,
  Timer,
} from "lucide-react";
import type { Resource, ResourceGroup, ResourceOccupancyView } from "../../api";
import { climateModeIcon, climateSummary } from "../ClimateControls";
import { ShopOperationHistory } from "./OperationHistory";
import { useI18n } from "../../i18n";
import { billTime } from "../bill-time";
import {
  segment,
  Modal,
  State,
  button,
  buttonQuiet,
  primary,
  useMerchant,
} from "./shared";
import {
  capabilityOrder,
  deviceActions,
  hasResourceLink,
  resourceCapabilities,
  isDirectConnect,
  type CapabilityId,
} from "./resource-capabilities";
import { ResourceEditor } from "./ResourceEditor";
import { ResourceGroupEditor, useBillablePlans, useResourceGroups } from "./ResourceGroups";
import { ResourceQR } from "./resource/ResourceQR";
import { useResourceBoard } from "./resource/use-resource-board";
import { resourcePath } from "./resource/items";
import type { BoardState } from "./board-state";
import { isMijia } from "./MijiaFields";
import { HaWatchersPanel } from "./HaWatchers";
import { useAuth } from "../AuthContext";
import { stayLength, tileView, type Tone } from "./resource-tile";

type Filter = "all" | CapabilityId | "unconfigured";

/** The type filter's label for each capability. */
const capabilityLabels: Record<CapabilityId, string> = {
  power: "电源",
  climate: "空调",
  hinata_io: "刷卡",
  keys: "按键",
  coin: "投币",
  host: "启动器",
  iot: "IoT 控制器",
  door: "门锁",
  table: "桌游",
  shop: "小卖铺",
};

export function ResourcesPage() {
  const { shopId, shopCode, can } = useMerchant();
  const canManage = can("resources.manage");
  const canOperate = can("resources.operate");
  const canAudit = can("audit.read");
  const { user } = useAuth();
  const plans = useBillablePlans(shopCode);
  const { t } = useI18n();
  const {
    devices, error, load, states, statesFailed, watchers, setWatchers, occupancy, powerOffAt,
    refresh, refreshing, hasStateDevices, hasConnections,
  } = useResourceBoard(shopId);
  const navigate = useNavigate();
  const open = (device: Resource, at?: string) => navigate(resourcePath(shopCode, device.id, at));
  // The group a new resource is added to.
  const [adding, setAdding] = useState<string | null>(null);
  const [groupEditing, setGroupEditing] = useState<ResourceGroup | "new" | null>(null);
  const [qr, setQR] = useState<Resource | null>(null);
  const [globalHistory, setGlobalHistory] = useState(false);
  const [editorLocked, setEditorLocked] = useState(false);
  const [filter, setFilter] = useState<Filter>("all");
  const resourceGroups = useResourceGroups(shopId);
  const [params, setParams] = useSearchParams();
  // The setup guide links here with `?add=1` to open the editor directly.
  useEffect(() => {
    if (params.get("add") !== "1") return;
    if (canManage) setAdding("default");
    const next = new URLSearchParams(params);
    next.delete("add");
    setParams(next, { replace: true });
  }, [params, setParams, canManage]);
  // Card cabinets still behind an external relay: the page suggests moving them to a direct connection.
  const relayed = useMemo(
    () => (devices ?? []).filter((device) => resourceCapabilities(device).hinata_io && !isDirectConnect(device)),
    [devices],
  );
  const counts = useMemo(() => {
    const result: Record<string, number> = { all: devices?.length ?? 0 };
    for (const device of devices ?? []) {
      const caps = resourceCapabilities(device);
      for (const id of capabilityOrder) if (caps[id]) result[id] = (result[id] ?? 0) + 1;
      if (!Object.values(caps).some(Boolean))
        result.unconfigured = (result.unconfigured ?? 0) + 1;
    }
    return result;
  }, [devices]);
  const matches = (device: Resource) => {
    if (filter === "all") return true;
    const caps = resourceCapabilities(device);
    if (filter === "unconfigured") return !Object.values(caps).some(Boolean);
    return caps[filter];
  };
  const planName = (id: string | null) => plans.find((plan) => plan.id === id)?.name ?? null;
  // Every resource sits in its group; the shop's default group comes first. A resource whose
  // group is not listed (the groups could not be read) is shown in the default group.
  const listed = new Set((resourceGroups.groups ?? []).map((group) => group.id));
  const groupOf = (device: Resource) => {
    const id = device.resourceGroupId ?? "default";
    return listed.has(id) ? id : "default";
  };
  const sections = (resourceGroups.groups ?? []).map((group) => ({
    group,
    resources: (devices ?? []).filter((device) => groupOf(device) === group.id && matches(device)),
  }));
  const reloadAll = () => {
    void load();
    void resourceGroups.reload();
    window.dispatchEvent(new Event("prism-shop-settings"));
  };
  return (
    <div className="grid gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div
          className="flex flex-wrap gap-1.5"
          role="group"
          aria-label={t("资源类型")}
        >
          {(
            [
              ["all", "全部"],
              ...capabilityOrder.map((id) => [id, capabilityLabels[id]] as const),
              ["unconfigured", "未配置"],
            ] as [Filter, string][]
          ).filter(([key]) => key === "all" || counts[key]).map(([key, label]) => (
            <button
              key={key}
              type="button"
              className={`focus-ring admin-chip ${filter === key ? "is-active" : ""}`}
              aria-pressed={filter === key}
              onClick={() => setFilter(key)}
            >
              {t(label)}
              {counts[key] ? (
                <span className="opacity-70 tabular-nums">{counts[key]}</span>
              ) : null}
            </button>
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {canAudit && (
          <button
            type="button"
            className={button}
            onClick={() => setGlobalHistory(true)}
          >
            <History size={15} aria-hidden="true" />
            {t("操作记录")}
          </button>
          )}
          {(hasStateDevices || hasConnections) && (
            <button
              type="button"
              className={button}
              disabled={refreshing || (hasStateDevices && states === null && !statesFailed)}
              onClick={() => void refresh()}
            >
              <RefreshCw size={14} className={refreshing ? "animate-spin" : ""} aria-hidden="true" />
              {t("刷新设备状态")}
            </button>
          )}
          {canManage && (
            <button data-tour="resources-add-group" className={primary} onClick={() => setGroupEditing("new")}>
              <Plus size={16} />
              {t("添加资源组")}
            </button>
          )}
        </div>
      </div>
      {canManage && relayed.length > 0 && (
        <section className="grid gap-2 rounded-2xl bg-[var(--admin-nav-on)]/50 p-4 text-sm" aria-label={t("建议改为直连")}>
          <p className="font-medium text-[var(--admin-text)]">{t("这些刷卡机台还在用外部中继，建议改为直连本平台")}</p>
          <p className="text-[var(--admin-muted)]">
            {t("直连不用另外部署和维护中继服务，刷卡、投币和在线状态都由平台直接处理。在资源的「刷卡 · HINATA IO」里选「直连本平台」，签发设备令牌后把它填进机台。")}
          </p>
          <div className="flex flex-wrap gap-2">
            {relayed.map((device) => (
              <button key={device.id} type="button" className={`${button} !min-h-8 !px-3 !py-1 !text-xs`} onClick={() => open(device, "reader")}>
                {device.name}
              </button>
            ))}
          </div>
        </section>
      )}
      {/* A Mijia account is watched by the platform itself, so only Home Assistant needs watchers. */}
      {watchers && (devices ?? []).some((device) => [device.homeAssistant, device.climate].some((bound) => bound && !isMijia(bound.connectionId ?? ""))) && (
        <HaWatchersPanel
          shopId={shopId}
          watchers={watchers}
          devices={devices ?? []}
          // The number of watchers is the platform administrator's, for this one shop.
          canEdit={user?.role === "admin"}
          onLimit={(limit) => setWatchers((current) => (current ? { ...current, limit } : current))}
        />
      )}
      {resourceGroups.error && (
        <p role="alert" className="flex flex-wrap items-center gap-3 text-sm text-coral">
          {t("资源组读取失败，资源暂按默认资源组显示")}
          <button type="button" className="underline" onClick={() => void resourceGroups.reload()}>{t("重试")}</button>
        </p>
      )}
      {!devices || !resourceGroups.groups ? (
        <State error={error} />
      ) : (
        sections
          .filter(({ resources }) => filter === "all" || resources.length > 0)
          .map(({ group, resources }) => {
            const plan = planName(group.defaultPricingConfigId);
            return (
              <section
                key={group.id}
                data-tour={group.isDefault ? "resources-default-group" : undefined}
                className="grid gap-3"
                aria-label={t(group.name)}
              >
                <header className="flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-[var(--admin-outline-soft)] pb-2.5">
                  <h3 className="text-[15px] font-medium text-[var(--admin-text)]">{t(group.name)}</h3>
                  {/* Groups that could not be read are not described, nor edited from a stand-in. */}
                  {!resourceGroups.error && <span className="flex flex-wrap items-center gap-2 text-xs text-[var(--admin-muted)]">
                    <span className={`admin-badge ${plan ? "" : "is-fail"}`}>{plan ?? t("未设置计费方案")}</span>
                    <span>{t("{count} 个资源", { count: group.resourceCount })}</span>
                    {!group.enabled && <span className="admin-badge is-fail">{t("已停用")}</span>}
                  </span>}
                  {canManage && (
                    <span className="ml-auto flex items-center gap-1.5">
                      {!resourceGroups.error && <button type="button" className={`${buttonQuiet} !min-h-8 !px-3 !text-xs`} onClick={() => setGroupEditing(group)}>
                        <Pencil size={13} aria-hidden="true" />
                        {t("编辑")}
                      </button>}
                      <button
                        type="button"
                        data-tour={group.isDefault ? "resources-add-btn" : undefined}
                        className={`${button} !min-h-8 !px-3.5 !py-1 !text-xs`}
                        onClick={() => setAdding(group.id)}
                      >
                        <Plus size={14} aria-hidden="true" />
                        {t("添加资源")}
                      </button>
                    </span>
                  )}
                </header>
                {resources.length ? (
                  <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
                    {resources.map((device) => (
                      <ResourceCard
                        key={device.id}
                        device={device}
                        canManage={canManage}
                        canOperate={canOperate}
                        state={states?.[device.id] ?? null}
                        occupancy={occupancy[device.id]}
                        powerOffAt={powerOffAt[device.id]}
                        stateFailed={statesFailed && states === null}
                        playerHref={(playerId) => `/merchant/${segment(shopCode)}/dashboard?player=${segment(playerId)}`}
                        onAct={() => open(device)}
                        onQR={() => setQR(device)}
                        onHistory={() => open(device, "records")}
                        onEdit={() => open(device, "setup")}
                        onConfigure={() => open(device, "add")}
                      />
                    ))}
                  </div>
                ) : (
                  <p className="rounded-xl border border-dashed border-ink/15 px-5 py-6 text-center text-sm text-ink/50">
                    {t(group.isDefault && !devices.length
                      ? "一个资源对应店里一样玩家扫码就能用的东西：一台机台、一扇门、一张桌游桌，或者只是墙上的一张二维码。"
                      : "没有资源")}
                  </p>
                )}
              </section>
            );
          })
      )}
      {globalHistory && (
        <Modal
          title="事件日志"
          close={() => setGlobalHistory(false)}
          wide
        >
          <ShopOperationHistory shopId={shopId} shopCode={shopCode} devices={devices ?? []} />
        </Modal>
      )}
      {adding && (
        <Modal
          title="添加资源"
          close={() => setAdding(null)}
          dismissDisabled={editorLocked}
          lg
          resizable
          resizeStorageKey="resource-editor"
        >
          <ResourceEditor
            key={adding}
            groupId={adding}
            onLockChange={setEditorLocked}
            done={() => {
              setAdding(null);
              reloadAll();
            }}
          />
        </Modal>
      )}
      {groupEditing && (
        <Modal
          title={groupEditing === "new" ? "添加资源组" : t(groupEditing.name)}
          close={() => setGroupEditing(null)}
        >
          <ResourceGroupEditor
            group={groupEditing === "new" ? undefined : groupEditing}
            done={() => {
              setGroupEditing(null);
              reloadAll();
            }}
          />
        </Modal>
      )}
      {qr && (
        <Modal title="资源二维码" close={() => setQR(null)}>
          <ResourceQR device={qr} />
        </Modal>
      )}
    </div>
  );
}

/** Minutes are enough for a stay or a countdown; the tiles re-render on this. */
function useMinuteClock() {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);
  return now;
}

const toneClass: Record<Tone, string> = {
  on: "bg-mint/15 text-mint",
  off: "bg-ink/[0.06] text-ink/35",
  bad: "bg-coral/15 text-coral",
  unsure: "text-ink/35 ring-1 ring-inset ring-ink/20",
};

/** One small status capsule; a value that is not live keeps its colour but loses its fill. */
function StatusPill({ tone, live = true, label, children }: { tone: Tone; live?: boolean; label: string; children: React.ReactNode }) {
  const hollow = !live && tone !== "unsure";
  return (
    <span
      className={`inline-flex h-6 min-w-6 items-center justify-center gap-1 rounded-full px-1.5 text-xs font-semibold tabular-nums ${
        hollow ? `${tone === "on" ? "text-mint ring-mint/45" : "text-ink/35 ring-ink/20"} ring-1 ring-inset` : toneClass[tone]
      }`}
      role="img"
      title={label}
      aria-label={label}
    >
      {children}
    </span>
  );
}

/** Records and edit, behind the tile's ⋯. The QR code is the way in for players, so it stays out. */
function TileMenu({ name, canWrite, onHistory, onEdit }: {
  name: string;
  canWrite: boolean;
  onHistory: () => void;
  onEdit: () => void;
}) {
  const { t } = useI18n();
  const menu = useRef<HTMLDetailsElement>(null);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return;
    const close = (event: Event) => {
      if (event instanceof KeyboardEvent && event.key !== "Escape") return;
      if (event instanceof PointerEvent && event.target instanceof Node && menu.current?.contains(event.target)) return;
      if (menu.current) menu.current.open = false;
    };
    document.addEventListener("pointerdown", close);
    document.addEventListener("keydown", close);
    return () => {
      document.removeEventListener("pointerdown", close);
      document.removeEventListener("keydown", close);
    };
  }, [open]);
  const item = "flex w-full items-center gap-2 whitespace-nowrap rounded-md px-3 py-2 text-left text-sm hover:bg-ink/5";
  const pick = (action: () => void) => () => {
    if (menu.current) menu.current.open = false;
    action();
  };
  return (
    <details ref={menu} className="relative z-10" onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary
        role="button"
        className="focus-ring grid size-8 cursor-pointer list-none place-items-center rounded-lg text-ink/40 hover:bg-ink/5 hover:text-ink [&::-webkit-details-marker]:hidden"
        aria-label={`${t("更多")} ${name}`}
      >
        <MoreHorizontal size={16} aria-hidden="true" />
      </summary>
      <div className="absolute bottom-full right-0 mb-1 grid min-w-36 rounded-xl border border-ink/10 bg-panel p-1 shadow-soft">
        <button type="button" className={item} onClick={pick(onHistory)}>
          <History size={15} aria-hidden="true" />
          {t("操作记录")}
        </button>
        {canWrite && (
          <button type="button" className={item} onClick={pick(onEdit)}>
            <Pencil size={15} aria-hidden="true" />
            {t("编辑")}
          </button>
        )}
      </div>
    </details>
  );
}

/**
 * A resource as a tile. It is lit while its power is on; the round icon says what it is, the
 * capsules on the right say power, air conditioner and IO, the pills are who is on it, and the
 * bottom row holds credits and the idle power-off. Clicking the tile opens its operations.
 */
function ResourceCard({
  device,
  canManage,
  canOperate,
  state,
  occupancy,
  powerOffAt,
  stateFailed,
  playerHref,
  onAct,
  onQR,
  onHistory,
  onEdit,
  onConfigure,
}: {
  device: Resource;
  canManage: boolean;
  canOperate: boolean;
  /** What the board knows of this device's power and air conditioner; null until it is read. */
  state: BoardState | null;
  /** Who is on it now; absent for a resource nobody occupies (capacity 0). */
  occupancy?: ResourceOccupancyView;
  /** When the idle rules will switch it off; absent unless it is counting down. */
  powerOffAt?: string;
  stateFailed: boolean;
  /** Where a player's own page is: their profile and, while they bill, their bill. */
  playerHref: (playerId: string) => string;
  onAct: () => void;
  onQR: () => void;
  onHistory: () => void;
  onEdit: () => void;
  /** Add the first capability of a resource that has none. */
  onConfigure: () => void;
}) {
  const { t } = useI18n();
  const { timeZone } = useMerchant();
  const now = useMinuteClock();
  const caps = resourceCapabilities(device);
  const enabled = !!device.enabled;
  const configured = Object.values(caps).some(Boolean);
  // Seating a player is a table operation even though the catalog lists no device action for it.
  const hasControls = deviceActions(device).length > 0 || !!caps.table || (!!caps.host && canManage);
  const view = tileView(device, state, occupancy, powerOffAt, stateFailed);
  const TypeIcon = caps.table
    ? LayoutGrid
    : caps.hinata_io
      ? Gamepad2
      : caps.host
        ? Monitor
        : caps.iot
          ? Cpu
          : caps.door
            ? Lock
            : caps.power
              ? Power
              : caps.climate
                ? AirVent
                : caps.keys
                  ? Keyboard
                  : QrCode;
  const open = canOperate && hasControls && enabled ? onAct : onHistory;
  const first = view.seats?.occupants[0];
  const stay = first ? stayLength(first.startedAt, now) : null;
  const ClimateIcon = (view.climate?.mode && climateModeIcon(view.climate.mode)) || AirVent;
  // A value the backend has not said yet is being read; one it said as null is unknown.
  const powerLabel = view.power?.tone === "on" ? t("已开机") : view.power?.tone === "off" ? t("已关机")
    : !stateFailed && state?.power === undefined ? t("读取电源状态…") : t("电源状态未知");
  // Whether a value is followed live is drawn (hollow when not); it is said here, once the board has read it.
  const liveTag = (live: boolean) => (state ? ` · ${t(live ? "实时" : "非实时")}` : "");
  const powerName = view.power ? `${t("电源")} ${powerLabel}${liveTag(view.power.live)}` : "";
  // A power-only device's round icon already says on or off; its capsule would only repeat it.
  const powerPill = !!view.power && (TypeIcon !== Power || !view.power.live || view.power.tone === "unsure");
  const ioLabel = view.io?.tone === "on" ? t("机台在线") : view.io?.tone === "off" ? t("机台离线") : t("连接未知");
  return (
    <article
      className={`admin-card relative flex min-h-44 min-w-0 flex-col gap-2.5 p-4 transition-all hover:shadow-[var(--admin-shadow-hover)] ${enabled ? "" : "opacity-45"}`}
    >
      {/* The whole tile opens its operations; the links and the menu sit above this. */}
      <button
        type="button"
        className="focus-ring absolute inset-0 rounded-2xl"
        aria-label={`${device.name} · ${t(canOperate && hasControls && enabled ? "操作" : "操作记录")}`}
        onClick={open}
      />
      <div className="pointer-events-none relative flex items-start justify-between gap-2">
        <span
          className={`grid size-10 shrink-0 place-items-center rounded-full ${
            view.tone === "bad" ? "bg-coral text-white" : view.tone === "on" ? "bg-mint text-white" : "bg-ink/[0.08] text-ink/50"
          }`}
          {...(view.power && !powerPill ? { role: "img", title: powerName, "aria-label": powerName } : { "aria-hidden": true })}
        >
          <TypeIcon size={19} aria-hidden="true" />
        </span>
        <span className="flex flex-wrap justify-end gap-1">
          {view.power && powerPill && (
            <StatusPill tone={view.power.tone} live={view.power.live} label={powerName}>
              <Power size={13} aria-hidden="true" />
            </StatusPill>
          )}
          {view.climate && (
            <StatusPill tone={view.climate.tone} live={view.climate.live} label={`${t("空调")} ${!stateFailed && state?.climate === undefined ? t("读取空调状态…") : climateSummary(state?.climate ?? null, t)}${liveTag(view.climate.live)}`}>
              <ClimateIcon size={13} aria-hidden="true" />
              {view.climate.temperature !== null && `${view.climate.temperature}°`}
            </StatusPill>
          )}
          {view.io && (
            <StatusPill
              tone={view.io.tone}
              label={view.io.tone === "on" && view.io.readers !== null ? `${ioLabel} · ${t("读卡器 {count}", { count: view.io.readers })}` : ioLabel}
            >
              <Cpu size={13} aria-hidden="true" />
              {view.io.tone === "on" && view.io.readers !== null && (
                <>
                  <span className="mx-0.5 h-3 w-px bg-current opacity-30" aria-hidden="true" />
                  {view.io.readers > 0 ? (
                    Array.from({ length: view.io.readers }, (_, index) => <CreditCard key={index} size={13} aria-hidden="true" />)
                  ) : (
                    <span className="flex items-center gap-0.5 text-coral">
                      <CreditCard size={13} aria-hidden="true" />0
                    </span>
                  )}
                </>
              )}
            </StatusPill>
          )}
          {view.door && view.door.battery !== null && (
            <StatusPill
              tone={view.door.lowBattery ? "bad" : "off"}
              label={t(view.door.lowBattery ? "门锁低电量 {pct}%" : "门锁电量 {pct}%", {
                pct: view.door.battery,
              })}
            >
              {view.door.lowBattery ? (
                <BatteryWarning size={13} aria-hidden="true" />
              ) : (
                <Battery size={13} aria-hidden="true" />
              )}
              {view.door.battery}%
            </StatusPill>
          )}
        </span>
      </div>
      <div className="pointer-events-none relative min-w-0">
        <h3 className={`truncate text-[15px] font-semibold leading-5 ${view.lit ? "" : "text-ink/70"}`}>{device.name}</h3>
        <p className="min-h-4 text-xs leading-4 tabular-nums text-ink/50">
          {!enabled
            ? t("已停用")
            : stay
              ? stay.hours
                ? t("{hours} 时 {minutes} 分", stay)
                : t("{minutes} 分", stay)
              : ""}
        </p>
      </div>
      {view.seats && (
        <div className="relative flex flex-wrap gap-1.5">
          {view.seats.occupants.map((occupant) => (
            <Link
              key={occupant.playerId}
              className={`focus-ring inline-flex h-6 max-w-[7.5rem] items-center truncate rounded-full px-2.5 text-xs font-medium text-mint ${
                occupant.billing === false ? "ring-1 ring-inset ring-mint/45 hover:bg-mint/10" : "bg-mint/15 hover:bg-mint/25"
              }`}
              to={playerHref(occupant.playerId)}
              title={occupant.billing === false ? t("未计费") : undefined}
            >
              {occupant.displayName ?? occupant.playerId}
            </Link>
          ))}
          {Array.from({ length: Math.max(0, view.seats.capacity - view.seats.occupants.length) }, (_, index) => (
            <span key={index} className="pointer-events-none h-6 w-10 rounded-full border-[1.5px] border-dashed border-ink/15" aria-hidden="true" />
          ))}
        </div>
      )}
      {!configured && canManage && (
        <button type="button" className={`${primary} relative z-10 min-h-8 justify-self-start px-3 py-1 text-xs`} onClick={onConfigure}>
          {t("配置能力")}
        </button>
      )}
      <div className="relative mt-auto flex min-h-8 items-center gap-2.5 text-[13px] tabular-nums">
        {view.coins && (
          <span
            className={`pointer-events-none flex shrink-0 items-center gap-1.5 whitespace-nowrap font-semibold ${view.coins.old ? "text-ink/35" : ""}`}
            title={t("机内币数")}
          >
            <Coins size={15} className={view.coins.old ? "" : "text-amber-500"} aria-hidden="true" />
            {view.coins.value}
            {view.coins.cap !== null && <span className="font-normal text-ink/40">/ {view.coins.cap}</span>}
          </span>
        )}
        {view.powerOffAt && (
          <span className="pointer-events-none flex shrink-0 items-center gap-1 whitespace-nowrap font-semibold text-amber-600 dark:text-amber-400" title={t("闲置自动关机")}>
            <Timer size={14} aria-hidden="true" />
            {billTime(view.powerOffAt, timeZone || undefined).time}
          </span>
        )}
        <span className="relative z-10 ml-auto flex items-center gap-0.5">
          {/* Resources without a player link (e.g. a pure bot or pure IoT controller) are not scanned. */}
          {hasResourceLink(caps) && (
            <button
              type="button"
              data-tour="resource-qr-btn"
              className="focus-ring admin-btn-muted inline-flex h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-3 text-xs transition-colors"
              aria-label={`${t("资源二维码")} ${device.name}`}
              onClick={onQR}
            >
              <QrCode size={15} aria-hidden="true" />
              {t("二维码")}
            </button>
          )}
          <TileMenu name={device.name} canWrite={canManage} onHistory={onHistory} onEdit={onEdit} />
        </span>
      </div>
    </article>
  );
}

