import { api, playerOperation, type HostCommandInput, Api, type Resource } from "../../../api";
import { useI18n } from "../../../i18n";
import { viewOf, type BoardState } from "../board-state";
import { useTask } from "./ui";

export type TableSeat = { playerId: string; name: string; playing: boolean };
export type TableState = { capacity: number; seats: TableSeat[] };
export type ActionAnswer = {
  temporaryPassword?: string;
  table?: TableState;
  device?: Record<string, unknown>;
};

/** Everything a pane needs to know of the resource it belongs to. */
export type PaneContext = {
  device: Resource;
  state: BoardState | null;
  onState: (next: Partial<BoardState>, askedAt: number) => void;
  /** Reads the resource again; resolves once the page shows what is stored now. */
  reload: () => Promise<unknown>;
  canManage: boolean;
  canOperate: boolean;
  /** Just what is operated, for the first screen on a phone. */
  brief?: boolean;
};

/** Sends the resource's own actions (coin, card, power, door, table) and its Launcher's commands. */
export function useActions({ device, onState, reload }: Pick<PaneContext, "device" | "onState" | "reload">) {
  const { t } = useI18n();
  const task = useTask();
  const send = (action: string, extra?: Record<string, unknown>, label = action) =>
    task.run(label, async () => {
      const askedAt = Date.now();
      const answer = await playerOperation<ActionAnswer>(`/api/v1/merchant/machines/${device.id}/actions`, { action, ...extra });
      if (answer?.device) onState(viewOf(answer.device), askedAt);
      void reload();
      return answer ?? {};
    }, t("已发送"));
  const command = (input: HostCommandInput, done = t("已发送"), label: string = input.action) =>
    task.run(label, async () => {
      const answer = await Api.hostCommand(device.id, input);
      if (!answer.ok) throw new Error(answer.error ?? t("指令执行失败"));
      return answer.result ?? {};
    }, done);
  return { ...task, send, command };
}

/** Changes some of a resource's stored fields; everything left out stays as it is. */
export const patchResource = (device: Resource, change: Record<string, unknown>) =>
  api<{ machine: Resource }>(`/api/v1/merchant/machines/${device.id}`, {
    method: "PATCH",
    body: JSON.stringify({
      shopId: device.shopId,
      name: device.name,
      aliases: device.aliases,
      kind: device.kind,
      enabled: !!device.enabled,
      ...change,
    }),
  });
