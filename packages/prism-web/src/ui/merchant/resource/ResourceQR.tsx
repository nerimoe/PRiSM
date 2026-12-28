import { useRef } from "react";
import { Printer } from "lucide-react";
import { QRCodeSVG } from "qrcode.react";
import type { Resource } from "../../../api";
import { useI18n } from "../../../i18n";
import { button, primary, useCopy } from "../shared";
import { plainButton, primaryButton } from "./ui";

/** `beside` puts what can be done with the code next to it, for a page; a dialog has it underneath. */
export function ResourceQR({ device, beside = false }: { device: Resource; beside?: boolean }) {
  const { t } = useI18n();
  const [copied, copy] = useCopy();
  const code = useRef<HTMLDivElement>(null);
  const url = `${window.location.origin}/t/${device.shopPublicId}/${device.publicId}`;
  function print() {
    const svg = code.current?.querySelector("svg")?.outerHTML;
    const view = window.open("", "_blank", "width=480,height=640");
    if (!svg || !view) return;
    const name = document.createElement("h1");
    name.textContent = device.name;
    view.document.title = device.name;
    view.document.body.innerHTML = `<main style="display:grid;justify-items:center;gap:16px;padding:32px;font-family:system-ui,sans-serif">${svg}${name.outerHTML}</main>`;
    view.document.querySelector("svg")?.setAttribute("width", "320");
    view.document.querySelector("svg")?.setAttribute("height", "320");
    view.focus();
    view.print();
  }
  return (
    <div className={beside ? "rw-qr" : "grid justify-items-center gap-5"}>
      <div ref={code} className="rounded-xl bg-white p-4">
        <QRCodeSVG value={url} size={224} level="M" />
      </div>
      <div className={beside ? "grid justify-items-start gap-4" : "contents"}>
      {!beside && <h3 className="text-lg font-semibold">{device.name}</h3>}
      <div className={`flex flex-wrap gap-2 ${beside ? "" : "justify-center"}`}>
        <button type="button" className={beside ? primaryButton : primary} onClick={print}>
          <Printer size={16} aria-hidden="true" />
          {t("打印")}
        </button>
        <button type="button" className={beside ? plainButton : button} onClick={() => copy(url)}>
          {t(
            copied === "copied"
              ? "已复制"
              : copied === "failed"
                ? "复制失败"
                : "复制链接 / 写入 NFC",
          )}
        </button>
        <a className={beside ? plainButton : button} href={url} target="_blank" rel="noreferrer">
          {t("测试扫码入口")}
        </a>
      </div>
      <p className={`max-w-sm text-xs ${beside ? "" : "text-center"} leading-relaxed text-ink/55`}>
        {t("NFC：用任意 NFC 写入工具把这个链接写进标签，记录类型选网址（NDEF URI）。iPhone 碰一下会直接打开 PRiSM Link（App Clip，免安装），其它手机用浏览器打开。")}
      </p>
      </div>
    </div>
  );
}
