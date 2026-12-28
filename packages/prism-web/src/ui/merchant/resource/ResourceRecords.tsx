import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { api, type OccupancyHistoryEntry, type Resource } from "../../../api";
import { useI18n } from "../../../i18n";
import { billTime, groupByDate, shortDateLabel } from "../../bill-time";
import { ShopOperationHistory } from "../OperationHistory";
import { State, useMerchant } from "../shared";

const END_REASONS: Record<NonNullable<OccupancyHistoryEntry["endReason"]>, string> = {
  timeout: "超时",
  replaced: "被替换",
  left: "离开",
  billing_ended: "计费结束",
};

/** Who was on the resource, then what the platform asked of it and what it reported. */
export function ResourceRecords({
  device,
  shopId,
  shopCode,
  playerHref,
}: {
  device: Resource;
  shopId: string;
  shopCode: string;
  playerHref: (playerId: string) => string;
}) {
  const [hideOccupancy, setHideOccupancy] = useState(false);
  useEffect(() => {
    setHideOccupancy(false);
  }, [device.id]);
  return (
    <div
      className={
        hideOccupancy
          ? "-m-5"
          : "-m-5 grid divide-y divide-ink/10 md:grid-cols-[minmax(19rem,22rem)_minmax(0,1fr)] md:divide-x md:divide-y-0"
      }
    >
      {!hideOccupancy && (
        <OccupancyHistory
          device={device}
          playerHref={playerHref}
          onEmptyChange={(empty) => {
            if (empty && (device.capacity ?? 0) <= 0) setHideOccupancy(true);
          }}
        />
      )}
      <ResourceHistory device={device} shopId={shopId} shopCode={shopCode} />
    </div>
  );
}

const OCCUPANCY_BATCH_LIMIT = 20;

/** Triggers incremental loading when a column scrolls close to its bottom sentinel. */
function useScrollLazyLoad({
  canLoadMore,
  onLoadMore,
}: {
  canLoadMore: boolean;
  onLoadMore: () => void;
}) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const sentinelRef = useRef<HTMLDivElement | null>(null);
  const onLoadMoreRef = useRef(onLoadMore);
  onLoadMoreRef.current = onLoadMore;

  useEffect(() => {
    if (!canLoadMore || typeof IntersectionObserver === "undefined") return;
    const sentinel = sentinelRef.current;
    const root = containerRef.current;
    if (!sentinel) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          onLoadMoreRef.current();
        }
      },
      { root, rootMargin: "96px" },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [canLoadMore]);

  const onScroll = useCallback(() => {
    if (!canLoadMore) return;
    const el = containerRef.current;
    if (!el) return;
    if (el.scrollHeight - el.scrollTop - el.clientHeight <= 96) {
      onLoadMoreRef.current();
    }
  }, [canLoadMore]);

  return { containerRef, sentinelRef, onScroll };
}

/** Scrollable pane shared by the left occupancy column and right operation history column. */
function HistoryColumn({
  title,
  action,
  canLoadMore,
  onLoadMore,
  loadingMore,
  error,
  children,
}: {
  title: string;
  action?: ReactNode;
  canLoadMore: boolean;
  onLoadMore: () => void;
  loadingMore: boolean;
  error?: string;
  children: ReactNode;
}) {
  const { t } = useI18n();
  const { containerRef, sentinelRef, onScroll } = useScrollLazyLoad({ canLoadMore, onLoadMore });
  return (
    <section className="flex min-w-0 flex-col" aria-label={t(title)}>
      <div className="flex min-h-12 items-center justify-between gap-2 border-b border-ink/[0.06] px-5 py-2.5">
        <h3 className="text-sm font-semibold">{t(title)}</h3>
        {action}
      </div>
      <div
        ref={containerRef}
        className="max-h-[65dvh] overflow-y-auto px-5 py-4"
        onScroll={onScroll}
      >
        {children}
        {loadingMore && <p className="py-2 text-center text-xs text-ink/45">{t("读取中…")}</p>}
        {error && <p role="alert" className="py-2 text-center text-xs text-coral">{error}</p>}
        <div ref={sentinelRef} aria-hidden="true" className="h-1" />
      </div>
    </section>
  );
}

