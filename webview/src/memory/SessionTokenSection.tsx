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
    missing: "No ledger entries recorded for this session yet.",
    pending: "Waiting for usage ledger sync…",
    ambiguous: "Session maps to multiple workspaces — attribution paused to avoid miscounting.",
    unavailable: "Usage ledger is temporarily unavailable.",
  };

  const cacheHitText =
    conv && conv.cacheHitRate !== null ? `${(conv.cacheHitRate * 100).toFixed(1)}%` : "Unavailable";

  const outputShare = conv && formatPercentage(conv.output, conv.total);
  const meterSegments = conv
    ? [
        { value: conv.input, color: "var(--usage-input)", label: "Uncached input" },
        { value: conv.cacheRead, color: "var(--usage-cacheRead)", label: "Cache read" },
        { value: conv.cacheWrite, color: "var(--usage-cacheWrite)", label: "Cache write" },
        { value: conv.output, color: "var(--usage-output)", label: "Output" },
      ]
    : [];

  return (
    <section className="mem-section mem-sec-tokens" aria-label="Session tokens">
      <button
        type="button"
        className="mem-token-summary tnum"
        aria-expanded={expanded}
        title={expanded ? "Collapse session tokens" : "Expand session tokens"}
        onClick={() => setExpanded((v) => !v)}
      >
        <span className="mem-window">
          {liveCtx && pct !== null ? (
            <>
              <ContextRing percent={pct} />
              {liveCtx.estimated && <span title="Estimated">≈</span>}
              <strong>
                {formatTokenCount(liveCtx.tokens)} / {formatTokenCount(liveCtx.window)} ({pct}%)
              </strong>
            </>
          ) : (
            <>
              <Icon name="stats" />
              {liveCtx === null ? "Window unknown" : "No context yet"}
            </>
          )}
        </span>
        {conv ? (
          <>
            <span>
              <Icon name="usage" />
              {formatTokenCount(conv.total)} total
            </span>
            {conv.cacheHitRate !== null && (
              <span className="mem-cache-summary">{cacheHitText.replace(".0%", "%")} cache</span>
            )}
          </>
        ) : (
          <span>{status === "pending" ? "Syncing usage…" : "Usage unavailable"}</span>
        )}
        {agents.length > 1 && <span className="clip">{selectedAgentInfo?.name}</span>}
        <Icon name="chevronDown" />
      </button>
      {error && <ErrorBanner message={error} actionLabel="Retry" onAction={onRetry} />}
      <div className="mem-fold-body" inert={!expanded} aria-hidden={!expanded}>
        <div className="mem-tokens-body">
          {agentOptions.length > 1 && (
            <SegmentedControl
              label="Workspace agent"
              value={selectedAgentInfo?.id ?? selectedAgentId}
              className="mem-agents-switch"
              options={agentOptions}
              onChange={onSelectAgent}
            />
          )}

          <div className="mem-window-row">
            {liveCtx && pct !== null ? (
              liveCtx.estimated && <span className="mem-muted">Estimated</span>
            ) : (
              <span className="mem-muted">
                {liveCtx === null
                  ? "Context window occupancy is unknown for this turn."
                  : "No active context window reading yet."}
              </span>
            )}
            {serverAgent && serverAgent.clearCount > 0 && (
              <span
                className="mem-pill"
                title={`${serverAgent.retiredCount} retired sessions retained`}
              >
                Cleared {serverAgent.clearCount}×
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
                  label="Total"
                  value={formatTokenCount(conv.total)}
                  sub={`${conv.calls} ${conv.calls === 1 ? "call" : "calls"}`}
                />
                <Metric
                  label="Prompt"
                  value={formatTokenCount(conv.prompt)}
                  sub={`${formatTokenCount(conv.input)} uncached`}
                />
                <Metric
                  label="Cache Hit"
                  value={cacheHitText}
                  sub={`${formatTokenCount(conv.cacheRead)} read, ${formatTokenCount(conv.cacheWrite)} written`}
                />
                <Metric
                  label="Output"
                  value={formatTokenCount(conv.output)}
                  sub={outputShare && `${outputShare} of total`}
                />
              </div>
            </>
          ) : (
            <div className="mem-status-note" role="status">
              {statusCopy[status] ?? "Session usage summary unavailable."}
            </div>
          )}

          {monitor && monitor.calls > 0 && (
            <div className="mem-footnote tnum">
              Safety monitor tracked separately: {monitor.calls}{" "}
              {monitor.calls === 1 ? "call" : "calls"} ({formatTokenCount(monitor.total)} tokens)
            </div>
          )}
          {serverAgent && serverAgent.ambiguousRows > 0 && conv && (
            <div className="mem-footnote">
              {serverAgent.ambiguousRows} shared-session observation(s) with ambiguous workspace
              ownership were excluded.
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
