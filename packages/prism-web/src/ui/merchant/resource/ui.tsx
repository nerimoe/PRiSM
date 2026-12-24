import { createContext, useCallback, useContext, useEffect, useId, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { useI18n } from "../../../i18n";
import { staffMessage } from "../shared";

/** The page's own look: flat, thin lines, a label on the left and its control on the right. Classes are in styles.css. */
export const primaryButton = "focus-ring rw-btn rw-btn-primary";
export const plainButton = "focus-ring rw-btn";
export const quietButton = "focus-ring rw-btn rw-btn-quiet";
export const dangerButton = "focus-ring rw-btn rw-btn-danger";
export const field = "focus-ring rw-input";

export function PaneTitle({ title, children, action }: { title: ReactNode; children?: ReactNode; action?: ReactNode }) {
  return (
    <header className="flex items-start justify-between gap-3">
      <div className="min-w-0 flex-1">
        <h2 className="rw-title">{title}</h2>
        {children && <div className="rw-sub">{children}</div>}
      </div>
      {action}
    </header>
  );
}

export function Section({ title, action, children }: { title?: string; action?: ReactNode; children: ReactNode }) {
  const { t } = useI18n();
  return (
    <section className="rw-section" aria-label={title ? t(title) : undefined}>
      {title && <div className="flex items-center justify-between gap-3"><h3 className="rw-h3">{t(title)}</h3>{action}</div>}
      {children}
    </section>
  );
}

/** One setting or fact. `wide` puts the control under the label, for lists and long text. */
export function Row({ label, note, wide = false, children }: { label: ReactNode; note?: ReactNode; wide?: boolean; children?: ReactNode }) {
  return (
    <div className={`rw-row ${wide ? "is-wide" : ""}`}>
      <div className="min-w-0 flex-1">
        <div>{label}</div>
        {note && <div className="rw-note">{note}</div>}
      </div>
      {children !== undefined && <div className="rw-control">{children}</div>}
    </div>
  );
}

export function Switch({ checked, disabled, label, onChange }: { checked: boolean; disabled?: boolean; label: string; onChange: (on: boolean) => void }) {
  return <input type="checkbox" role="switch" className="admin-switch" aria-label={label} checked={checked} disabled={disabled} onChange={(event) => onChange(event.target.checked)} />;
}

export function Notice({ tone = "warn", children, action }: { tone?: "warn" | "bad" | "ok"; children: ReactNode; action?: ReactNode }) {
  return <div role={tone === "bad" ? "alert" : "status"} className={`rw-notice is-${tone}`}><div className="min-w-0 flex-1">{children}</div>{action}</div>;
}

const TILES = [
  "linear-gradient(135deg,#ff6fb5,#7a5cff)", "linear-gradient(135deg,#ffb52e,#f0562b)",
  "linear-gradient(135deg,#8c6bff,#e85aa8)", "linear-gradient(135deg,#3bb0c9,#2f6fe0)",
  "linear-gradient(135deg,#36b37e,#1f8a9e)", "linear-gradient(135deg,#f2709c,#ff9472)",
];
/** The same thing keeps its colour wherever it is shown. */
export const tileColor = (key: string) => {
  let hash = 0;
  for (const char of key) hash = (hash * 31 + char.codePointAt(0)!) >>> 0;
  return TILES[hash % TILES.length]!;
};
export function Tile({ name, colorKey, size = 30 }: { name: string; colorKey: string; size?: number }) {
  return (
    <span className="rw-tile" aria-hidden="true" style={{ background: tileColor(colorKey), width: size, height: size, fontSize: size * 0.42, borderRadius: size * 0.27 }}>
      {[...name.trim()][0]?.toUpperCase() ?? "?"}
    </span>
  );
}

/** Credits in the cabinet: dots while they can be counted at a glance, and always the number. */
export function CoinDots({ value, cap, old }: { value: number; cap: number | null; old: boolean }) {
  const { t } = useI18n();
  return (
    <div className={`flex items-center gap-1.5 ${old ? "opacity-50" : ""}`} title={old ? t("最后一次上报的币数") : undefined}>
      {cap !== null && cap <= 10 && Array.from({ length: cap }, (_, index) => <i key={index} className={`rw-dot ${index < value ? "is-on" : ""}`} aria-hidden="true" />)}
      <span className="ml-1 text-[13px] tabular-nums text-[var(--admin-muted)]">
        {cap === null ? t("{count} 币", { count: value }) : t("{count} / {cap} 币", { count: value, cap })}
      </span>
    </div>
  );
}

/** Sections with unsaved changes report here, so that leaving them asks first. */
export const UnsavedContext = createContext<(key: string, unsaved: boolean) => void>(() => {});
export function useUnsaved(unsaved: boolean) {
  const report = useContext(UnsavedContext);
  const key = useId();
  useEffect(() => {
    report(key, unsaved);
    return () => report(key, false);
  }, [key, report, unsaved]);
}
export function useReportUnsaved() {
  const report = useContext(UnsavedContext);
  const key = useId();
  return useCallback((unsaved: boolean) => report(key, unsaved), [key, report]);
}

/** Shown while a section's settings differ from what is stored. */
export function SaveBar({ shown, busy, error, problem, onSave, onReset }: {
  shown: boolean; busy: boolean; error: string; /** Why it cannot be saved as it stands. */ problem?: string | null; onSave: () => void; onReset: () => void;
}) {
  const { t } = useI18n();
  useUnsaved(shown);
  if (!shown) return null;
  return (
    <div className="rw-savebar">
      <p role={error ? "alert" : "status"} className={`min-w-0 flex-1 text-[13px] ${error ? "text-coral" : "text-[var(--admin-muted)]"}`}>
        {error || problem || t("有修改还没有保存")}
      </p>
      <button type="button" className={quietButton} disabled={busy} onClick={onReset}>{t("放弃修改")}</button>
      <button type="button" className={primaryButton} disabled={busy || !!problem} onClick={onSave}>{t(busy ? "保存中…" : "保存")}</button>
    </div>
  );
}

/** Runs one request at a time and keeps what it answered. */
export function useTask() {
  const { t } = useI18n();
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const run = async <T,>(label: string, work: () => Promise<T>, done?: string): Promise<T | null> => {
    if (busy) return null;
    setBusy(label);
    setError("");
    setMessage("");
    try {
      const result = await work();
      if (done) setMessage(done);
      return result;
    } catch (caught) {
      setError(caught instanceof Error ? staffMessage(caught) : t("操作失败"));
      return null;
    } finally {
      setBusy("");
    }
  };
  return { busy, error, message, run, setError, setMessage };
}
export function TaskResult({ error, message }: { error: string; message: string }) {
  if (error) return <Notice tone="bad">{error}</Notice>;
  return message ? <Notice tone="ok"><span className="select-text">{message}</span></Notice> : null;
}

/**
 * Asks once more, in a small card at the button, before something that disturbs players or cannot be
 * undone. Nothing around it moves.
 */
export function Confirm({ label, question, confirm = "确定", disabled, className = plainButton, onConfirm }: {
  label: ReactNode; question: string; confirm?: string; disabled?: boolean; className?: string; onConfirm: () => void;
}) {
  const { t } = useI18n();
  const [place, setPlace] = useState<CSSProperties | null>(null);
  const root = useRef<HTMLSpanElement>(null);
  const close = () => { setPlace(null); root.current?.querySelector("button")?.focus(); };
  useEffect(() => {
    if (!place) return;
    const outside = (event: PointerEvent) => { if (!root.current?.contains(event.target as Node)) setPlace(null); };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [place]);
  /** On the page's side of the button with room for it. */
  const ask = () => {
    const at = root.current!.getBoundingClientRect();
    const page = root.current!.closest(".rw-main")?.getBoundingClientRect() ?? { left: 0, right: window.innerWidth, bottom: window.innerHeight };
    const width = Math.min(300, page.right - page.left - 32);
    const left = Math.max(page.left + 16, Math.min(at.left, page.right - 16 - width)) - at.left;
    const below = Math.min(window.innerHeight, page.bottom) - at.bottom >= 130;
    setPlace({ width, left, ...(below ? { top: "calc(100% + 6px)" } : { bottom: "calc(100% + 6px)" }) });
  };
  return (
    <span ref={root} className="rw-confirm" onKeyDown={(event) => { if (event.key === "Escape" && place) { event.stopPropagation(); close(); } }}>
      <button type="button" className={className} disabled={disabled} aria-haspopup="dialog" aria-expanded={!!place} onClick={() => (place ? setPlace(null) : ask())}>{label}</button>
      {place && (
        <span role="alertdialog" aria-label={question} className="rw-confirm-card" style={place}>
          <span>{question}</span>
          <span className="flex justify-end gap-1.5">
            <button type="button" className={quietButton} onClick={close}>{t("取消")}</button>
            <button type="button" autoFocus className={dangerButton} disabled={disabled} onClick={() => { setPlace(null); onConfirm(); }}>{t(confirm)}</button>
          </span>
        </span>
      )}
    </span>
  );
}
