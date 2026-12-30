import { useId, useRef, type ReactNode } from "react";
import { Icon } from "./Icon";
import { useManagedPopover } from "./selectionOverlay";

export function ActionMenu({
  label,
  triggerClass,
  triggerContent,
  listClass,
  children,
}: {
  label: string;
  triggerClass: string;
  triggerContent?: ReactNode;
  listClass: string;
  children: ReactNode;
}) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const sync = useManagedPopover(list, trigger, { restoreFocusOnEscape: true });
  return (
    <>
      <button
        ref={trigger}
        type="button"
        className={triggerClass}
        title={label}
        aria-label={label}
        popoverTarget={id}
      >
        {triggerContent ?? <Icon name="pending" />}
      </button>
      <div
        ref={list}
        id={id}
        className={listClass}
        popover="manual"
        data-popover-surface=""
        role="group"
        aria-label={label}
        // Escape can arrive before the browser queues the toggle notification.
        onBeforeToggle={(e) => sync(e.newState === "open")}
        onToggle={(e) => {
          if (e.newState === "open")
            e.currentTarget
              .querySelector<HTMLElement>("button:enabled,a")
              ?.focus({ preventScroll: true });
        }}
        onClick={(e) => {
          const action = e.target instanceof Element && e.target.closest("button,a");
          if (action && !action.matches(".copy-btn")) e.currentTarget.hidePopover();
        }}
      >
        {children}
      </div>
    </>
  );
}
