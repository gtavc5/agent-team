import { useId, useRef, useState, type ComponentProps } from "react";
import { createPortal } from "react-dom";
import { exitPopup } from "../ui/useExitMotion";
import { Icon } from "../ui/Icon";
import { imageDownloadLink } from "../ui/downloadUrl";
import { useDialogKeys } from "../workspace/DialogFrame";
import { LazyOverlay } from "../workspace/LazyOverlay";
import "./ImageLightbox.css";

const loadViewer = () => import("./ImageViewer");

export function PreviewImage(props: ComponentProps<"img">) {
  const [failed, setFailed] = useState<ComponentProps<"img">["src"]>();
  if (failed && failed === props.src)
    return <span className="image-failure">{props.alt || "Image"} · Preview unavailable</span>;
  return <img {...props} onError={() => setFailed(props.src)} />;
}

// Own focus and Escape even while the gesture module is downloading.
export function ImageLightbox({
  src,
  alt,
  suggestedName,
  diagramWidth,
  onClose,
}: {
  src: string;
  alt?: string;
  suggestedName?: string;
  diagramWidth?: string;
  onClose: () => void;
}) {
  const titleId = useId();
  const panel = useRef<HTMLDivElement>(null);
  useDialogKeys(panel, { onEscape: onClose, priority: 3 });
  const link = imageDownloadLink(src, suggestedName);
  const caption = alt?.trim() || link?.download || "Image preview";

  return createPortal(
    <div
      ref={exitPopup}
      data-ui-busy=""
      className="dialog-overlay lightbox-overlay"
      onClick={(e) => {
        e.stopPropagation();
        if (e.target === e.currentTarget || e.target === panel.current) onClose();
      }}
    >
      <div ref={panel} className="lightbox" role="dialog" aria-labelledby={titleId} tabIndex={-1}>
        <header className="lightbox-bar">
          <span id={titleId} className="clip lightbox-title" title={caption}>
            {caption}
          </span>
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
        </header>
        <LazyOverlay
          loader={loadViewer}
          properties={{ src, caption, link, diagramWidth, onClose }}
          contentKey={src}
          loading={<span role="status">Loading…</span>}
          error={(retry) => (
            <button className="btn-secondary" onClick={retry}>
              Retry preview
            </button>
          )}
        />
      </div>
    </div>,
    document.body,
  );
}
