import { createPortal } from "react-dom";
import { useSidebarPopover } from "./SidebarPopover";
import { useEffect, useId, useState } from "react";
import { CopyButton } from "../ui/CopyButton";
import { Icon } from "../ui/Icon";

export type ActionStatus = {
  text: string;
  tone?: "saved" | "error" | "relay" | "preparing" | "renew";
  detail?: string;
};

// Use the same button for the result. Inspecting a failure must not repeat
// the request, especially if the button would toggle a subscription.
export function FeedbackButton({
  icon,
  label,
  hint = label,
  className,
  busy,
  status,
  pressed,
  disabled,
  shortcut,
  visible,
  onRun,
}: {
  icon: "bell" | "testPush" | "camera";
  label: string;
  hint?: string;
  className: string;
  busy: boolean;
  status?: ActionStatus;
  pressed?: boolean;
  disabled?: boolean;
  shortcut?: string;
  visible: boolean;
  onRun: () => void;
}) {
  const id = useId();
  const [expired, setExpired] = useState<ActionStatus>();
  const [open, setOpen] = useState(false);
  const current = status !== expired ? status : undefined;
  const tone = busy ? undefined : current?.tone;
  const detail = current?.detail;
  const inspect = !!(tone === "error" || tone === "relay" || detail || disabled);
  const { trigger, panel, syncManagedPopover } = useSidebarPopover(open, visible && inspect);
  const text = (disabled && !busy ? hint : current?.text) || hint;
  useEffect(() => {
    if (!current || busy || open || current.tone === "renew") return;
    const timer = setTimeout(
      () => setExpired(current),
      detail || current.tone === "error" ? 8000 : 2500,
    );
    return () => clearTimeout(timer);
  }, [current, busy, open, detail]);
  return (
    <>
      <button
        type="button"
        ref={trigger}
        className={className}
        aria-label={label}
        aria-keyshortcuts={shortcut}
        aria-pressed={pressed}
        aria-busy={busy}
        aria-expanded={inspect ? open : undefined}
        data-unavailable={disabled || undefined}
        aria-describedby={id}
        data-feedback={tone}
        title={detail ? text + " — " + detail : text}
        disabled={busy}
        popoverTarget={inspect ? id + "-details" : undefined}
        onClick={inspect ? undefined : onRun}
      >
        <Icon
          name={
            busy
              ? "refresh"
              : tone === "error"
                ? "alert"
                : tone === "relay"
                  ? "info"
                  : tone === "saved" && icon !== "bell"
                    ? "check"
                    : icon
          }
          className={busy ? "action-spinning" : undefined}
        />
        {tone === "renew" && <span className="sidebar-debug-dot" aria-hidden="true" />}
      </button>
      <span className="sidebar-feedback-live" id={id} aria-live="polite" aria-atomic="true">
        {(current || disabled) && text}
      </span>
      {createPortal(
        <section
          ref={panel}
          id={id + "-details"}
          popover="manual"
          data-popover-surface=""
          className="sidebar-feedback-detail"
          role="group"
          aria-label={label}
          onBeforeToggle={(e) => {
            syncManagedPopover(e.newState === "open");
            setOpen(e.newState === "open");
          }}
        >
          {detail && tone === "saved" && (
            <CopyButton
              label="Copy snapshot path"
              icon="copyPath"
              className="icon-btn"
              source={detail}
              text={() => detail}
            />
          )}
          <span>{text}</span>
          {detail && <div>{detail}</div>}
          {!disabled && (
            <button
              type="button"
              className="btn-inline btn-quiet"
              onClick={() => {
                panel.current?.hidePopover?.();
                onRun();
              }}
            >
              {icon === "testPush" ? "Send again" : tone === "saved" ? "Capture again" : "Retry"}
            </button>
          )}
        </section>,
        document.body,
      )}
    </>
  );
}
