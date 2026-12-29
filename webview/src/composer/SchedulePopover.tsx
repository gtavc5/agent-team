import { useEffect, useId, useRef, useState } from "react";
import { exitPopup } from "../ui/useExitMotion";
import { Icon } from "../ui/Icon";
import { isSelectionOverlayActive, isSelectionOverlayTarget } from "../ui/selectionOverlay";
import type { ScheduledMessage } from "../../../shared/schedule";
import { formatNextScheduleTime, formatScheduleTime } from "./scheduleTime";
import type { AgentInfo, ScheduleAction } from "../domain/client";

export function SchedulePopover({
  schedules,
  agents,
  disabled,
  onAction,
}: {
  schedules: ScheduledMessage[];
  agents: AgentInfo[];
  disabled: boolean;
  onAction: (type: ScheduleAction, id: string) => void;
}) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const missed = schedules.some((schedule) => schedule.status === "missed");
  const nextRunAt = schedules.reduce(
    (earliest, schedule) => Math.min(earliest, schedule.trigger.runAt),
    Infinity,
  );
  const hasNext = Number.isFinite(nextRunAt);
  const triggerTitle = missed
    ? "Missed scheduled messages"
    : hasNext
      ? schedules.length === 1
        ? `Scheduled for ${formatScheduleTime(nextRunAt)}`
        : `${schedules.length} scheduled messages, next at ${formatScheduleTime(nextRunAt)}`
      : "Scheduled messages";

  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      if (root.current?.contains(event.target as Node) || isSelectionOverlayTarget(event.target))
        return;
      setOpen(false);
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [open]);

  const act = (type: ScheduleAction, scheduleId: string) => {
    trigger.current?.focus();
    onAction(type, scheduleId);
  };

  return (
    <div
      ref={root}
      className="composer-schedule"
      onBlur={(event) => {
        if (
          event.relatedTarget &&
          !event.currentTarget.contains(event.relatedTarget) &&
          !isSelectionOverlayTarget(event.relatedTarget)
        )
          setOpen(false);
      }}
      onKeyDown={(event) => {
        if (!open || event.key !== "Escape" || event.defaultPrevented || isSelectionOverlayActive())
          return;
        event.preventDefault();
        trigger.current?.focus();
        setOpen(false);
      }}
    >
      <button
        ref={trigger}
        type="button"
        className={`composer-schedule-trigger${missed ? " has-missed" : ""}`}
        title={triggerTitle}
        aria-label={missed ? `${schedules.length} unsent` : triggerTitle}
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => setOpen(!open)}
      >
        {missed ? (
          <span className="clip">
            {schedules.length}
            <span className="composer-schedule-suffix"> unsent</span>
          </span>
        ) : (
          <>
            <Icon name="clock" />
            <span className="composer-schedule-time">
              {hasNext ? formatNextScheduleTime(nextRunAt) : schedules.length}
            </span>
            {hasNext && schedules.length > 1 && (
              <span className="composer-schedule-count">· {schedules.length}</span>
            )}
          </>
        )}
      </button>
      {open && (
        <div
          ref={exitPopup}
          id={id}
          data-ui-busy="overlay"
          className="schedule-popover"
          role="group"
          aria-label="Scheduled messages"
        >
          <ul className="schedule-list">
            {schedules.map((schedule) => {
              const { id, status, trigger, text, agentId } = schedule;
              const date = new Date(trigger.runAt);
              const agent = agents.find((agent) => agent.id === agentId);
              return (
                <li key={id}>
                  <div className="schedule-text">{text}</div>
                  <div className="schedule-meta">
                    <time dateTime={date.toISOString()}>{formatScheduleTime(trigger.runAt)}</time>
                    {agent && <span>{agent.name}</span>}
                    {status === "scheduled" && <span>Scheduled</span>}
                    {status === "due_waiting" && <span>Waiting to send</span>}
                    {status === "missed" && (
                      <span className="attention-missed">Missed, not sent</span>
                    )}
                  </div>
                  <div className="schedule-actions">
                    {status === "missed" ? (
                      <>
                        <button
                          type="button"
                          className="btn-inline"
                          disabled={disabled}
                          onClick={() => act("schedule_send_now", id)}
                        >
                          Send now
                        </button>
                        <button
                          type="button"
                          className="btn-inline"
                          disabled={disabled}
                          onClick={() => act("schedule_dismiss", id)}
                        >
                          Dismiss
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        className="btn-inline"
                        disabled={disabled}
                        onClick={() => act("schedule_cancel", id)}
                      >
                        Cancel
                      </button>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </div>
  );
}
