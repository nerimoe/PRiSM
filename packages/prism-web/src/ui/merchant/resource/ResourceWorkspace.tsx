import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import {
  AirVent, ArrowLeft, ChevronRight, ClipboardList, Clock, Cpu, DoorOpen, Download, Folder, Gamepad2, History, KeyRound, Lock,
  Monitor, Play, Plus, Power, QrCode, Settings, Terminal, Usb, Users, type LucideIcon,
} from "lucide-react";
import type { Resource } from "../../../api";
import { useI18n } from "../../../i18n";
import { climateSummary } from "../../ClimateControls";
import { DoorControls, type DoorView } from "../DoorControls";
import { HostControls, type HostView } from "../HostControls";
import { deviceActions, resourceCapabilities, type CapabilityId } from "../resource-capabilities";
import { Modal, State, buttonDanger, button, segment, useMerchant } from "../shared";
import { ConfigSection, DeleteResource, RemoveCapability } from "./ConfigSection";
import { GamePane } from "./GamePane";
import { NEW_GAME, NEW_PRODUCT, allItems, firstItem, gameItem, gamesOf, resourceItems, type ItemId } from "./items";
import { KioskPane } from "./KioskPane";
import { ClimatePane, IotPane, PlayPane, PowerPane, ReaderPane } from "./MachinePanes";
import { ProductPane } from "./ProductPane";
import { ResourceQR } from "./ResourceQR";
import { ResourceRecords } from "./ResourceRecords";
import { TablePane } from "./TablePane";
import { Notice, PaneTitle, TaskResult, Tile, UnsavedContext, plainButton } from "./ui";
import { useActions, type PaneContext } from "./use-actions";
import { useKiosk } from "./use-kiosk";
import { BoardChangesContext, changesFor } from "../board-changes";
import { useResourceBoard } from "./use-resource-board";

const FIXED: Partial<Record<ItemId, { icon: LucideIcon; label: string }>> = {
  play: { icon: Gamepad2, label: "投币与刷卡" },
  power: { icon: Power, label: "电源" },
  climate: { icon: AirVent, label: "空调" },
  windows: { icon: Monitor, label: "Windows" },
  kiosk: { icon: Lock, label: "kiosk" },
  reader: { icon: Usb, label: "读卡器" },
  iot: { icon: Cpu, label: "IoT 控制器" },
  files: { icon: Folder, label: "文件" },
  downloads: { icon: Download, label: "下载" },
  terminal: { icon: Terminal, label: "命令行" },
  door: { icon: DoorOpen, label: "门锁" },
  "door-hours": { icon: Clock, label: "常开时段" },
  "door-keys": { icon: KeyRound, label: "密码与卡片" },
  "door-log": { icon: ClipboardList, label: "开锁记录" },
  table: { icon: Users, label: "牌桌" },
  setup: { icon: Settings, label: "名称、计费与占用" },
  qr: { icon: QrCode, label: "二维码" },
  records: { icon: History, label: "记录" },
};
/** Where a capability is found once it has been added. */
const ADDED: Record<CapabilityId, ItemId> = {
  power: "power", climate: "climate", hinata_io: "reader", keys: "play", coin: "play", host: "windows", iot: "iot", door: "door", table: "table", shop: NEW_PRODUCT,
};
const HOST_VIEWS: Partial<Record<ItemId, HostView>> = { windows: "windows", files: "files", downloads: "downloads", terminal: "terminal" };
const DOOR_VIEWS: Partial<Record<ItemId, DoorView>> = { door: "lock", "door-hours": "hours", "door-keys": "credentials", "door-log": "records" };

const PHONE = "(max-width: 767px)";
function usePhone() {
  const [phone, setPhone] = useState(() => window.matchMedia(PHONE).matches);
  useEffect(() => {
    const query = window.matchMedia(PHONE);
    const change = () => setPhone(query.matches);
    query.addEventListener("change", change);
    return () => query.removeEventListener("change", change);
  }, []);
  return phone;
}

