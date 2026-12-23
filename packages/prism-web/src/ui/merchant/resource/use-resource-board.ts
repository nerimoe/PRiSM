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
import { isDirectConnect, resourceCapabilities } from "../resource-capabilities";
import { useBoardLive } from "../use-board-live";

/**
 * The device list is cached per shop so returning to the board or opening one
 * resource shows what was last known instead of a loading line. Every mount
 * still refetches.
 */
const machineCache = new Map<string, Resource[]>();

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
  /** Who is on each resource now; read with the states and every half minute. */
  const [occupancy, setOccupancy] = useState<Record<string, ResourceOccupancyView>>({});
  /** When the idle rules will switch each device off, for devices counting down. */
  const [powerOffAt, setPowerOffAt] = useState<Record<string, string>>({});
  const readOccupancy = useCallback(async () => {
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
  useEffect(() => {
    setOccupancy({});
    setPowerOffAt({});
    void readOccupancy();
    const timer = setInterval(() => void readOccupancy(), 30_000);
    return () => clearInterval(timer);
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
  const load = useCallback(
    () =>
      Api.machines(shopId).then((r) => {
        machineCache.set(shopId, r.machines);
        setDevices(r.machines);
      }),
    [shopId],
  );
  useEffect(() => {
    load().catch((e) => setError(e.message));
  }, [load]);
  const hasConnections = (devices ?? []).some(
    (device) => isDirectConnect(device) || device.host || device.iot,
  );
  useEffect(() => {
    if (!hasConnections) return;
    const timer = setInterval(() => void load().catch(() => {}), 15_000);
    return () => clearInterval(timer);
  }, [hasConnections, load]);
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
    hasStateDevices,
    useCallback((frame: BoardFrame) => {
      if (frame.type === "watchers") {
        setWatchers(frame);
        return;
      }
      const now = Date.now();
      for (const id of framedDevices(frame)) pushedAt.current[id] = now;
      setStates((previous) => applyBoardFrame(previous, frame));
    }, []),
  );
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
    devices, error, load, states, statesFailed, watchers, setWatchers, occupancy, powerOffAt, readOccupancy,
    setDeviceState, refresh, refreshing, hasStateDevices, hasConnections,
  };
}
