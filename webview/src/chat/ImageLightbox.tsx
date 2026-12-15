import { useId, useRef } from "react";
import { createPortal } from "react-dom";
import { exitPanel } from "../ui/useExitMotion";
import { Icon } from "../ui/Icon";
import { imageDownloadLink } from "../ui/downloadUrl";
import { useDialogKeys } from "../workspace/DialogFrame";

export function ImageLightbox({
  src,
  alt,
  suggestedName,
  onClose,
}: {
  src: string;
  alt?: string;
  suggestedName?: string;
  onClose: () => void;
}) {
  const titleId = useId();
  const panel = useRef<HTMLDivElement>(null);
  useDialogKeys(panel, { onEscape: onClose });
  const link = imageDownloadLink(src, suggestedName);
  const caption = alt?.trim() || link?.download || "Image preview";

  return createPortal(
    <div
      ref={exitPanel}
      className="dialog-overlay lightbox-overlay"
      onClick={(e) => {
        e.stopPropagation();
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={panel}
        className="lightbox"
        role="dialog"
        aria-labelledby={titleId}
        tabIndex={-1}
        onClick={(e) => {
          if (e.target === e.currentTarget) onClose();
        }}
      >
        <header className="lightbox-bar">
          <span id={titleId} className="clip lightbox-title" title={caption}>
            {caption}
          </span>
          <div className="lightbox-actions">
            {link && (
              <a
                className="lightbox-btn"
                aria-label="Download"
                title="Download"
                href={link.href}
                download={link.download}
                {...(link.external && { target: "_blank", rel: "noopener noreferrer" })}
              >
                <Icon name="download" />
              </a>
            )}
            <button
              type="button"
              className="lightbox-btn"
              data-dialog-focus
              aria-label="Close"
              title="Close"
              onClick={onClose}
            >
              <Icon name="close" />
            </button>
          </div>
        </header>
        <div
          className="lightbox-stage"
          onClick={(e) => {
            if (e.target === e.currentTarget) onClose();
          }}
        >
          <img className="lightbox-img" src={src} alt={alt ?? caption} />
        </div>
      </div>
    </div>,
    document.body,
  );
}
