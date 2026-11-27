import type { ReactNode } from "react";
import { MdBlock } from "../chat/markdown";
import { Icon } from "../panels/Icon";

// Pieces the board's two views share.

export function DetailSection({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="bp-section">
      <h4 className="bp-section-title">{title}</h4>
      {children}
    </section>
  );
}

export function DetailHead({
  id,
  close,
  children,
}: {
  id: string;
  close: () => void;
  children?: ReactNode;
}) {
  return (
    <div className="bp-detail-head">
      <button className="bp-back" aria-label="Back" onClick={close}>
        ‹
      </button>
      <span className="bp-id">{id}</span>
      {children}
      <button
        className="side-panel-btn bp-close bp-detail-close"
        aria-label="Close details"
        onClick={close}
      >
        <Icon name="close" />
      </button>
    </div>
  );
}

export function detailMarkdown(text: string) {
  return (
    <div className="message-content bp-md">
      <MdBlock>{text}</MdBlock>
    </div>
  );
}

// One filter, whatever it filters by: its label and the rows it gives.
export function FilterChip({
  label,
  count,
  pressed,
  onClick,
  className,
  title,
  disabled,
}: {
  label: ReactNode;
  count: number;
  pressed: boolean;
  onClick: () => void;
  className?: string;
  title?: string;
  disabled?: boolean;
}) {
  return (
    <button
      className={className ? `bp-chip ${className}` : "bp-chip"}
      aria-pressed={pressed}
      title={title}
      disabled={disabled}
      onClick={onClick}
    >
      {label} <span className="bp-chip-count">{count}</span>
    </button>
  );
}