/** Who was on the resource and for how long, grouped by date with scroll lazy-loading. */
function OccupancyHistory({
  device,
  playerHref,
  onEmptyChange,
}: {
  device: Resource;
  playerHref: (playerId: string) => string;
  onEmptyChange?: (empty: boolean) => void;
}) {
  const { t } = useI18n();
  const { timeZone } = useMerchant();
  const [entries, setEntries] = useState<OccupancyHistoryEntry[] | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const deviceRef = useRef(device.id);
  const inFlightRef = useRef(false);
  const onEmptyRef = useRef(onEmptyChange);
  deviceRef.current = device.id;
  onEmptyRef.current = onEmptyChange;

  useEffect(() => {
    let current = true;
    inFlightRef.current = false;
    setEntries(null);
    setHasMore(false);
    setBusy(false);
    setError("");
    api<{ entries: OccupancyHistoryEntry[] }>(
      `/api/v1/merchant/machines/${encodeURIComponent(device.id)}/occupancy?limit=${OCCUPANCY_BATCH_LIMIT}`,
    )
      .then((r) => {
        if (!current) return;
        setEntries(r.entries);
        setHasMore(r.entries.length >= OCCUPANCY_BATCH_LIMIT);
        onEmptyRef.current?.(r.entries.length === 0);
      })
      .catch((e) => {
        if (!current) return;
        setEntries([]);
        setError(e instanceof Error ? e.message : t("读取失败"));
        onEmptyRef.current?.(false);
      });
    return () => {
      current = false;
    };
  }, [device.id, t]);

  const loadMore = useCallback(async () => {
    if (!hasMore || inFlightRef.current || !entries?.length) return;
    const targetDeviceId = device.id;
    const before = entries.at(-1)!.startedAt;
    inFlightRef.current = true;
    setBusy(true);
    setError("");
    try {
      const r = await api<{ entries: OccupancyHistoryEntry[] }>(
        `/api/v1/merchant/machines/${encodeURIComponent(targetDeviceId)}/occupancy?limit=${OCCUPANCY_BATCH_LIMIT}&before=${encodeURIComponent(before)}`,
      );
      if (deviceRef.current !== targetDeviceId) return;
      const seen = new Set(entries.map((entry) => entry.id));
      const added = r.entries.filter((entry) => !seen.has(entry.id));
      if (added.length) {
        setEntries((previous) => {
          const base = previous ?? entries;
          const baseSeen = new Set(base.map((entry) => entry.id));
          const merged = r.entries.filter((entry) => !baseSeen.has(entry.id));
          return merged.length ? [...base, ...merged] : base;
        });
      }
      setHasMore(r.entries.length >= OCCUPANCY_BATCH_LIMIT && added.length > 0);
    } catch (e) {
      if (deviceRef.current === targetDeviceId) {
        setError(e instanceof Error ? e.message : t("读取失败"));
      }
    } finally {
      inFlightRef.current = false;
      if (deviceRef.current === targetDeviceId) {
        setBusy(false);
      }
    }
  }, [device.id, entries, hasMore, t]);

  const todayDate = billTime(new Date().toISOString(), timeZone || undefined).date;
  const groups = useMemo(
    () => (entries ? groupByDate(entries, (entry) => entry.startedAt, timeZone || undefined) : []),
    [entries, timeZone],
  );

  return (
    <HistoryColumn
      title="占用记录"
      canLoadMore={hasMore && !busy && !error && Boolean(entries?.length)}
      onLoadMore={() => void loadMore()}
      loadingMore={Boolean(entries && busy)}
      error={entries?.length ? error : ""}
    >
      {!entries ? (
        <State error={error} />
      ) : !entries.length ? (
        <State empty />
      ) : (
        <div className="grid gap-3">
          {groups.map((group) => (
            <div key={group.localDate} className="grid gap-1.5">
              <div className="px-1 text-xs font-medium text-ink/45">
                {shortDateLabel(group.localDate, todayDate)}
              </div>
              <div className="bill-entry !mb-0 !p-0 divide-y divide-ink/[0.06] overflow-hidden">
                {group.items.map((entry) => {
                  const startClock = billTime(entry.startedAt, timeZone || undefined);
                  const endClock = entry.endedAt ? billTime(entry.endedAt, timeZone || undefined) : null;
                  const timeRange = !endClock
                    ? `${startClock.time} – ${t("进行中")}`
                    : endClock.date === startClock.date
                      ? `${startClock.time} – ${endClock.time}`
                      : `${startClock.time} – ${endClock.date.slice(5)} ${endClock.time}`;
                  return (
                    <div
                      className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 text-sm"
                      key={entry.id}
                    >
                      <Link
                        className="inline-flex min-w-0 items-center font-medium text-ink underline-offset-2 hover:underline"
                        to={playerHref(entry.playerId)}
                      >
                        <i
                          aria-hidden="true"
                          className="bill-plan-dot !mr-2"
                          style={{
                            background: entry.endedAt ? "rgb(var(--color-ink) / 0.35)" : "var(--color-mint)",
                          }}
                        />
                        <span className="truncate">{entry.displayName ?? entry.playerId}</span>
                      </Link>
                      <span className="flex shrink-0 items-center gap-2 text-xs text-ink/55 tabular-nums">
                        <span>{timeRange}</span>
                        {entry.endReason && (
                          <span className="rounded-full bg-ink/[0.05] px-2 py-0.5 text-[11px] font-medium text-ink/60">
                            {t(END_REASONS[entry.endReason])}
                          </span>
                        )}
                      </span>
                    </div>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      )}
    </HistoryColumn>
  );
}

/** Read-only event log filtered to a single resource, reusing ShopOperationHistory. */
function ResourceHistory({
  device,
  shopId,
  shopCode,
}: {
  device: Resource;
  shopId: string;
  shopCode: string;
}) {
  const { t } = useI18n();
  const { timeZone } = useMerchant();
  return (
    <section className="flex min-h-0 flex-col">
      <div className="flex items-center justify-between gap-2 min-h-12 border-b border-ink/[0.06] px-5 py-2.5">
        <h3 className="text-sm font-semibold">{t("事件日志")}</h3>
      </div>
      <div className="max-h-[65vh] min-h-[16rem] overflow-y-auto px-5 py-4">
        <ShopOperationHistory
          shopId={shopId}
          shopCode={shopCode}
          devices={[]}
          fixedResourceId={device.id}
          grouped
          timeZone={timeZone || undefined}
          compact
        />
      </div>
    </section>
  );
}
