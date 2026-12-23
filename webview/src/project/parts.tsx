import { useEffect, useRef, type ReactNode } from "react";
import { InlineMd, MdBlock, NoLinks } from "../chat/markdown";
import type { Objective } from "../domain/client";
import { Icon } from "../ui/Icon";
import { tProject, useProjectT } from "../ui/i18n/project";

// Pieces the board's two views share.

export function DetailPane({
  id,
  label,
  children,
}: {
  id?: string;
  label: string;
  children: ReactNode;
}) {
  const self = useRef<HTMLElement>(null);
  // If opening a link replaced the focused button, continue from the new detail.
  useEffect(() => {
    if (document.activeElement === document.body) self.current?.focus({ preventScroll: true });
  }, []);
  return (
    <aside id={id} ref={self} tabIndex={-1} className="bp-detail" aria-label={label}>
      {children}
    </aside>
  );
}

export function objectiveRef(
  id: string,
  objective: Objective | undefined,
  onSelect: (id: string) => void,
  title?: string,
  blocking = false,
) {
  if (!objective)
    return (
      <span key={id} className="bp-ref missing" title={tProject("notAnObjective")}>
        <span className="clip">{id}</span>
      </span>
    );
  return (
    <button
      key={id}
      className={`bp-ref st-${objective.status}${blocking ? " blocking" : ""}`}
      title={title}
      onClick={() => onSelect(id)}
    >
      <NoLinks>
        <span className="clip">
          <InlineMd>{objective.title}</InlineMd>
        </span>
      </NoLinks>
    </button>
  );
}

export function DetailSection({
  title,
  meta,
  children,
}: {
  title: string;
  meta?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="bp-section">
      <h4 className="bp-section-title">
        <span>{title}</span>
        {meta !== undefined && meta !== null && (
          <>
            {" "}
            <span className="bp-section-meta">{meta}</span>
          </>
        )}
      </h4>
      {children}
    </section>
  );
}

export function DetailHead({ id, close }: { id: string; close: () => void }) {
  const tr = useProjectT();
  return (
    <div className="bp-detail-head">
      <button
        type="button"
        className="bp-back"
        aria-label={tr("backLabel")}
        title={tr("backLabel")}
        onClick={close}
      >
        <Icon name="chevronLeft" />
      </button>
      <span className="clip bp-id">{id}</span>
      <button
        type="button"
        className="side-panel-btn bp-close bp-detail-close"
        aria-label={tr("closeDetailsLabel")}
        title={tr("closeDetailsLabel")}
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

export function brokenFile({ id, error }: { id: string; error: string }) {
  return (
    <div key={id} className="bp-broken">
      <strong>{id}.toml</strong> {tProject("brokenFileSuffix", { error })}
    </div>
  );
}