/** Whether the machine answers, by the links it has; null when it has none or nothing is known. */
function onlineOf(device: Resource): boolean | null {
  const links = [device.relayOnline, device.hostOnline, device.iotOnline].filter((one) => typeof one === "boolean");
  return links.length ? links.some(Boolean) : null;
}

/**
 * A resource's own page. Everything about it is one list, and what is chosen in the list is both
 * operated and set up on the right. A phone shows the first of them to operate, then the list.
 */
export function ResourceWorkspace() {
  const { resourceId = "" } = useParams();
  const { shopId, shopCode, can } = useMerchant();
  const { t } = useI18n();
  const board = useResourceBoard(shopId);
  // What the hub said of this resource, or of none in particular: another machine's changes are not this page's.
  const changes = useMemo(() => changesFor(board.changes, resourceId), [board.changes, resourceId]);
  const device = board.devices?.find((one) => one.id === resourceId);
  const back = `/merchant/${segment(shopCode)}/resources`;
  if (!device) return board.devices && !board.error
    ? <div className="grid justify-items-center gap-3 py-16 text-sm"><p>{t("没有找到这个资源")}</p><Link className={button} to={back}>{t("返回资源列表")}</Link></div>
    : <State error={board.error} />;
  if (!can("resources.read")) return null;
  return <BoardChangesContext.Provider value={changes}>
    <Workspace key={device.id} device={device} board={board} back={back} />
  </BoardChangesContext.Provider>;
}

