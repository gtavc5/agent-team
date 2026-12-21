import { useEffect, useId, useState } from "react";
import type { QuotaState } from "../../../shared/quota";
import { formatRelative } from "../ui/format";
import { Icon } from "../ui/Icon";
import { useWorkspaceT } from "../ui/i18n/workspace";
import { SidebarDisclosure } from "./SidebarDisclosure";
import {
  detailWindowLabel,
  formatShortDateTime,
  GOOGLE_AI_ULTRA,
  isQuotaStale,
  quotaAvailabilityLabel,
  quotaReasonLabel,
  quotaRowLabels,
  quotaConstraintTone,
  quotaWaitingHint,
  selectSummaryWindows,
  shortWindowLabel,
} from "./quota";

export function QuotaPanel({
  quota,
  now,
  refresh,
  connected,
}: {
  quota: QuotaState;
  now: number;
  refresh?: (force?: boolean, providers?: readonly string[]) => void;
  connected: boolean;
}) {
  const tr = useWorkspaceT();
  const panelId = useId();
  const [clock, setClock] = useState(now);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());

  useEffect(() => {
    if (expanded.size === 0) return;
    const timer = setInterval(() => setClock(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, [expanded.size]);

  // Clamp against `now` so a fresh prop snapshot never appears older than a lagging local tick.
  const displayTime = Math.max(now, clock);
  const labels = quotaRowLabels(quota.rows);

  const toggleRow = (key: string, provider: string) => {
    const opening = !expanded.has(key);
    setExpanded((prev) => {
      const next = new Set(prev);
      if (!next.delete(key)) next.add(key);
      return next;
    });
    if (opening) setClock(Date.now());
    if (opening && connected) refresh?.(false, [provider]);
  };

  return (
    <section className="quota-panel system-status-panel tnum" aria-label={tr("quotaUsed")}>
      <header className="quota-header">
        <span className="quota-heading">{tr("quotaUsed")}</span>
        {quota.rows.length === 0 && <span className="quota-detail-meta">{tr("noQuotaData")}</span>}
        {refresh && (expanded.size > 0 || quota.rows.length === 0) && (
          <button
            type="button"
            className="quota-refresh"
            disabled={!connected || quota.refreshing}
            onClick={() => refresh(true)}
            aria-label={quota.refreshing ? tr("refreshing") : tr("refresh")}
            title={quota.refreshing ? tr("refreshing") : tr("refreshQuota")}
          >
            <Icon name="refresh" />
          </button>
        )}
      </header>
      {quota.rows.length > 0 && (
        <div className="quota-list">
          {quota.rows.map((row, index) => {
            const key = `${row.provider}/${row.name}`;
            const open = expanded.has(key);
            const detailsId = `${panelId}-row-${index}`;
            const isUnavailable = row.availability !== "available";
            const statusOnly = row.provider === GOOGLE_AI_ULTRA && row.windows.length === 0;
            const waitingHint = isUnavailable && !statusOnly ? quotaWaitingHint(row) : undefined;
            const isError = isUnavailable && !statusOnly && !waitingHint;
            const needsSetup = row.reason === "waiting for provider setup";
            const isStale = isQuotaStale(row, displayTime);
            const summaryWindows = selectSummaryWindows(row.windows);
            const localizedReason = row.reason ? quotaReasonLabel(row.reason) : undefined;
            const [first, second] = summaryWindows;
            const highest = second && second.usedPct > first.usedPct ? second : first;
            const statusText = statusOnly
              ? isUnavailable
                ? tr("quotaNotAvailable")
                : tr("quotaReady")
              : needsSetup
                ? tr("quotaWaitingExplicitAcpSetup")
                : waitingHint
                  ? (localizedReason ?? waitingHint)
                  : [quotaAvailabilityLabel(row.availability), localizedReason]
                      .filter(Boolean)
                      .join(": ");
            const rowLabel = labels[index];

            return (
              <div
                className={`quota-group${open ? " open" : ""}${isError ? " quota-group-error" : ""}`}
                key={key}
              >
                <button
                  type="button"
                  className="quota-row-toggle"
                  aria-current={row.active || undefined}
                  aria-expanded={open}
                  aria-controls={detailsId}
                  onClick={() => toggleRow(key, row.provider)}
                  title={statusOnly || isUnavailable ? `${rowLabel} — ${statusText}` : rowLabel}
                >
                  <span className="quota-caret" aria-hidden="true">
                    <Icon name="chevron" />
                  </span>{" "}
                  <span className="clip quota-name">{rowLabel}</span>{" "}
                  <span className="quota-summary">
                    {statusOnly && <span className="quota-detail-meta">{statusText}</span>}
                    {waitingHint && <span className="quota-detail-meta">{waitingHint}</span>}
                    {isError && (
                      <span className="quota-status-error" title={statusText}>
                        <span
                          role="img"
                          className="quota-badge quota-badge-error"
                          aria-label={statusText}
                        >
                          !
                        </span>
                        {!row.windows.length &&
                          (localizedReason ?? quotaAvailabilityLabel(row.availability))}
                      </span>
                    )}
                    {summaryWindows.map((w) => {
                      const pct = Math.round(w.usedPct);
                      return (
                        <span
                          className={w === highest ? "quota-metric quota-highest" : "quota-metric"}
                          key={w.label}
                        >
                          <span className="quota-win-label">{shortWindowLabel(w.label)}</span>{" "}
                          <span
                            className={`quota-pct quota-pct-${quotaConstraintTone(w.usedPct, !isUnavailable)}`}
                          >
                            {pct}%
                          </span>
                        </span>
                      );
                    })}
                  </span>
                </button>
                <SidebarDisclosure id={detailsId} className="quota-details" open={open}>
                  <div className="quota-details-content">
                    {isUnavailable && !statusOnly && (
                      <div className={isError ? "quota-detail-status" : "quota-detail-meta"}>
                        {statusText}
                        {needsSetup && quota.setupCommand && (
                          <>
                            {": "}
                            <code>{quota.setupCommand}</code>
                          </>
                        )}
                      </div>
                    )}
                    {row.windows.map((w) => {
                      const pct = Math.round(w.usedPct);
                      return (
                        <div className="quota-detail-window" key={w.label}>
                          <span className="quota-detail-main">
                            <span className="quota-detail-label">
                              {detailWindowLabel(w.label)}:
                            </span>{" "}
                            <span
                              className={`quota-pct quota-pct-${quotaConstraintTone(w.usedPct, !isUnavailable)}`}
                            >
                              {tr("quotaPctUsed", { pct })}
                            </span>
                          </span>
                          {w.resetsAt && (
                            <>
                              {" "}
                              <span className="quota-detail-reset">
                                {tr("quotaResetsAt", { time: formatShortDateTime(w.resetsAt) })}
                              </span>
                            </>
                          )}
                        </div>
                      );
                    })}
                    <div className="quota-detail-meta">
                      {statusOnly
                        ? tr("quotaNoUsagePct")
                        : row.windows.length > 0 && row.observedAt > 0
                          ? tr(isStale ? "quotaStaleUpdatedAt" : "quotaUpdatedAt", {
                              time: formatRelative(row.observedAt, displayTime),
                            })
                          : tr("quotaNotYetObserved")}
                    </div>
                  </div>
                </SidebarDisclosure>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
