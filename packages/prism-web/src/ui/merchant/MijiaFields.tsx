import { useEffect, useState } from "react";
import { api } from "../../api";
import { useI18n } from "../../i18n";
import { Field, button, input, primary, staffMessage } from "./shared";

/** A Mijia account the shop signed in to; its tokens never come back. */
export type MijiaAccount = { id: string; name: string; signInNeeded: boolean; devices: number };

/** Chosen in place of an account to sign in to one. */
export const NEW_MIJIA = "new_mijia";
export const isMijia = (connection: string) => connection === NEW_MIJIA || connection.startsWith("mi_");

export function useMijiaAccounts(shopId: string) {
  const [accounts, setAccounts] = useState<MijiaAccount[] | null>(null);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    let current = true;
    api<{ accounts: MijiaAccount[] }>(`/api/v1/merchant/mijia-accounts?shopId=${encodeURIComponent(shopId)}`)
      .then((result) => current && setAccounts(result.accounts))
      .catch(() => current && setAccounts([]));
    return () => {
      current = false;
    };
  }, [shopId, revision]);
  return { accounts, reload: () => setRevision((value) => value + 1) };
}

type Device = { entityId: string; name: string; online: boolean };

/** The device of an account a resource is on, chosen from what the account has. */
export function MijiaDeviceField({ shopId, account, capability, value, change, reload, removed }: {
  shopId: string;
  account: MijiaAccount;
  capability: "power" | "climate";
  value: string;
  change: (entityId: string) => void;
  reload: () => void;
  removed: () => void;
}) {
  const { t } = useI18n();
  const [devices, setDevices] = useState<Device[] | null>(null);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let current = true;
    setDevices(null);
    setError("");
    if (account.signInNeeded) return;
    api<Record<"power" | "climate", Device[]>>(
      `/api/v1/merchant/mijia-accounts/${encodeURIComponent(account.id)}/devices?shopId=${encodeURIComponent(shopId)}`,
    )
      .then((result) => current && setDevices(result[capability]))
      .catch((failure) => {
        if (!current) return;
        setError(failure instanceof Error ? staffMessage(failure) : t("操作失败"));
      });
    return () => {
      current = false;
    };
  }, [account.id, account.signInNeeded, shopId, capability, attempt]);
  const remove = async () => {
    if (!window.confirm(t("移除后平台不再连接这个米家账号。确定移除吗？"))) return;
    try {
      await api(`/api/v1/merchant/mijia-accounts/${encodeURIComponent(account.id)}?shopId=${encodeURIComponent(shopId)}`, { method: "DELETE" });
      removed();
    } catch (failure) {
      setError(failure instanceof Error ? staffMessage(failure) : t("操作失败"));
    }
  };
  if (account.signInNeeded)
    return (
      <div className="grid gap-3">
        <p role="alert" className="text-xs text-coral">{t("这个米家账号的登录已失效，它的设备暂时不能控制。请用同一个账号重新登录，设备不用重新选择。")}</p>
        <MijiaSignIn shopId={shopId} done={reload} />
      </div>
    );
  const chosen = devices?.some((device) => device.entityId === value);
  return (
    <div className="grid gap-2">
      <Field label={capability === "power" ? "米家开关" : "米家空调"}>
        <select className={input} required value={value} disabled={!devices && !value} onChange={(event) => change(event.target.value)}>
          <option value="" disabled>{t(devices || error ? "请选择设备" : "正在读取设备…")}</option>
          {value && !chosen && <option value={value}>{devices ? t("已选的设备（账号里找不到了）") : t("已选的设备")}</option>}
          {devices?.map((device) => (
            <option key={device.entityId} value={device.entityId}>
              {device.online ? device.name : t("{name}（离线）", { name: device.name })}
            </option>
          ))}
        </select>
      </Field>
      {devices?.length === 0 && (
        <p className="text-xs text-ink/55">{t(capability === "power" ? "这个账号里没有可用的插座或开关。" : "这个账号里没有可用的空调。")}</p>
      )}
      {account.devices === 0 && !value && (
        <button type="button" className="justify-self-start text-xs text-ink/55 underline" onClick={() => void remove()}>{t("移除这个米家账号")}</button>
      )}
      {error && (
        <p role="alert" className="flex flex-wrap items-center gap-2 text-xs text-coral">
          {error}
          <button type="button" className="underline" onClick={() => setAttempt((count) => count + 1)}>{t("重试")}</button>
        </p>
      )}
    </div>
  );
}

