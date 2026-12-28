import { useEffect, useState, type CSSProperties } from "react";
import { Camera, CreditCard, Play, RotateCw, Square, Type, Wrench } from "lucide-react";
import type { HostProgram, Resource, ResourceOccupancyView } from "../../../api";
import { useI18n } from "../../../i18n";
import { deviceActions } from "../resource-capabilities";
import { stayLength, tileView } from "../resource-tile";
import { ZoomPicture } from "../ZoomPicture";
import { overtaken, shownNow, type Commanded } from "./machine-now";
import { CoinDots, Confirm, TaskResult, field, plainButton, primaryButton, quietButton, tileColor } from "./ui";
import { useActions, type PaneContext } from "./use-actions";

/** The coin a game takes: its own, or the machine's. */
export const coinOf = (device: Resource, game: HostProgram | null) =>
  game?.coin ?? {
    keyId: device.coin?.keyId ?? device.coinKeyId ?? null,
    cap: device.coin?.cap ?? device.coinCap ?? null,
    afterSwipe: device.coin?.afterSwipe ?? device.coinAfterSwipe ?? false,
  };

/** The last picture taken of each machine's screen, kept while the page is open. */
const screens = new Map<string, { src: string; at: string; ratio?: number }>();

/**
 * The machine as it is played: its screen, who is on it, its credits, and the buttons that act on
 * it. `game` is one of the Launcher's; a machine without any is its own single game.
 */
