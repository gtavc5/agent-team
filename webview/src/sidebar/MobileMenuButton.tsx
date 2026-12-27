import { useConnectionStatus } from "../state/serverContext";
import { Icon } from "../ui/Icon";
import type { Attention } from "../workspace/attention";
import { useWorkspaceT } from "../ui/i18n/workspace";

export function MobileMenuButton({
  attention: { items, unread },
  expanded,
  compact,
  search,
  onClick,
}: {
  attention: Attention;
  expanded: boolean;
  compact: boolean;
  search: boolean;
  onClick: () => void;
}) {
  const { connected } = useConnectionStatus();
  const tr = useWorkspaceT();
  const count = items.length;
  const missed = items.filter((item) => item.reasons.includes("Missed")).length;
  const summary = [
    count === 1 ? "1 session needs attention" : `${count || "no"} sessions need attention`,
    missed && `${missed} with missed schedules`,
    unread && `${unread} unread`,
  ]
    .filter(Boolean)
    .join(", ");
  const label = search
    ? `Search and switch: ${summary}`
    : `${expanded ? "Close" : "Open"} workspace menu: ${summary}`;
  const badge = count || unread;
  return (
    <button
      type="button"
      className={`mobile-menu-btn${compact ? " compact" : ""}`}
      aria-controls={search ? undefined : "workspace-sidebar"}
      aria-haspopup={search ? "dialog" : undefined}
      aria-expanded={expanded}
      aria-label={label}
      title={label}
      onClick={onClick}
    >
      <Icon name={search ? "search" : "sidebar"} />
      {(!compact || !connected) && (
        <span className="sidebar-title">{connected ? tr("workspaces") : tr("offline")}</span>
      )}
      {!expanded && badge > 0 && (
        <span
          className={`attention-badge${count ? " attention-badge-needs" : ""}`}
          aria-hidden="true"
        >
          {badge > 99 ? "99+" : badge}
        </span>
      )}
    </button>
  );
}
