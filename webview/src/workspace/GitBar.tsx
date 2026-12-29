import { useWorkspaceT } from "../ui/i18n/workspace";
import type { GitInfo, PrInfo } from "../domain/client";
import { Icon } from "../ui/Icon";

// Reusable PR/check summary badge for the workspace header and worker cards.
// Unknown checks (pr.checks === null) must stay neutral and never render green.
export function PrBadge({ pr, compact = false }: { pr: PrInfo; compact?: boolean }) {
  const tr = useWorkspaceT();
  const prState =
    pr.state === "merged"
      ? "merged"
      : pr.state === "closed"
        ? "closed"
        : pr.draft
          ? "draft"
          : "open";
  const prLabel =
    prState === "merged"
      ? tr("prMerged")
      : prState === "closed"
        ? tr("prClosed")
        : prState === "draft"
          ? tr("prDraft")
          : tr("prOpen");
  const checksValue =
    pr.checks === "success"
      ? tr("prCheckSuccess")
      : pr.checks === "failure"
        ? tr("prCheckFailure")
        : pr.checks === "pending"
          ? tr("prCheckPending")
          : null;
  const checksTitle = checksValue
    ? tr("prChecksLabel", { checks: checksValue })
    : tr("prChecksUnavailable");
  return (
    <a
      className={`pr-card pr-${prState}${compact ? " pr-card-compact" : ""}`}
      href={pr.url}
      target="_blank"
      rel="noreferrer"
      title={tr("prBadgeTooltip", { title: pr.title, state: prLabel, checks: checksTitle })}
      onClick={(event) => event.stopPropagation()}
    >
      <span className="pr-number">#{pr.number}</span>
      {!compact && pr.title && <span className="pr-title">{pr.title}</span>}
      <span className="pr-state">{prLabel}</span>
      {pr.checks ? (
        <span
          className={`pr-checks pr-checks-${pr.checks}`}
          role="img"
          aria-label={checksTitle}
          title={checksTitle}
        />
      ) : (
        <span
          className="pr-checks-unknown"
          title={tr("prChecksUnavailable")}
          aria-label={tr("prNoChecks")}
        >
          {tr("prNoChecks")}
        </span>
      )}
    </a>
  );
}

// Branch, working-tree and PR summary for the workspace header.
export function GitBar({ git, pr }: { git: GitInfo | null; pr: PrInfo | null }) {
  const tr = useWorkspaceT();
  if (!git?.branch && !pr) return null;
  const dirtyTitle = git
    ? [
        git.dirty
          ? tr(git.dirty === 1 ? "gitDirtyFile" : "gitDirtyFiles", { count: git.dirty })
          : tr("gitClean"),
        git.ahead ? tr("gitAheadUpstream", { count: git.ahead }) : "",
        git.behind ? tr("gitBehindUpstream", { count: git.behind }) : "",
      ]
        .filter(Boolean)
        .join(tr("gitListSep"))
    : "";
  return (
    <>
      {git?.branch && (
        <span className="ws-info-item ws-info-branch" title={dirtyTitle}>
          <Icon name="branch" />
          <span className="ws-branch-name">{git.branch}</span>
          {git.dirty > 0 && <span className="git-badge git-dirty">{git.dirty}</span>}
          {git.ahead > 0 && <span className="git-badge git-ahead">↑{git.ahead}</span>}
          {git.behind > 0 && <span className="git-badge git-behind">↓{git.behind}</span>}
        </span>
      )}
      {pr && <PrBadge pr={pr} />}
    </>
  );
}