function Workspace({ device, board, back }: { device: Resource; board: ReturnType<typeof useResourceBoard>; back: string }) {
  const { t } = useI18n();
  const { shopId, shopCode, can, isOwner } = useMerchant();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const phone = usePhone();
  const canManage = can("resources.manage");
  const canOperate = can("resources.operate");
  const caps = resourceCapabilities(device);
  const groups = useMemo(() => resourceItems(device, { manage: canManage, owner: isOwner }), [device, canManage, isOwner]);
  const items = allItems(groups);
  const asked = params.get("at") as ItemId | null;
  // What a page opened at stays, so that what is being edited never changes underneath when another game starts.
  const opened = useRef<ItemId | null>(null);
  if (!opened.current || !items.includes(opened.current)) opened.current = firstItem(device, groups);
  const chosen = asked && items.includes(asked) ? asked : null;
  // The first screen of a phone edits nothing, and always shows the game that runs.
  const home = phone && !chosen;
  const at = chosen ?? (home ? firstItem(device, groups) : opened.current);

  const kiosk = useKiosk(device.id, isOwner && caps.host);
  const [install, setInstall] = useState<{ step: "choose" | "kiosk" } | null>(null);
  const actions = useActions({ device, onState: (next, askedAt) => board.setDeviceState(device.id, next, askedAt), reload: board.load });

  // --- leaving unsaved changes ---
  const unsaved = useRef(new Set<string>());
  const report = useCallback((key: string, on: boolean) => { if (on) unsaved.current.add(key); else unsaved.current.delete(key); }, []);
  const [leaving, setLeaving] = useState<(() => void) | null>(null);
  const fileUnsaved = useRef(false);
  const leave = (go: () => void) => { if (unsaved.current.size) setLeaving(() => go); else go(); };
  const leavePage = () => { const go = () => navigate(back); if (fileUnsaved.current) setLeaving(() => go); else leave(go); };
  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => { if (unsaved.current.size || fileUnsaved.current) event.preventDefault(); };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, []);
  const show = (next: ItemId | null, replace = false) => {
    const query = new URLSearchParams(params);
    if (next) query.set("at", next); else query.delete("at");
    setParams(query, { replace });
    window.scrollTo({ top: 0 });
  };
  const go = (next: ItemId | null) => { if (next !== chosen) leave(() => show(next)); };

  // Kept from the first time it is needed: it holds open files, a command's output, a running download.
  const hostView = HOST_VIEWS[at] ?? null;
  const [hostUsed, setHostUsed] = useState(false);
  useEffect(() => { if (hostView) setHostUsed(true); }, [hostView]);
  const doorView = DOOR_VIEWS[at] ?? null;
  // Installing happens elsewhere on the page, or at the machine: look again when somebody comes to see.
  useEffect(() => {
    if (at === "kiosk" && kiosk.status && !kiosk.status.online) void kiosk.load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [at]);

  const state = board.states?.[device.id] ?? null;
  const occupancy = board.occupancy[device.id];
  const powerOffAt = board.powerOffAt[device.id];
  const context: PaneContext = {
    device, state, canManage, canOperate, brief: home,
    onState: (next, askedAt) => board.setDeviceState(device.id, next, askedAt),
    reload: () => Promise.all([board.load(), board.readOccupancy()]),
  };
  const removed = () => { unsaved.current.clear(); show(null, true); };

  const label = (id: ItemId): { icon?: LucideIcon; tile?: [string, string]; name: string; state?: string; tone?: "ok" | "warn" | "bad" } => {
    if (id.startsWith("game:")) {
      const game = gamesOf(device).find((one) => gameItem(one.name) === id);
      const name = game ? game.title ?? game.name : "";
      const running = device.hostOnline !== false && device.hostProgram === game?.name;
      const waits = game && kiosk.profile && kiosk.ofGame(game).missing.length > 0;
      return { tile: [name, game?.name ?? id], name, ...(running ? { state: t("运行中"), tone: "ok" } : waits ? { state: t("kiosk 未允许"), tone: "warn" } : {}) };
    }
    if (id.startsWith("product:")) {
      const product = device.shop?.products.find((one) => `product:${one.id}` === id);
      const left = product && device.shopStock?.[product.id];
      return {
        tile: [product?.name ?? "", product?.id ?? id], name: product?.name ?? "",
        state: left === undefined ? t("不限量") : left === 0 ? t("售罄") : t("{count} 件", { count: left }),
        ...(left === 0 ? { tone: "bad" } : left !== undefined && left <= 3 ? { tone: "warn" } : {}),
      };
    }
    const fixed = FIXED[id]!;
    const at: { state?: string; tone?: "ok" | "warn" | "bad" } =
      id === "power" ? { state: state?.power === "on" ? t("已开机") : state?.power === "off" ? t("已关机") : undefined }
      : id === "climate" ? { state: state?.climate ? climateSummary({ ...state.climate, currentTemperature: null }, t).replaceAll(" · ", " ") : undefined }
      : id === "windows" ? (!device.hasHostToken ? { state: t("未安装"), tone: "warn" } : device.hostOnline === false ? { state: t("离线") } : {})
      : id === "kiosk" ? (kiosk.profile && kiosk.pending ? { state: t("待重启"), tone: "warn" } : {})
      : id === "reader" ? (device.relayOnline === false ? { state: t("离线") } : device.io?.readers === 0 ? { state: t("没有读卡器"), tone: "bad" } : device.io?.readers ? { state: String(device.io.readers) } : {})
      : id === "iot" ? { state: device.iotOnline === true ? t("在线") : device.iotOnline === false ? t("离线") : undefined }
      : id === "door" ? { state: device.door?.openState === "locked" ? t("已上锁") : device.door?.openState === "unlocked" ? t("没有上锁") : undefined, ...(device.door?.lowBattery ? { state: t("电量低"), tone: "bad" as const } : {}) }
      : id === "door-hours" ? { state: device.door?.passageMode ? t(device.door.passageMode.enabled ? "已开启" : "已关闭") : undefined }
      : id === "table" ? { state: occupancy ? t("{count} / {cap} 人", { count: occupancy.occupants.length, cap: occupancy.capacity }) : undefined }
      : {};
    return { icon: fixed.icon, name: t(fixed.label), ...at };
  };

  const online = onlineOf(device);
  const nav = (
    <nav className="rw-nav" aria-label={device.name}>
      <div className="rw-nav-inner">
        {!phone && <PageHead device={device} online={online} onBack={leavePage} />}
        {groups.map((group) => (
          <div key={group.title}>
            <p className="rw-cap">{t(group.title)}</p>
            {group.items.map((id) => {
              const item = label(id);
              // On a phone another game is one tap away; on a desktop its page is.
              const startable = phone && canManage && canOperate && device.hostOnline === true && id.startsWith("game:") && item.tone !== "ok";
              const row = (
                <button key={id} type="button" className="focus-ring rw-item" aria-current={!home && at === id ? "page" : undefined} onClick={() => go(id)}>
                  {item.tile ? <Tile name={item.tile[0]} colorKey={item.tile[1]} size={phone ? 38 : 30} /> : item.icon && <item.icon size={18} aria-hidden="true" />}
                  <span className="min-w-0 flex-1 truncate">{item.name}</span>
                  {item.state && <span className={`rw-item-state ${item.tone ? `is-${item.tone}` : ""}`}>{item.state}</span>}
                  {phone && !startable && <ChevronRight size={18} className="shrink-0 text-[var(--admin-muted)]" aria-hidden="true" />}
                </button>
              );
              const game = id.slice(5);
              return !startable ? row : (
                <div key={id} className="rw-line">
                  {row}
                  <button type="button" className={`${plainButton} shrink-0`} disabled={!device.enabled || !!actions.busy} aria-label={t("启动{name}", { name: item.name })}
                    onClick={() => void actions.command({ action: "switch", name: game }, t("正在启动{name}", { name: item.name }), `switch:${game}`).then((done) => { if (done) void board.load(); })}>
                    <Play size={14} aria-hidden="true" />{t(actions.busy === `switch:${game}` ? "启动中…" : "启动")}
                  </button>
                </div>
              );
            })}
            {group.add && (
              <button type="button" className="focus-ring rw-item is-add" aria-current={!home && at === group.add.id ? "page" : undefined} onClick={() => go(group.add!.id)}>
                <Plus size={18} aria-hidden="true" />{t(group.add.label)}
              </button>
            )}
          </div>
        ))}
      </div>
    </nav>
  );

  const pane = () => {
    if (at === NEW_GAME) return <GamePane context={context} kiosk={kiosk} onSaved={(name) => show(gameItem(name), true)} onRemoved={removed} />;
    if (at === NEW_PRODUCT) return <ProductPane context={context} onSaved={(id) => show(`product:${id}`, true)} onRemoved={removed} />;
    if (at.startsWith("game:")) return <GamePane key={at} context={context} name={at.slice(5)} occupancy={occupancy} kiosk={kiosk} onSaved={() => {}} onRemoved={removed} />;
    if (at.startsWith("product:")) return <ProductPane key={at} context={context} id={at.slice(8)} onSaved={() => {}} onRemoved={removed} />;
    switch (at) {
      case "play": return <PlayPane context={context} occupancy={occupancy} onRemoved={removed} />;
      case "power": return <PowerPane context={context} powerOffAt={powerOffAt} onRemoved={removed} />;
      case "climate": return <ClimatePane context={context} powerOffAt={powerOffAt} onRemoved={removed} />;
      case "reader": return <ReaderPane context={context} onRemoved={removed} />;
      case "iot": return <IotPane context={context} onRemoved={removed} />;
      case "table": return <TablePane context={context} occupancy={occupancy} onRemoved={removed} />;
      case "kiosk": return <KioskPane context={context} kiosk={kiosk} onInstall={(step) => { setInstall({ step }); go("windows"); }} />;
      case "qr": return <><PaneTitle title={t("二维码")}>{t("玩家扫这个码使用「{name}」", { name: device.name })}</PaneTitle><div className="mt-6"><ResourceQR device={device} beside /></div></>;
      case "records": return <><PaneTitle title={t("记录")} /><div className="-mx-5 mt-4 p-5"><ResourceRecords device={device} shopId={shopId} shopCode={shopCode} playerHref={(id) => `/merchant/${segment(shopCode)}/dashboard?player=${segment(id)}`} /></div></>;
      case "setup": return (
        <>
          <PaneTitle title={t("名称、计费与占用")} />
          <div className="mt-4"><ConfigSection context={context} panes={["basic", "usage"]} /></div>
          {caps.shop && <RemoveCapability context={context} capability="shop" label="不再作为小卖铺使用" question="会删除这里的全部商品设置。" onRemoved={removed} />}
          <DeleteResource context={context} onDeleted={() => { window.dispatchEvent(new Event("prism-shop-settings")); navigate(back); }} />
        </>
      );
      case "add": return (
        <>
          <PaneTitle title={t("添加能力")}>{t("这个资源还能做什么。添加后会出现在它的列表里。")}</PaneTitle>
          <div className="mt-5"><ConfigSection context={context} panes={["add"]} onSaved={(added) => show(ADDED[added.find((one) => one !== "keys") ?? "keys"], true)} /></div>
        </>
      );
      default: return null;
    }
  };

  const main = (
    <main className={`rw-main ${home ? "rw-home" : ""}`}>
      {phone && <PageHead device={device} online={online} item={home ? undefined : at === NEW_GAME || at === NEW_PRODUCT || at === "add" ? "" : label(at).name} onBack={() => (home ? leavePage() : go(null))} />}
      {!device.enabled && <div className="mb-5"><Notice>{t("资源已停用，操作不可用。")}</Notice></div>}
      <div className={at === "records" || at === "files" ? "is-full" : ""}>
        {pane()}
        {home && !doorView && <div className="mt-3"><TaskResult error={actions.error} message={actions.message} /></div>}
        {caps.door && doorView && (
          <>
            <div className="rw-door"><DoorControls
              device={device} view={doorView} brief={home} actionNames={deviceActions(device)} busy={actions.busy} disabled={!device.enabled}
              actionError={actions.error} actionMessage={actions.message}
              onSendAction={actions.send} onChanged={() => void board.load()} onRecords={() => go("door-log")}
            /></div>
            {at === "door" && canManage && !home && (
              <>
                <section className="rw-section"><h3 className="rw-h3">{t("设置")}</h3><ConfigSection context={context} panes={["door"]} /></section>
                <RemoveCapability context={context} capability="door" label="移除门锁" question="玩家将不能再用这个码开门。" onRemoved={removed} />
              </>
            )}
          </>
        )}
        {canManage && caps.host && (hostUsed || hostView) && (
          <HostControls
            device={device} disabled={!device.enabled} view={hostView} onView={(view) => go(view)} install={install}
            onFileUnsaved={(on) => { fileUnsaved.current = on; }}
            onChanged={() => { void board.load(); if (install) void kiosk.load(); }}
            footer={<RemoveCapability context={context} capability="host" label="移除启动器" question="会删除游戏列表，机台上的启动器会断开。" onRemoved={removed} />}
          />
        )}
      </div>
    </main>
  );

  return (
    <UnsavedContext.Provider value={report}>
      <div className="rw">
        {phone ? <>{main}{home && nav}</> : <>{nav}{main}</>}
      </div>
      {leaving && (
        <Modal title={t("放弃没有保存的修改？")} close={() => setLeaving(null)}>
          <div className="flex flex-wrap justify-end gap-2">
            <button type="button" className={button} onClick={() => setLeaving(null)}>{t("继续编辑")}</button>
            <button type="button" className={buttonDanger} onClick={() => { unsaved.current.clear(); leaving(); setLeaving(null); }}>{t("放弃修改")}</button>
          </div>
        </Modal>
      )}
    </UnsavedContext.Provider>
  );
}

function PageHead({ device, online, item, onBack }: { device: Resource; online: boolean | null; /** The opened item, on a phone. */ item?: string; onBack: () => void }) {
  const { t } = useI18n();
  return (
    <div className="flex items-center gap-1.5 pb-2 max-md:pb-3.5">
      <button type="button" className="focus-ring grid size-8 shrink-0 place-items-center rounded-lg text-[var(--admin-muted)] hover:bg-[var(--admin-surface-hi)] max-md:-ml-1.5" aria-label={t(item === undefined ? "返回资源列表" : "返回")} onClick={onBack}>
        <ArrowLeft size={19} aria-hidden="true" />
      </button>
      <h1 className="min-w-0 flex-1 truncate text-[17px] font-semibold">{device.name}</h1>
      {online !== null && item === undefined && <span className={`rw-live ${online ? "" : "is-off"}`}>{t(online ? "在线" : "离线")}</span>}
    </div>
  );
}
