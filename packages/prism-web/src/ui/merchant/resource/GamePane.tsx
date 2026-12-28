import { useState } from "react";
import { keyTextFromVk } from "@prism/core";
import { Link } from "react-router-dom";
import { Plus, X } from "lucide-react";
import type { GameAccess, GameCoin, GameControls, HostProgram, ResourceOccupancyView } from "../../../api";
import { useI18n } from "../../../i18n";
import type { IdentityGroup } from "../IdentityGroups";
import { segment, useMerchant, useResource } from "../shared";
import { isDirectConnect, resourceCapabilities } from "../resource-capabilities";
import { ConfigSection } from "./ConfigSection";
import { gamesOf } from "./items";
import { MachinePlay, coinOf } from "./MachinePlay";
import { Confirm, Notice, PaneTitle, Row, SaveBar, Section, Switch, TaskResult, field, plainButton, quietButton, useTask } from "./ui";
import { patchResource, type PaneContext } from "./use-actions";
import type { Kiosk } from "./use-kiosk";

const fileName = (path: string) => path.split(/[\\/]/).at(-1) ?? path;
const newGame = (): HostProgram => ({ name: `g-${crypto.randomUUID().slice(0, 8)}`, title: "", path: "" });
/** As it is stored: without blank folders and stray spaces. */
const stored = (game: HostProgram): HostProgram => {
  const dataDirs = [...new Set((game.dataDirs ?? []).map((one) => one.trim()).filter(Boolean))];
  return { ...game, title: game.title?.trim() || undefined, path: game.path.trim(), dataDirs: dataDirs.length ? dataDirs : undefined };
};

/** One of the machine's games: playing it, and everything that is set for it. `name` is absent for a new one. */
export function GamePane({ context, name, occupancy, kiosk, onSaved, onRemoved }: {
  context: PaneContext; name?: string; occupancy?: ResourceOccupancyView; kiosk: Kiosk;
  onSaved: (name: string) => void; onRemoved: () => void;
}) {
  const { t } = useI18n();
  const { device, canManage, brief } = context;
  const saved = gamesOf(device).find((one) => one.name === name) ?? null;
  return (
    <>
      {saved ? <MachinePlay context={context} game={saved} occupancy={occupancy} />
        : <PaneTitle title={t("添加游戏")}>{t("保存后就能从这里启动。要让玩家也能启动，改「谁可以启动」。")}</PaneTitle>}
      {canManage && !brief && <GameSettings key={name ?? "new"} context={context} saved={saved} kiosk={kiosk} onSaved={onSaved} onRemoved={onRemoved} />}
    </>
  );
}