export function MachinePlay({ context, game, occupancy }: {
  context: PaneContext; game: HostProgram | null; occupancy?: ResourceOccupancyView;
}) {
  const { t } = useI18n();
  const { device, state, reload, canManage, canOperate } = context;
  const actions = useActions(context);
  const [screen, setScreen] = useState(() => screens.get(device.id) ?? null);
  const [typing, setTyping] = useState<"card" | "text" | null>(null);
  const [card, setCard] = useState("");
  const [text, setText] = useState("");
  // What was just started or stopped, and maintenance just ended, until the machine says so itself: see `machine-now.ts`.
  const [asked, setAsked] = useState<Commanded<string | null> | null>(null);
  const [ended, setEnded] = useState<Commanded<boolean> | null>(null);
  useEffect(() => {
    if (asked && overtaken(device.hostProgram, asked)) setAsked(null);
  }, [asked, device.hostProgram]);
  useEffect(() => {
    if (ended && overtaken(device.hostMaintenance, ended)) setEnded(null);
  }, [ended, device.hostMaintenance]);
  /**
   * The Launcher holds its automatic start back. The shop's list says so, as it says which game
   * runs, and the hub says when either changed: the machine is not asked for it.
   */
  const paused = !!device.host && canManage && shownNow(device.hostMaintenance, ended) === true;
  const reported = device.hostOnline === false ? null : device.hostProgram ?? null;
  const program = asked && !overtaken(device.hostProgram, asked) ? asked.value : reported;

  const running = !!game && program === game.name;
  // Coins, cards and keys go to whatever runs. While no game is known to run they can still be sent through the IO.
  const acting = !game || running || program === null;
  const names = deviceActions(device);
  const view = tileView(device, state, occupancy, undefined, false);
  const seat = view.seats?.occupants[0];
  const stay = seat ? stayLength(seat.startedAt, Date.now()) : null;
  const off = !device.enabled || !canOperate || !!actions.busy;
  const hostOff = off || device.hostOnline !== true;
  const coin = coinOf(device, game);
  const keyed = names.includes("key.press") ? (device.keys ?? []).filter((key) => key.id !== coin.keyId) : [];
  const typable = !!device.host && canManage;
  const other = game && program && !running ? device.host?.programs.find((one) => one.name === program) : null;
  const title = game ? (game.title ?? game.name) : device.name;

  async function start() {
    if (!await actions.command({ action: "switch", name: game!.name }, t("正在启动{name}", { name: title }))) return;
    setAsked({ value: game!.name, before: device.hostProgram });
    // The relay has stored what runs before the command answers, so this read shows it.
    void reload();
  }
  /** Closes this game and nothing else: it stays closed, and the next boot is an ordinary one. */
  async function stop() {
    if (!await actions.command({ action: "stop" }, t("已停止"))) return;
    setAsked({ value: null, before: device.hostProgram });
    void reload();
  }
  /** The Launcher ends what runs before it opens a game, the same one too. */
  async function restart() {
    if (await actions.command({ action: "switch", name: game!.name }, t("正在重开{name}", { name: title }), "restart")) void reload();
  }
  async function resume() {
    const answer = await actions.command({ action: "maintenance.set", enabled: false }, t("已结束维护"), "resume");
    // The Launcher says it has ended with its next beat, after this answer: the hub's word of that
    // brings the read. That holds after a failure too, when maintenance ended and the default game did not start.
    if (answer?.maintenance === false) setEnded({ value: false, before: device.hostMaintenance });
  }
  async function takeScreen() {
    const answer = await actions.command({ action: "screenshot" }, "", "screenshot");
    if (typeof answer?.data !== "string") return;
    const next = {
      src: `data:${typeof answer.mime === "string" ? answer.mime : "image/jpeg"};base64,${answer.data}`,
      at: new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }),
      ratio: Number(answer.width) / Number(answer.height) || undefined,
    };
    screens.set(device.id, next);
    setScreen(next);
  }

  const occupants = view.seats?.occupants.map((one) => one.displayName ?? one.playerId).join("、");
  const status = other
    ? t("现在运行的是{name}", { name: other.title ?? other.name })
    : game && device.hostOnline === false
      ? t("启动器离线")
      : game && !running
        ? t("没有在运行")
        : occupants
          ? stay && t("{name}在玩，{time}", {
              name: occupants,
              time: stay.hours ? t("{hours} 时 {minutes} 分", stay) : t("{minutes} 分钟", { minutes: stay.minutes }),
            })
          : t(device.relayOnline === false ? "机台离线" : "没有人在玩");

  return (
    <div className="grid gap-4">
      {paused && (
        <div role="status" className="maintenance-banner">
          <span className="icon"><Wrench size={18} aria-hidden="true" /></span>
          <div className="min-w-0 flex-1">
            <strong>{t("维护模式已开启")}</strong>
            <p>{t("游戏退出后、开机后都不会自动启动。")}</p>
          </div>
          <button type="button" className={plainButton} disabled={hostOff} onClick={() => void resume()}>{t("结束维护")}</button>
        </div>
      )}
      <div className={device.host && canManage ? "rw-play" : "grid gap-4"}>
        {device.host && canManage && (
          <div className="rw-stage" style={{ background: tileColor(game?.name ?? device.id), ...(screen?.ratio && acting && { "--ratio": screen.ratio }) } as CSSProperties}>
            {screen && acting
              ? <ZoomPicture src={screen.src} alt={t("{name} 截屏", { name: device.name })} className="block size-full" />
              : <span className="rw-stage-name" aria-hidden="true">{[...title.trim()][0]}</span>}
            {acting && (
              <button type="button" className="focus-ring rw-stage-btn" disabled={hostOff} onClick={() => void takeScreen()}>
                <Camera size={14} aria-hidden="true" />
                {actions.busy === "screenshot" ? t("截屏中…") : screen ? t("{time} 的画面", { time: screen.at }) : t("截取画面")}
              </button>
            )}
          </div>
        )}
        <div className="grid min-w-0 gap-3.5">
          <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
            <div className="min-w-0">
              <h2 className="rw-title">{title}</h2>
              <p className="rw-sub !text-[13px]">{status}</p>
            </div>
            {running && canManage && canOperate && (
              <div className="flex flex-wrap gap-1">
                <Confirm className={quietButton} disabled={hostOff} confirm="重开"
                  label={<><RotateCw size={14} aria-hidden="true" />{t(actions.busy === "restart" ? "重开中…" : "重开")}</>}
                  question={t("游戏会关掉再重新打开。")} onConfirm={() => void restart()} />
                <Confirm className={quietButton} disabled={hostOff} confirm="停止"
                  label={<><Square size={12} aria-hidden="true" />{t("停止")}</>}
                  question={t("停止后不会自动重开，下次开机照常启动。")} onConfirm={() => void stop()} />
              </div>
            )}
          </div>
          {acting && view.coins && <CoinDots value={view.coins.value} cap={game ? coin.cap : view.coins.cap} old={view.coins.old} />}
          {canOperate && (
            <div className="rw-ops">
              {game && !running && canManage && (
                <button type="button" className={program === null && names.includes("coin") ? plainButton : primaryButton} disabled={hostOff} onClick={() => void start()}>
                  <Play size={14} aria-hidden="true" />{t(actions.busy === "switch" ? "启动中…" : "启动")}
                </button>
              )}
              {acting && names.includes("coin") && coin.keyId && (
                <button type="button" className={`${primaryButton} order-first`} disabled={off} onClick={() => void actions.send("coin")}>
                  {t(actions.busy === "coin" ? "投币中…" : "投一币")}
                </button>
              )}
              {acting && names.includes("aime.scan") && (
                <button type="button" className={plainButton} aria-expanded={typing === "card"} disabled={off} onClick={() => setTyping(typing === "card" ? null : "card")}>
                  <CreditCard size={16} aria-hidden="true" />{t("刷卡")}
                </button>
              )}
            </div>
          )}
          {canOperate && acting && (keyed.length > 0 || typable) && (
            <div className="rw-keys" role="group" aria-label={t("按键")}>
              <span className="rw-keys-name" aria-hidden="true">{t("按键")}</span>
              {keyed.map((key) => (
                <button key={key.id} type="button" className="focus-ring rw-key" disabled={off} onClick={() => void actions.send("key.press", { keyId: key.id }, `key:${key.id}`)}>
                  {key.name}
                </button>
              ))}
              {typable && (
                <button type="button" className="focus-ring rw-key" aria-expanded={typing === "text"} disabled={hostOff} onClick={() => setTyping(typing === "text" ? null : "text")}>
                  <Type size={14} aria-hidden="true" />{t("输入文字")}
                </button>
              )}
            </div>
          )}
        </div>
      </div>
      {typing === "card" && (
        <form className="flex gap-2" onSubmit={(event) => { event.preventDefault(); if (card.length === 20) void actions.send("aime.scan", { cardNumber: card }); }}>
          <input autoFocus className={`${field} flex-1 font-mono`} inputMode="numeric" placeholder={t("20 位卡号")} aria-label={t("卡号")} value={card}
            onChange={(event) => setCard(event.target.value.replace(/\D/g, "").slice(0, 20))} />
          <button type="submit" className={plainButton} disabled={off || card.length !== 20}>{t("刷卡")}</button>
        </form>
      )}
      {typing === "text" && (
        <form className="flex gap-2" onSubmit={(event) => { event.preventDefault(); if (text) void actions.command({ action: "text", text }).then((done) => done && setText("")); }}>
          <input autoFocus className={`${field} flex-1`} maxLength={256} placeholder={t("输入要发送到当前窗口的文字")} aria-label={t("输入文字")} value={text} onChange={(event) => setText(event.target.value)} />
          <button type="submit" className={plainButton} disabled={hostOff || !text}>{t("发送")}</button>
        </form>
      )}
      <TaskResult error={actions.error} message={actions.message} />
    </div>
  );
}
