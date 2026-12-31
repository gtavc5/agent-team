import { useT } from "../ui/i18n/chat";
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
  const tr = useT();
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const missedCount = schedules.filter((schedule) => schedule.status === "missed").length;
  const nextRunAt = schedules.reduce(
    (earliest, schedule) => Math.min(earliest, schedule.trigger.runAt),
    Infinity,
  );
  const hasNext = Number.isFinite(nextRunAt);
  const triggerTitle = missedCount
    ? tr("scheduleMissed")
    : hasNext
      ? schedules.length === 1
        ? tr("scheduleAt", { time: formatScheduleTime(nextRunAt) })
        : tr("scheduleListNext", { count: schedules.length, time: formatScheduleTime(nextRunAt) })
      : tr("scheduleList");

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
        className={`composer-schedule-trigger${missedCount ? " has-missed" : ""}`}
        title={triggerTitle}
        aria-label={triggerTitle}
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => setOpen(!open)}
      >
        {missedCount ? (
          <span className="clip">
            {missedCount}
            <span className="composer-schedule-suffix">
              {tr("scheduleUnsent", { count: missedCount }).replace(String(missedCount), "")}
            </span>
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
          aria-label={tr("scheduleList")}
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
                    {status === "scheduled" && <span>{tr("scheduled")}</span>}
                    {status === "due_waiting" && <span>{tr("scheduleWaiting")}</span>}
                    {status === "missed" && (
                      <span className="attention-missed">{tr("scheduleNotSent")}</span>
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
                          {tr("sendNow")}
                        </button>
                        <button
                          type="button"
                          className="btn-inline"
                          disabled={disabled}
                          onClick={() => act("schedule_dismiss", id)}
                        >
                          {tr("dismiss")}
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        className="btn-inline"
                        disabled={disabled}
                        onClick={() => act("schedule_cancel", id)}
                      >
                        {tr("cancel")}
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
