import { useConnectionStatus, useServerSelector, shallowEqual } from "../state/serverContext";
import { Icon } from "../ui/Icon";
import { describeAttention, summarizeAttention } from "./attention";

export function MobileMenuButton({
  activeWsId,
  expanded,
  compact,
  onClick,
}: {
  activeWsId: string | null;
  expanded: boolean;
  compact: boolean;
  onClick: () => void;
}) {
  const { connected } = useConnectionStatus();
  const attention = useServerSelector(
    (s) => summarizeAttention(s.workspaces, activeWsId, s.projects),
    shallowEqual,
  );
  return (
    <button
      type="button"
      className={`mobile-menu-btn${compact ? " compact" : ""}`}
      aria-controls="workspace-sidebar"
      aria-expanded={expanded}
      aria-label={`${expanded ? "Close" : "Open"} workspace menu: ${describeAttention(attention, "background session")}`}
      onClick={onClick}
    >
      <Icon name="sidebar" />
      {(!compact || !connected) && (
        <span className="sidebar-title">{connected ? "Workspaces" : "offline"}</span>
      )}
      {!expanded && attention.count > 0 && (
        <span
          className={`attention-badge${attention.failed || attention.missed ? " attention-badge-failed" : attention.yourTurn > 0 ? " attention-badge-your-turn" : ""}`}
          aria-hidden="true"
        >
          {attention.count}
        </span>
      )}
    </button>
  );
}
