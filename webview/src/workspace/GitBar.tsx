import type { GitInfo, PrInfo } from "../domain/client";
import { Icon } from "../ui/Icon";

// Reusable PR/check summary badge for the workspace header and worker cards.
// Unknown checks (pr.checks === null) must stay neutral and never render green.
export function PrBadge({ pr, compact = false }: { pr: PrInfo; compact?: boolean }) {
  const prLabel =
    pr.state === "merged"
      ? "merged"
      : pr.state === "closed"
        ? "closed"
        : pr.draft
          ? "draft"
          : "open";
  const checksTitle = pr.checks ? `checks ${pr.checks}` : "Checks unavailable";
  return (
    <a
      className={`pr-card pr-${prLabel}${compact ? " pr-card-compact" : ""}`}
      href={pr.url}
      target="_blank"
      rel="noreferrer"
      title={`${pr.title} (${prLabel}, ${checksTitle})`}
      onClick={(event) => event.stopPropagation()}
    >
      <span className="pr-number">#{pr.number}</span>
      {!compact && pr.title && <span className="pr-title">{pr.title}</span>}
      <span className="pr-state">{prLabel}</span>
      {pr.checks ? (
        <span
          className={`pr-checks pr-checks-${pr.checks}`}
          role="img"
          aria-label={`checks ${pr.checks}`}
          title={`checks ${pr.checks}`}
        />
      ) : (
        <span className="pr-checks-unknown" title="Checks unavailable" aria-label="no checks">
          no checks
        </span>
      )}
    </a>
  );
}

// Branch, working-tree and PR summary for the workspace header.
export function GitBar({ git, pr }: { git: GitInfo | null; pr: PrInfo | null }) {
  if (!git?.branch && !pr) return null;
  const dirtyTitle = git
    ? [
        git.dirty ? `${git.dirty} changed file${git.dirty === 1 ? "" : "s"}` : "clean",
        git.ahead ? `${git.ahead} ahead of upstream` : "",
        git.behind ? `${git.behind} behind upstream` : "",
      ]
        .filter(Boolean)
        .join(", ")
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
