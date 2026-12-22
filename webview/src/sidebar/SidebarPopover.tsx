import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Icon, type IconName } from "../ui/Icon";
import { useManagedPopover } from "../ui/selectionOverlay";
import "./SidebarPopover.css";

export function SidebarPopover({
  label,
  icon,
  triggerContent,
  onOpenChange,
  headerAction,
  sidebarOpen,
  triggerClass,
  className,
  hint,
  children,
}: {
  label: string;
  icon?: IconName;
  triggerContent?: ReactNode;
  headerAction?: ReactNode;
  onOpenChange?: (open: boolean) => void;
  sidebarOpen: boolean;
  triggerClass?: string;
  className: string;
  hint?: string;
  children: ReactNode | ((open: boolean) => ReactNode);
}) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLElement>(null);
  const syncManagedPopover = useManagedPopover(panel, trigger, { restoreFocusOnEscape: true });
  // Keep the top-layer popover attached to its trigger through keyboard collapse and resize.
  useEffect(() => {
    if (!open || !trigger.current) return;
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting) panel.current?.hidePopover?.();
    });
    observer.observe(trigger.current);
    return () => {
      observer.disconnect();
    };
  }, [open]);
  useEffect(() => {
    if (!sidebarOpen) panel.current?.hidePopover?.();
  }, [sidebarOpen]);

  return (
    <>
      <button
        type="button"
        ref={trigger}
        title={label}
        className={triggerClass}
        aria-label={label}
        aria-expanded={open}
        popoverTarget={id}
      >
        {icon ? <Icon name={icon} /> : triggerContent}
      </button>
      {createPortal(
        <section
          id={id}
          className={className}
          ref={panel}
          popover="manual"
          data-popover-surface=""
          aria-label={label}
          onToggle={(event) => {
            const visible = event.newState === "open";
            syncManagedPopover(visible);
            setOpen(visible);
            onOpenChange?.(visible);
          }}
        >
          <header>
            <h2 title={hint}>{label}</h2>
            {headerAction}
            <button
              type="button"
              aria-label={`Close ${label.toLowerCase()}`}
              title={`Close ${label.toLowerCase()}`}
              popoverTarget={id}
              popoverTargetAction="hide"
            >
              <Icon name="close" />
            </button>
          </header>
          {typeof children === "function" ? children(open) : children}
        </section>,
        document.body,
      )}
    </>
  );
}
