import { useEffect, useState } from "react";
import { api } from "../api";
import { useI18n } from "../i18n";
import { button, primary } from "./merchant/shared";

type LineHost = "clients" | "gateway";
type Setting = {
  host: LineHost;
  drained: boolean;
  others: number | null;
  gatewayBound: boolean;
  /** Only after a change: shops that could not be told yet. */
  failed?: number;
};

const choices: Array<{ host: LineHost; name: string; text: string }> = [
  { host: "clients", name: "分发模式", text: "连接交给每家店在线的启动器和 HINATA IO。店里没有它们在线时，米家和 Home Assistant 设备不是实时的。不占用常驻对象。" },
  { host: "gateway", name: "常驻模式", text: "连接都由平台的一个常驻对象保持，不依赖店里的设备。它一直醒着，按时长计费。" },
];

/** Who keeps the platform's connections to Mijia and Home Assistant, and the button that hands them over. */
export function LineHostPanel() {
  const { t, errorText } = useI18n();
  const [setting, setSetting] = useState<Setting | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    let current = true;
    api<Setting>("/api/v1/admin/line-host")
      .then((result) => current && setSetting(result))
      .catch((caught) => current && setError(errorText(caught instanceof Error ? caught.message : "操作失败")));
    return () => {
      current = false;
    };
    // Read once; the button brings its own answer.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const change = async (host: LineHost) => {
    setBusy(true);
    setError("");
    try {
      setSetting(await api<Setting>("/api/v1/admin/line-host", { method: "PUT", body: JSON.stringify({ host }) }));
    } catch (caught) {
      setError(errorText(caught instanceof Error ? caught.message : "操作失败"));
    }
    setBusy(false);
  };
  return (
    <section className="admin-card grid gap-3.5 p-5" aria-label={t("设备连接方式")}>
      <div>
        <h2 className="text-[15px] font-medium text-[var(--admin-text)]">{t("设备连接方式")}</h2>
        <p className="mt-1 text-[12.5px] leading-relaxed text-[var(--admin-muted)]">
          {t("谁来保持到米家和 Home Assistant 的连接。对这个环境的所有店铺生效，切换时设备会有几秒不是实时的。")}
        </p>
      </div>
      {setting && choices.map(({ host, name, text }) => {
        const active = setting.host === host;
        const unavailable = host === "gateway" && !setting.gatewayBound;
        return (
          <div key={host} className="flex flex-wrap items-start justify-between gap-3 rounded-2xl bg-[var(--admin-surface-press)] px-4 py-3">
            <div className="min-w-0 flex-1 basis-48">
              <p className="flex items-center gap-2 text-[13.5px] font-medium text-[var(--admin-text)]">
                {t(name)}
                {active && <span className="admin-badge is-info">{t("使用中")}</span>}
              </p>
              <p className="mt-1 text-[12.5px] leading-relaxed text-[var(--admin-muted)]">
                {t(unavailable ? "这个环境还没有绑定平台网关，暂时不能使用。" : text)}
              </p>
            </div>
            {!active && (
              <button type="button" className={host === "clients" ? button : primary} disabled={busy || unavailable} onClick={() => void change(host)}>
                {t(busy ? "切换中…" : "切换到此模式")}
              </button>
            )}
          </div>
        );
      })}
      {setting?.host === "clients" && setting.gatewayBound && (
        <p role="status" className="text-[12.5px] leading-relaxed text-[var(--admin-muted)]">
          {!setting.drained ? (
            <>
              {t("常驻对象还没有清空，它仍在计费。平台每小时会再试一次。")}
              <button type="button" className="ml-2 underline" disabled={busy} onClick={() => void change("clients")}>{t("现在再试")}</button>
            </>
          ) : setting.others ? (
            t("这个环境的连接已全部交出。切换时其他环境还有 {count} 条连接在常驻对象上，它们也切到分发模式后才会停止计费。", { count: setting.others })
          ) : (
            t("这个环境的连接已全部交出，平台不再唤醒常驻对象。")
          )}
        </p>
      )}
      {!!setting?.failed && (
        <p role="alert" className="text-[12.5px] text-[var(--admin-fail)]">{t("有 {count} 家店暂时没有通知到，平台会在一小时内补上。", { count: setting.failed })}</p>
      )}
      {error && <p role="alert" className="text-[12.5px] text-[var(--admin-fail)]">{error}</p>}
    </section>
  );
}
