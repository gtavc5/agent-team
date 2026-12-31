import { useMemoryT } from "../ui/i18n/memory";
import { useState } from "react";
import type { SessionTokenSummaryResponse } from "../../../shared/memory";
import type { AgentInfo } from "../domain/client";
import { ContextRing, contextPercent } from "../ui/ContextRing";
import { Icon } from "../ui/Icon";
import { SegmentedControl } from "../ui/SegmentedControl";
import { AgentAvatar } from "../workspace/avatar";
import {
  ErrorBanner,
  Metric,
  TokenMeterBar,
  formatPercentage,
  formatTokenCount,
} from "./primitives";

export interface SessionTokenSectionProps {
  agents: readonly AgentInfo[];
  summary: SessionTokenSummaryResponse | null;
  selectedAgentId: string;
  onSelectAgent: (agentId: string) => void;
  loading: boolean;
  error: string | null;
  onRetry: () => void;
}

export function SessionTokenSection({
  agents,
  summary,
  selectedAgentId,
  onSelectAgent,
  loading,
  error,
  onRetry,
}: SessionTokenSectionProps) {
  const t = useMemoryT();
  const calls = (count: number) => t(count === 1 ? "call" : "calls", { count });
  const [expanded, setExpanded] = useState(false);

  const selectedAgentInfo = agents.find((a) => a.id === selectedAgentId) ?? agents[0] ?? null;
  const serverAgent =
    summary?.agents.find((a) => a.agentId === (selectedAgentInfo?.id ?? selectedAgentId)) ??
    summary?.agents[0] ??
    null;

  // An absent context on a live agent is authoritative after Clear.
  const liveCtx = selectedAgentInfo ? selectedAgentInfo.context : serverAgent?.liveContext;
  const pct = contextPercent(liveCtx);

  const agentOptions = agents.map((agent) => ({
    value: agent.id,
    label: (
      <>
        <span aria-hidden="true">
          <AgentAvatar agent={agent} size={16} inline />
        </span>
        <span className="mem-agent-name">{agent.name}</span>
      </>
    ),
    title: agent.model || agent.name,
  }));

  const conv = serverAgent?.conversation ?? null;
  const monitor = serverAgent?.monitor ?? null;
  const status = serverAgent?.accountingStatus ?? (loading ? "pending" : "missing");

  const statusCopy: Record<string, string> = {
    missing: t("ledgerMissing"),
    pending: t("ledgerPending"),
    ambiguous: t("ledgerAmbiguous"),
    unavailable: t("ledgerUnavailable"),
  };

  const cacheHitText =
    conv && conv.cacheHitRate !== null ? `${(conv.cacheHitRate * 100).toFixed(1)}%` : t("noData");

  const outputShare = conv && formatPercentage(conv.output, conv.total);
  const meterSegments = conv
    ? [
        { value: conv.input, color: "var(--usage-input)", label: t("input") },
        { value: conv.cacheRead, color: "var(--usage-cacheRead)", label: t("read") },
        { value: conv.cacheWrite, color: "var(--usage-cacheWrite)", label: t("write") },
        { value: conv.output, color: "var(--usage-output)", label: t("output") },
      ]
    : [];

  return (
    <section className="mem-section mem-sec-tokens" aria-label={t("tokens")}>
      <button
        type="button"
        className="mem-token-summary tnum"
        aria-expanded={expanded}
        title={expanded ? t("collapse") : t("expand")}
        onClick={() => setExpanded((v) => !v)}
      >
        <span className="mem-window">
          {liveCtx && pct !== null ? (
            <>
              <ContextRing percent={pct} />
              {liveCtx.estimated && <span title={t("estimated")}>≈</span>}
              <strong>
                {formatTokenCount(liveCtx.tokens)} / {formatTokenCount(liveCtx.window)} ({pct}%)
              </strong>
            </>
          ) : (
            <>
              <Icon name="stats" />
              {liveCtx === null ? t("windowUnknown") : t("noContext")}
            </>
          )}
        </span>
        {conv ? (
          <>
            <span>
              <Icon name="usage" />
              {t("totalCount", { count: formatTokenCount(conv.total) })}
            </span>
            {conv.cacheHitRate !== null && (
              <span className="mem-cache-summary">
                {t("cache", { rate: cacheHitText.replace(".0%", "%") })}
              </span>
            )}
          </>
        ) : (
          <span>{status === "pending" ? t("syncing") : t("usageUnavailable")}</span>
        )}
        {agents.length > 1 && <span className="clip">{selectedAgentInfo?.name}</span>}
        <Icon name="chevronDown" />
      </button>
      {error && <ErrorBanner message={error} actionLabel={t("retry")} onAction={onRetry} />}
      <div className="mem-fold-body" inert={!expanded} aria-hidden={!expanded}>
        <div className="mem-tokens-body">
          {agentOptions.length > 1 && (
            <SegmentedControl
              label={t("agent")}
              value={selectedAgentInfo?.id ?? selectedAgentId}
              className="mem-agents-switch"
              options={agentOptions}
              onChange={onSelectAgent}
            />
          )}

          <div className="mem-window-row">
            {liveCtx && pct !== null ? (
              liveCtx.estimated && <span className="mem-muted">{t("estimated")}</span>
            ) : (
              <span className="mem-muted">
                {liveCtx === null ? t("occupancyUnknown") : t("noReading")}
              </span>
            )}
            {serverAgent && serverAgent.clearCount > 0 && (
              <span className="mem-pill" title={t("retired", { count: serverAgent.retiredCount })}>
                {t("cleared", { count: serverAgent.clearCount })}
              </span>
            )}
            {serverAgent?.model && (
              <span className="mem-model-label">
                <Icon name="bolt" />
                {serverAgent.model}
              </span>
            )}
          </div>

          {conv ? (
            <>
              <TokenMeterBar segments={meterSegments} />
              <div className="mem-metrics">
                <Metric
                  label={t("total")}
                  value={formatTokenCount(conv.total)}
                  sub={calls(conv.calls)}
                />
                <Metric
                  label={t("prompt")}
                  value={formatTokenCount(conv.prompt)}
                  sub={t("uncached", { count: formatTokenCount(conv.input) })}
                />
                <Metric
                  label={t("hit")}
                  value={cacheHitText}
                  sub={t("cacheCounts", {
                    read: formatTokenCount(conv.cacheRead),
                    write: formatTokenCount(conv.cacheWrite),
                  })}
                />
                <Metric
                  label={t("output")}
                  value={formatTokenCount(conv.output)}
                  sub={outputShare && t("share", { percent: outputShare })}
                />
              </div>
            </>
          ) : (
            <div className="mem-status-note" role="status">
              {statusCopy[status] ?? t("summaryUnavailable")}
            </div>
          )}

          {monitor && monitor.calls > 0 && (
            <div className="mem-footnote tnum">
              {t("monitor", {
                calls: calls(monitor.calls),
                total: formatTokenCount(monitor.total),
              })}
            </div>
          )}
          {serverAgent && serverAgent.ambiguousRows > 0 && conv && (
            <div className="mem-footnote">
              {t("excluded", { count: serverAgent.ambiguousRows })}
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
