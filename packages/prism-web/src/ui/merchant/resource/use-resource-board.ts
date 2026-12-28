import { useCallback, useEffect, useRef, useState } from "react";
import { Api, api, type Resource, type ResourceOccupancyView } from "../../../api";
import {
  applyBoardAnswer,
  applyBoardFrame,
  applyBoardState,
  awaitingState,
  framedDevices,
  type BoardFrame,
  type BoardState,
  type BoardStates,
  type BoardWatchers,
} from "../board-state";
import { useGatheredChanges } from "../board-changes";
import { useCurrentOccupancy, useFallbackReads, useRefresher } from "../board-refresh";
import { isDirectConnect, resourceCapabilities } from "../resource-capabilities";
import { useBoardLive } from "../use-board-live";

/**
 * The device list is cached per shop so returning to the board or opening one
 * resource shows what was last known instead of a loading line. Every mount
 * still refetches.
 */
const machineCache = new Map<string, Resource[]>();

/** The least time between two reads the hub's changes ask for, however busy the shop is. */
const CHANGE_READ_MS = 15_000;

/** The shop's resources, what they show now and who is on them, kept up to date while mounted. */
export function useResourceBoard(shopId: string) {
  const [devices, setDevices] = useState<Resource[] | null>(
    () => machineCache.get(shopId) ?? null,
  );
  const [error, setError] = useState("");
  const [states, setStates] = useState<BoardStates | null>(null);
  // Who is watching Home Assistant, as the hub last said. Not part of any device's state.
  const [watchers, setWatchers] = useState<BoardWatchers | null>(null);
  const [statesFailed, setStatesFailed] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  /** When the hub last said each device's values; an HTTP answer to an older question loses to it. */
  const pushedAt = useRef<Record<string, number>>({});
  // Another shop's states are not this one's.
  useEffect(() => {
    setStates(null);
    setWatchers(null);
    setStatesFailed(false);
    pushedAt.current = {};
  }, [shopId]);
  /**
   * The state of the whole shop over HTTP, read by the backend as everywhere else. For the refresh
   * button, and as the fallback while the hub's connection gives the board nothing.
   */
  const readStates = useCallback(async () => {
    const askedAt = Date.now();
    try {
      const r = await api<{ states: BoardStates }>(`/api/v1/merchant/machines/states?shopId=${encodeURIComponent(shopId)}`);
      setStates((previous) => applyBoardAnswer(previous, r.states, askedAt, pushedAt.current));
      setStatesFailed(false);
    } catch {
      setStatesFailed(true);
    }
  }, [shopId]);
  /** Who is on each resource now; read when the board opens and whenever the hub says it changed. */
  const [occupancy, setOccupancy] = useState<Record<string, ResourceOccupancyView>>({});
  /** When the idle rules will switch each device off, for devices counting down. */
  const [powerOffAt, setPowerOffAt] = useState<Record<string, string>>({});
  const fetchOccupancy = useCallback(async () => {
    try {
      const r = await api<{ resources: ResourceOccupancyView[]; powerOffAt?: Record<string, string> }>(
        `/api/v1/merchant/machines/occupancy?shopId=${encodeURIComponent(shopId)}`,
      );
      setOccupancy(Object.fromEntries(r.resources.map((resource) => [resource.resourceId, resource])));
      setPowerOffAt(r.powerOffAt ?? {});
    } catch {
      // The cards simply show no occupancy until the next read.
    }
  }, [shopId]);
  // No timer reads the list or who is on a resource: the hub says when either changed. A burst of
  // changes is one read, and a tab nobody looks at reads when it is shown again.
  const occupancyReads = useRefresher(() => void fetchOccupancy(), CHANGE_READ_MS);
  // A read the page makes itself (it opened, an action was sent) shows what the hub's changes so
  // far were about: see `board-refresh.ts`.
  const readOccupancy = useCallback(() => {
    occupancyReads.answered();
    return fetchOccupancy();
  }, [occupancyReads, fetchOccupancy]);
  const askOccupancy = occupancyReads.ask;
  useEffect(() => {
    setOccupancy({});
    setPowerOffAt({});
    void readOccupancy();
  }, [readOccupancy]);
  /** What an action's answer said of one device, unless the hub has said something newer since. */
  const setDeviceState = useCallback(
    (id: string, next: Partial<BoardState>, askedAt: number) => {
      if ((pushedAt.current[id] ?? 0) > askedAt) return;
      setStates((previous) => ({ ...(previous ?? {}), [id]: applyBoardState(previous?.[id], next) }));
    },
    [],
  );
  async function refresh() {
    setRefreshing(true);
    await Promise.all([readStates(), readOccupancy(), load().catch((e) => setError(e.message))]);
    setRefreshing(false);
  }
  const fetchList = useCallback(
    () =>
      Api.machines(shopId).then((r) => {
        machineCache.set(shopId, r.machines);
        setDevices(r.machines);
      }),
    [shopId],
  );
  const listReads = useRefresher(() => void fetchList().catch(() => {}), CHANGE_READ_MS);
  const load = useCallback(() => {
    listReads.answered();
    return fetchList();
  }, [listReads, fetchList]);
  const askList = listReads.ask;
  useEffect(() => {
    load().catch((e) => setError(e.message));
  }, [load]);
  const hasConnections = (devices ?? []).some(
    (device) => isDirectConnect(device) || device.host || device.iot,
  );
  /** What the hub has said changed, for the parts of the page that read something of their own: see `board-changes.ts`. */
  const { changes, heard, missed } = useGatheredChanges();
  /** Whether the hub can be reached: null until the connection has opened or failed once. */
  const [linked, setLinked] = useState<boolean | null>(null);
  const wasLinked = useRef<boolean | null>(null);
  useEffect(() => {
    setLinked(null);
    wasLinked.current = null;
  }, [shopId]);
  const hasDevices = (devices?.length ?? 0) > 0;
  const hasStateDevices = (devices ?? []).some((device) => {
    const caps = resourceCapabilities(device);
    return caps.power || caps.climate;
  });
  // The board shows what the hub sends: the whole shop when the connection opens and whenever which
  // devices are live changes, what Home Assistant said of the devices nothing watches, every change
  // of a live device, and what an action left a device in. Which of those a value was is the
  // backend's business.
  useBoardLive(
    shopId,
    hasDevices,
    useCallback((frame: BoardFrame) => {
      if (frame.type === "watchers") {
        setWatchers(frame);
        return;
      }
      if (frame.type === "changed") {
        // A coin or a card moves the credit a card shows as well as who is on it.
        if (frame.what === "occupancy") askOccupancy();
        askList();
        heard(frame.what, frame.deviceId);
        return;
      }
      const now = Date.now();
      for (const id of framedDevices(frame)) pushedAt.current[id] = now;
      setStates((previous) => applyBoardFrame(previous, frame));
    }, [askList, askOccupancy, heard]),
    useCallback((open: boolean) => {
      // What changed while the hub could not be reached was never said. The first
      // connection follows the reads the board made when it opened.
      if (open && wasLinked.current !== null) {
        askList();
        askOccupancy();
        missed();
      }
      wasLinked.current = open;
      setLinked(open);
    }, [askList, askOccupancy, missed]),
  );
  // Only while the hub cannot be reached is there anything to read on a timer.
  useFallbackReads(hasDevices && linked === false, () => {
    void load().catch(() => {});
    void readOccupancy();
    missed();
  });
  const current = useCurrentOccupancy(occupancy);
  // If the hub gives the board no state (it cannot connect, or says nothing), read it over HTTP;
  // likewise if a device's values never follow its label.
  const unread = states === null;
  const awaiting = !unread && (devices ?? []).some((device) => {
    const caps = resourceCapabilities(device);
    return (caps.power || caps.climate) && awaitingState(states[device.id] ?? null, caps);
  });
  useEffect(() => {
    if (!hasStateDevices || (!unread && !awaiting)) return;
    const timer = setTimeout(() => void readStates(), unread ? (statesFailed ? 15_000 : 3_000) : 20_000);
    return () => clearTimeout(timer);
  }, [hasStateDevices, unread, awaiting, statesFailed, readStates]);
  return {
    devices, error, load, states, statesFailed, watchers, setWatchers, occupancy: current, powerOffAt, readOccupancy,
    setDeviceState, refresh, refreshing, hasStateDevices, hasConnections, changes,
  };
}
