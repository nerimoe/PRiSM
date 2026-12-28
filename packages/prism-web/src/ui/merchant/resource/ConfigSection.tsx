import { useState } from "react";
import { Api } from "../../../api";
import { resourceCapabilities, type CapabilityId } from "../resource-capabilities";
import { useI18n } from "../../../i18n";
import { ResourceEditor, type EditorPane } from "../ResourceEditor";
import { Confirm, Section, TaskResult, plainButton, quietButton, useReportUnsaved, useTask, useUnsaved } from "./ui";
import { patchResource, type PaneContext } from "./use-actions";

/** Some of a resource's settings, saved by themselves. */
export function ConfigSection({ context, panes, adding, collapsed = false, onSaved }: {
  context: PaneContext; panes: readonly EditorPane[];
  /** The capability to add when `panes` is empty. */
  adding?: CapabilityId; collapsed?: boolean; onSaved?: (added: readonly CapabilityId[]) => void;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(!collapsed);
  const [revision, setRevision] = useState(0);
  const [locked, setLocked] = useState(false);
  const report = useReportUnsaved();
  const task = useTask();
  // A token that is shown once must not be left behind by accident either.
  useUnsaved(locked);
  if (!panes.length && adding) return (
    <div className="mt-3 grid justify-items-start gap-3">
      <button type="button" className={plainButton} disabled={!!task.busy} onClick={() => void task.run("add", async () => {
        await patchResource(context.device, { keysEnabled: true, keys: [{ name: "投币", mode: "keyboard", key: "F3" }] });
        await context.reload();
        setOpen(true);
      })}>{t("设置按键")}</button>
      <TaskResult error={task.error} message="" />
    </div>
  );
  if (!open) return <button type="button" className={`${plainButton} mt-3`} onClick={() => setOpen(true)}>{t("编辑按键")}</button>;
  return (
    <ResourceEditor
      key={`${context.device.id}:${panes.join()}:${revision}`}
      value={context.device}
      only={panes}
      onDirtyChange={report}
      onLockChange={setLocked}
      onReset={() => { setRevision((value) => value + 1); if (collapsed) setOpen(false); }}
      onStockChanged={() => void context.reload()}
      done={(added) => void context.reload().then(() => {
        setRevision((value) => value + 1);
        if (collapsed) setOpen(false);
        onSaved?.(added);
      })}
    />
  );
}

export function DeleteResource({ context, onDeleted }: { context: PaneContext; onDeleted: () => void }) {
  const { t } = useI18n();
  const task = useTask();
  return (
    <Section>
      <Confirm className={`${quietButton} -ml-2.5`} label={t("删除资源")} confirm="删除" disabled={!!task.busy}
        question={t("删除后，资源二维码和接入凭据将失效，无法恢复。已有使用记录的资源请改为停用。")}
        onConfirm={() => void task.run("delete", () => Api.deleteResource(context.device.id)).then((done) => { if (done) onDeleted(); })} />
      <TaskResult error={task.error} message="" />
    </Section>
  );
}

/** The stored fields that hold a capability, emptied. */
const REMOVAL: Partial<Record<CapabilityId, Record<string, unknown>>> = {
  power: { homeAssistant: null },
  climate: { climate: null },
  hinata_io: { relayConnection: "external", hinataUrl: null },
  keys: { keys: null, keysEnabled: false, coin: null },
  coin: { coin: null },
  host: { host: null },
  iot: { iot: null },
  door: { ttlockLockId: null, kind: "machine" },
  table: { table: null },
  shop: { shop: null },
};

export function RemoveCapability({ context, capability, label, question, onRemoved }: {
  context: PaneContext; capability: CapabilityId; label: string; question: string; onRemoved: () => void;
}) {
  const { t } = useI18n();
  const task = useTask();
  if (!context.canManage) return null;
  return (
    <Section>
      <Confirm className={`${quietButton} -ml-2.5`} label={t(label)} question={t(question)} confirm="移除" disabled={!!task.busy}
        onConfirm={() => void task.run("remove", async () => {
          const caps = resourceCapabilities(context.device);
          await patchResource(context.device, {
            ...REMOVAL[capability],
            // A table's size is not how many can stand at what is left.
            ...(capability === "table" ? { capacity: caps.hinata_io || caps.coin ? 1 : 0 } : {}),
          });
          await context.reload();
          onRemoved();
        })} />
      <TaskResult error={task.error} message="" />
    </Section>
  );
}