function GameSettings({ context, saved, kiosk, onSaved, onRemoved }: {
  context: PaneContext; saved: HostProgram | null; kiosk: Kiosk; onSaved: (name: string) => void; onRemoved: () => void;
}) {
  const { t } = useI18n();
  const { device, reload } = context;
  const { shopCode } = useMerchant();
  const groups = useResource<{ identityGroups: IdentityGroup[] }>("identity-groups").data?.identityGroups;
  const task = useTask();
  const caps = resourceCapabilities(device);
  const direct = caps.hinata_io && isDirectConnect(device);
  const [fresh] = useState(newGame);
  const base = saved ?? fresh;
  const [draft, setDraft] = useState<HostProgram | null>(null);
  const [auto, setAuto] = useState<boolean | null>(null);
  const game = draft ?? base;
  const set = (patch: Partial<HostProgram>) => setDraft({ ...game, ...patch });

  const isAuto = device.host?.defaultProgram === base.name;
  const starts = auto ?? isAuto;
  const changed = JSON.stringify(stored(game)) !== JSON.stringify(stored(base)) || starts !== isAuto;
  const access: GameAccess = game.access ?? { mode: "none" };
  const chosen = access.mode === "groups" ? access.groupIds : [];
  const coin = coinOf(device, game);
  const setCoin = (patch: Partial<GameCoin>) => set({ coin: { ...coin, ...patch } });
  const problem = !(game.title ?? game.name).trim() ? t("请填写游戏名称")
    : !game.path.trim() ? t("请填写启动路径")
    : access.mode === "groups" && !chosen.length ? t("请至少选择一个身份组") : null;

  async function save(programs: HostProgram[], defaultProgram: string | null) {
    return task.run("save", () => patchResource(device, { host: { programs, defaultProgram } }));
  }
  async function submit() {
    const next = stored(game);
    const programs = saved ? gamesOf(device).map((one) => (one.name === saved.name ? next : one)) : [...gamesOf(device), next];
    if (!await save(programs, starts ? next.name : isAuto ? null : device.host?.defaultProgram ?? null)) return;
    // The machine only runs what its kiosk allows, so a game that is added there is allowed with it.
    const missing = kiosk.profile && next.path !== saved?.path ? kiosk.ofGame(next).missing : [];
    if (missing.length) await kiosk.edit(missing);
    await reload();
    setDraft(null);
    setAuto(null);
    onSaved(next.name);
  }
  async function remove() {
    const done = await save(gamesOf(device).filter((one) => one.name !== base.name), isAuto ? null : device.host?.defaultProgram ?? null);
    if (!done) return;
    await reload();
    onRemoved();
  }

  const windows = saved && kiosk.profile ? kiosk.ofGame(saved) : null;
  const allow = windows ? [...windows.missing, ...windows.blocked.map((one) => one.path)] : [];

  return (
    <>
      <Section title="设置">
        <Row label={t("游戏名称")}>
          <input className={`${field} is-long`} maxLength={40} aria-label={t("游戏名称")} placeholder={t("舞萌 DX")} value={game.title ?? game.name} onChange={(event) => set({ title: event.target.value })} />
        </Row>
        <Row label={t("启动路径")}>
          <input className={`${field} is-path`} maxLength={512} spellCheck={false} aria-label={t("启动路径")} placeholder="D:\Games\maimai\start.bat" value={game.path} onChange={(event) => set({ path: event.target.value })} />
        </Row>
        {(caps.keys || caps.coin) && (
          <Row label={t("投币键")} note={!game.coin && coin.keyId ? t("和这台机台的默认设置相同") : undefined}>
            <select className={field} aria-label={t("投币键")} value={coin.keyId ?? ""} onChange={(event) => setCoin({ keyId: event.target.value || null })}>
              <option value="">{t("不能投币")}</option>
              {(device.keys ?? []).map((key) => <option key={key.id} value={key.id}>{`${key.name}（${key.mode === "gpio" ? `GPIO ${key.pin}` : keyTextFromVk(key.key)}）`}</option>)}
            </select>
          </Row>
        )}
        {direct && coin.keyId && (
          <>
            <Row label={t("机台里最多存")} note={t("达到后不能再投")}>
              <select className={field} aria-label={t("机台里最多存")} value={coin.cap ?? ""} onChange={(event) => setCoin({ cap: event.target.value ? Number(event.target.value) : null, ...(event.target.value ? {} : { afterSwipe: false }) })}>
                <option value="">{t("不限制")}</option>
                {[...new Set([...Array.from({ length: 24 }, (_, index) => index + 1), ...(coin.cap ? [coin.cap] : [])])].map((count) => <option key={count} value={count}>{t("{count} 币", { count })}</option>)}
              </select>
            </Row>
            <Row label={t("刷卡后自动投一币")} note={coin.cap === null ? t("先设置最多存几币") : undefined}>
              <Switch label={t("刷卡后自动投一币")} disabled={coin.cap === null} checked={coin.cap !== null && coin.afterSwipe} onChange={(afterSwipe) => setCoin({ afterSwipe })} />
            </Row>
          </>
        )}
        <Row label={t("谁可以启动")} note={t("在扫码页面上")}>
          <select className={field} aria-label={t("谁可以启动")} value={access.mode} onChange={(event) => {
            const mode = event.target.value as GameAccess["mode"];
            set({ access: mode === "groups" ? { mode, groupIds: chosen } : { mode } });
          }}>
            <option value="none">{t("只有店员")}</option>
            <option value="everyone">{t("所有玩家")}</option>
            <option value="groups">{t("指定身份组")}</option>
          </select>
        </Row>
        {access.mode === "groups" && (
          <Row label={t("可以启动的身份组")}>
            {groups?.map((group) => {
              const on = chosen.includes(group.id);
              return <button key={group.id} type="button" className="focus-ring rw-chip" aria-pressed={on}
                onClick={() => set({ access: { mode: "groups", groupIds: on ? chosen.filter((id) => id !== group.id) : [...chosen, group.id] } })}>{group.name}</button>;
            })}
            {groups && !groups.length && <Link className="text-[13px] underline" to={`/merchant/${segment(shopCode)}/assets?tab=identities`}>{t("还没有身份组，先去新建")}</Link>}
          </Row>
        )}
        <Row label={t("玩家扫码后看到")}>
          <select className={field} aria-label={t("玩家扫码后看到")} value={game.controls ?? "cabinet"} onChange={(event) => set({ controls: event.target.value as GameControls })}>
            <option value="cabinet">{t("刷卡投币")}</option>
            <option value="text">{t("文字输入")}</option>
          </select>
        </Row>
        <Row label={t("开机后自动启动")}><Switch label={t("开机后自动启动")} checked={starts} onChange={setAuto} /></Row>
        {windows && (
          <Row label={t("它还会启动的程序")} note={windows.allowed.length ? t("{names}，已允许", { names: windows.allowed.map(fileName).join("、") }) : t("kiosk 只运行允许的程序")}>
            {allow.length ? <>
              <span className="text-[13px] text-[var(--admin-warn)]" title={allow.join("\n")}>
                {windows.missing.length ? t("{names} 还没有允许", { names: allow.map(fileName).join("、") }) : t("{names} 被拦截", { names: allow.map(fileName).join("、") })}
              </span>
              <button type="button" className={plainButton} disabled={!!kiosk.busy} onClick={() => void kiosk.edit(allow)}>{t(kiosk.busy === "edit" ? "处理中…" : "允许")}</button>
            </> : <span className="text-[13px] text-[var(--admin-muted)]">{t("没有被拦截的程序")}</span>}
          </Row>
        )}
        <Row wide={!!game.dataDirs?.length} label={t("游戏数据包目录")} note={t("上传的数据包会自动解到这里")}>
          {(game.dataDirs ?? []).map((dir, index) => (
            <span key={index} className="flex items-center gap-1.5">
              <input className={`${field} is-path flex-1`} maxLength={512} spellCheck={false} aria-label={`${t("游戏数据包目录")} ${index + 1}`} placeholder="D:\Games\maimai\option" value={dir}
                onChange={(event) => set({ dataDirs: game.dataDirs!.map((one, at) => (at === index ? event.target.value : one)) })} />
              <button type="button" className={quietButton} aria-label={t("移除目录")} onClick={() => set({ dataDirs: game.dataDirs!.filter((_, at) => at !== index) })}><X size={15} aria-hidden="true" /></button>
            </span>
          ))}
          <button type="button" className={`${plainButton} justify-self-start`} disabled={(game.dataDirs?.length ?? 0) >= 16} onClick={() => set({ dataDirs: [...(game.dataDirs ?? []), ""] })}><Plus size={14} aria-hidden="true" />{t("添加")}</button>
        </Row>
        {kiosk.profile && kiosk.pending && <Notice>{t("kiosk 的修改要重启机台后才生效。")}</Notice>}
        <TaskResult error={kiosk.error} message="" />
        <SaveBar shown={changed || !saved} busy={!!task.busy} error={task.error} problem={problem} onSave={() => void submit()}
          onReset={() => { setDraft(null); setAuto(null); if (!saved) onRemoved(); }} />
      </Section>
      {saved && (
        <>
          <Section title="机台按键">
            <p className="rw-note">{t("投币、测试、服务这些键，这台机台的所有游戏共用。没有单独设置投币的游戏，用这里的投币设置。")}</p>
            <ConfigSection context={context} panes={caps.coin ? ["keys", "coin"] : caps.keys ? ["keys"] : []} adding="keys" collapsed />
          </Section>
          <div className="rw-section">
            <Confirm className={`${quietButton} -ml-2.5`} label={t("删除这个游戏")} question={t("只从列表里移除，机台上的文件不会删除。")} confirm="删除" disabled={!!task.busy} onConfirm={() => void remove()} />
          </div>
        </>
      )}
    </>
  );
}
