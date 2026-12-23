import { useCallback, useEffect, useState } from "react";
import { api, type ResourceOccupancyView } from "../../../api";
import { useI18n } from "../../../i18n";
import { billTime } from "../../bill-time";
import { useMerchant, useResource, type Player } from "../shared";
import { ConfigSection, RemoveCapability } from "./ConfigSection";
import { PaneTitle, Section, TaskResult, field, quietButton } from "./ui";
import { useActions, type PaneContext, type TableState } from "./use-actions";

export function TablePane({ context, occupancy, onRemoved }: { context: PaneContext; occupancy?: ResourceOccupancyView; onRemoved: () => void }) {
  const { t } = useI18n();
  const { device, canManage, canOperate, brief } = context;
  const { can, timeZone } = useMerchant();
  const players = useResource<{ players: Player[] }>(canOperate && can("players.read") ? "players" : null);
  const [table, setTable] = useState<TableState | null>(null);
  const [seating, setSeating] = useState(false);
  const actions = useActions(context);
  const read = useCallback(() => api<{ table: TableState | null }>(`/api/v1/merchant/machines/${device.id}/table`).then((answer) => setTable(answer.table)).catch(() => {}), [device.id]);
  // Players sit down by scanning, which only shows in who is on it.
  const seated = occupancy?.occupants.map((one) => one.playerId).join() ?? "";
  useEffect(() => { void read(); }, [read, seated, device.capacity]);

  const seats = table?.seats ?? [];
  const capacity = table?.capacity ?? device.table?.capacity ?? 0;
  const free = Math.max(0, capacity - seats.length);
  const whenFull = device.table?.startWhen !== "seated";
  const since = (playerId: string) => occupancy?.occupants.find((one) => one.playerId === playerId)?.startedAt;
  const taken = new Set(seats.map((seat) => seat.playerId));
  const off = !device.enabled || !!actions.busy;

  async function act(action: "table.seat" | "table.unseat", playerId: string) {
    const answer = await actions.send(action, { playerId });
    if (!answer) return;
    if (answer.table) setTable(answer.table); else void read();
    setSeating(false);
  }

  return (
    <>
      <PaneTitle title={!table ? t("牌桌") : !seats.length ? t("没有人在玩") : !free ? t("已坐满") : whenFull ? t("还差 {count} 人开局", { count: free }) : t("还有 {count} 个空位", { count: free })}>
        {t(whenFull ? "坐满后开始按对局方案计费" : "坐下就开始按对局方案计费")}
      </PaneTitle>
      <div className="mt-5 grid gap-2.5 sm:grid-cols-2">
        {seats.map((seat) => (
          <div key={seat.playerId} className="rw-seat">
            <div className="min-w-0 flex-1">
              <p className="truncate font-semibold">{seat.name}</p>
              <p className="rw-note">{since(seat.playerId) ? t("{time} 入座", { time: billTime(since(seat.playerId)!, timeZone || undefined).time }) : ""}</p>
            </div>
            {canOperate && <button type="button" className={quietButton} disabled={off} onClick={() => void act("table.unseat", seat.playerId)}>{t("下桌")}</button>}
          </div>
        ))}
        {Array.from({ length: free }, (_, index) => (
          <div key={index} className="rw-seat is-free">
            {index === 0 && seating ? (
              <select autoFocus className={`${field} flex-1`} aria-label={t("选择玩家")} defaultValue="" disabled={off} onChange={(event) => { if (event.target.value) void act("table.seat", event.target.value); }}>
                <option value="" disabled>{t("选择玩家")}</option>
                {(players.data?.players ?? []).filter((one) => one.status === "active" && !taken.has(one.id)).map((one) => <option key={one.id} value={one.id}>{one.displayName}</option>)}
              </select>
            ) : <div className="flex-1"><p className="font-semibold">{t("空位")}</p><p className="rw-note">{t("扫码即可入座")}</p></div>}
            {index === 0 && canOperate && can("players.read") && <button type="button" className={quietButton} onClick={() => setSeating(!seating)}>{t(seating ? "取消" : "安排玩家")}</button>}
          </div>
        ))}
      </div>
      <div className="mt-3"><TaskResult error={actions.error} message="" /></div>
      {canManage && !brief && (
        <>
          <Section title="设置"><ConfigSection context={context} panes={["table"]} /></Section>
          <RemoveCapability context={context} capability="table" label="不再作为牌桌使用" question="会移除座位和对局方案的设置。" onRemoved={onRemoved} />
        </>
      )}
    </>
  );
}
