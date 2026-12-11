import { useState } from "react";
import type { AgentInfo, Workspace } from "../domain/client";
import { useServerClient } from "../state/serverContext";
import { formatTokens } from "../ui/format";
import { DialogFrame } from "../workspace/DialogFrame";
import { agentNameColor, isAgentActive } from "../workspace/agents";
import { AgentAvatar } from "../workspace/avatar";
import { shortModel } from "../workspace/models";

export function AsidePromoteDialog({
  aside,
  advisor,
  parentWorkspace,
  onClose,
  onPromoted,
}: {
  aside: Workspace;
  advisor: AgentInfo;
  parentWorkspace: Workspace;
  onClose: () => void;
  onPromoted: () => void;
}) {
  const client = useServerClient();
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const turnCount = aside.aside?.turnCount ?? aside.messages.length;
  const ctx = advisor.context;
  const pct =
    ctx && ctx.window > 0 ? Math.min(100, Math.round((ctx.tokens / ctx.window) * 100)) : null;
  const effort = advisor.effort ?? advisor.effectiveEffort;
  const busyAgents = parentWorkspace.agents.filter((a) => isAgentActive(a) || a.busy);
  const busyNames = busyAgents.map((a) => a.name).join(", ");

  const handleConfirm = async () => {
    if (submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      const res = await client.promoteAsideAdvisor(aside.id, advisor.id);
      if (!res.ok) {
        setError(res.error ?? "Hand-off failed. Please try again.");
        return;
      }
      onPromoted();
      onClose();
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <DialogFrame
      title={`Hand off to ${advisor.name}`}
      className="dialog-confirm aside-promote-dialog"
      onClose={submitting ? () => {} : onClose}
      closeOnOverlay={!submitting}
    >
      <div className="ap-agent aside-promote-agent">
        <AgentAvatar agent={advisor} size={32} />
        <div className="ap-agent-main">
          <div className="ap-agent-top">
            <span className="clip ap-agent-name" style={{ color: agentNameColor(advisor.color) }}>
              {advisor.name}
            </span>
            <span className="ap-meta">
              <span className="clip ap-meta-model">{shortModel(advisor.model)}</span>
              {effort && <span className="ap-meta-effort">· {effort}</span>}
            </span>
          </div>
          {ctx && pct !== null && (
            <div
              className="ap-context"
              title={`${ctx.estimated ? "Estimate: " : ""}${ctx.tokens.toLocaleString()} of ${ctx.window.toLocaleString()} tokens`}
            >
              <span className="ap-context-bar">
                <span style={{ width: `${pct}%` }} className={pct >= 80 ? "high" : ""} />
              </span>
              {formatTokens(ctx.tokens)} / {formatTokens(ctx.window)}
            </div>
          )}
        </div>
      </div>

      <p className="aside-promote-cost">
        Joins {parentWorkspace.name} with write access in the same worktree, carrying this aside's{" "}
        {turnCount} {turnCount === 1 ? "turn" : "turns"}. The aside stays read-only.
      </p>

      {busyAgents.length > 0 && (
        <p className="aside-promote-warning" role="status">
          {busyNames} {busyAgents.length === 1 ? "is" : "are"} editing — this adds a second writer.
        </p>
      )}

      {error && (
        <p className="aside-promote-error" role="alert">
          {error}
        </p>
      )}

      <div className="dialog-actions">
        <button type="button" className="btn-secondary" disabled={submitting} onClick={onClose}>
          Cancel
        </button>
        <button
          data-dialog-focus=""
          type="button"
          className="btn-primary"
          disabled={submitting}
          aria-busy={submitting || undefined}
          onClick={() => void handleConfirm()}
        >
          {submitting ? "Handing off…" : "Hand off"}
        </button>
      </div>
    </DialogFrame>
  );
}