/**
 * Sign in to a Mijia account. Xiaomi sends the browser to an address that does
 * not open, so the address itself is what has to be brought back here.
 */
export function MijiaSignIn({ shopId, done }: { shopId: string; done: (account: MijiaAccount) => void }) {
  const { t } = useI18n();
  const [ticket, setTicket] = useState("");
  const [url, setUrl] = useState("");
  const [address, setAddress] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const query = `shopId=${encodeURIComponent(shopId)}`;
  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    setError("");
    try {
      await work();
    } catch (failure) {
      setError(failure instanceof Error ? staffMessage(failure) : t("操作失败"));
    }
    setBusy(false);
  };
  const start = () => run(async () => {
    const link = await api<{ url: string; ticket: string }>(`/api/v1/merchant/mijia-accounts/sign-in?${query}`, { method: "POST", body: "{}" });
    setTicket(link.ticket);
    setUrl(link.url);
    setAddress("");
  });
  const finish = () => run(async () => {
    const { account } = await api<{ account: MijiaAccount }>(`/api/v1/merchant/mijia-accounts?${query}`, {
      method: "POST", body: JSON.stringify({ ticket, address: address.trim() }),
    });
    setTicket("");
    setAddress("");
    done(account);
  });
  // Seen before it is sent, because it is the mistake people make.
  const early = /^https:\/\/([a-z0-9-]+\.)*account\.xiaomi\.com\//i.test(address.trim());
  return (
    <div className="grid gap-3 rounded-xl border border-ink/10 bg-panel p-3 text-[13px] leading-relaxed">
      {!ticket ? (
        <>
          <p className="text-ink/65">{t("登录后平台可以读取并开关这个账号里的设备。目前只支持中国大陆区的米家账号。")}</p>
          <button type="button" className={`${primary} justify-self-start`} disabled={busy} onClick={() => void start()}>{t("登录米家账号")}</button>
        </>
      ) : (
        <>
          <ol className="grid list-decimal gap-2 pl-5 text-ink/80">
            <li>
              <a className="font-medium text-mint underline" href={url} target="_blank" rel="noreferrer">{t("打开小米登录页面")}</a>
              {t("，登录并点「同意」。")}
            </li>
            <li>{t("浏览器会跳到一个打不开的页面，这是正常的。")}</li>
            <li>{t("复制那个页面地址栏里的完整网址，粘贴到下面。它以 http://homeassistant.local:8123 开头。")}</li>
          </ol>
          <Field label="跳转后的网址">
            <input
              className={`${input} font-mono`}
              autoComplete="off"
              spellCheck={false}
              placeholder="http://homeassistant.local:8123/api/webhook/…?code=…"
              value={address}
              onChange={(event) => setAddress(event.target.value)}
              // This sits inside the resource's own form, which Enter would save.
              onKeyDown={(event) => {
                if (event.key !== "Enter") return;
                event.preventDefault();
                if (address.trim() && !early && !busy) void finish();
              }}
            />
          </Field>
          {early && <p role="alert" className="text-xs text-coral">{t("这还是小米的授权页面。请先在那个页面点「同意」，等跳到打不开的页面后再复制网址。")}</p>}
          <div className="flex flex-wrap gap-2">
            <button type="button" className={primary} disabled={busy || !address.trim() || early} onClick={() => void finish()}>{t("完成登录")}</button>
            <button type="button" className={button} disabled={busy} onClick={() => void start()}>{t("换一个登录链接")}</button>
          </div>
        </>
      )}
      {error && <p role="alert" className="text-xs text-coral">{error}</p>}
    </div>
  );
}
