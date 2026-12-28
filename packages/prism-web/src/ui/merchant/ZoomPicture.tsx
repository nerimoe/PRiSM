import { useRef } from "react";
import { X } from "lucide-react";
import { useI18n } from "../../i18n";

/**
 * A picture that fills the window when clicked; a click or Esc puts it back. Screenshots are data
 * URLs, which browsers refuse to open as a page of their own, so a link to one shows nothing.
 */
export function ZoomPicture({ src, alt, className, imgClassName }: {
  src: string; alt: string; className?: string; imgClassName?: string;
}) {
  const { t } = useI18n();
  const view = useRef<HTMLDialogElement>(null);
  return (
    <>
      <button
        type="button"
        className={`focus-ring cursor-zoom-in ${className ?? ""}`}
        title={t("点击放大")}
        onClick={() => view.current?.showModal()}
      >
        <img src={src} alt={alt} className={imgClassName} />
      </button>
      <dialog ref={view} className="zoom-view" aria-label={alt} onClick={() => view.current?.close()}>
        <button type="button" className="focus-ring" aria-label={t("关闭")}>
          <X size={20} aria-hidden="true" />
        </button>
        <img src={src} alt={alt} />
      </dialog>
    </>
  );
}
