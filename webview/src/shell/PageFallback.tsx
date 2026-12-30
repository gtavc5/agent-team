import { useRef } from "react";
import { createPortal } from "react-dom";
import { Icon } from "../ui/Icon";
import { useDialogKeys } from "../workspace/DialogFrame";

type PageFallbackProps = {
  onClose: () => void;
  retry?: () => void;
} & ({ subject: "objectives"; projectName: string } | { subject: "usage" });

export function PageFallback(props: PageFallbackProps) {
  const { onClose, retry, subject } = props;
  const usage = props.subject === "usage";
  const title = usage ? "Usage" : props.projectName;
  const page = useRef<HTMLDivElement>(null);
  useDialogKeys(page, { onEscape: onClose });
  const overlay = (
    <div className="board-overlay" onClick={onClose}>
      <div
        ref={page}
        className={usage ? "board-page usage-page" : "board-page"}
        role="dialog"
        aria-modal="true"
        aria-label={usage ? title : `${title} objectives`}
        tabIndex={-1}
        onClick={(event) => event.stopPropagation()}
      >
        <header className="bp-head no-search">
          <span className="bp-name">{title}</span>
          <button
            type="button"
            className="side-panel-btn bp-close"
            aria-label="Close"
            title="Close"
            data-dialog-focus
            onClick={onClose}
          >
            <Icon name="close" />
          </button>
        </header>
        <div className="bp-empty">
          <p role={retry ? "alert" : "status"}>
            {retry
              ? `Could not load ${subject}. Check your connection and try again.`
              : `Loading ${subject}…`}
          </p>
          {retry && (
            <button type="button" className="btn-secondary" onClick={retry}>
              Retry
            </button>
          )}
        </div>
      </div>
    </div>
  );
  return usage ? createPortal(overlay, document.body) : overlay;
}
