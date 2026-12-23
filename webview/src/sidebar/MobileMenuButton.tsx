import { useConnectionStatus, useServerSelector, shallowEqual } from "../state/serverContext";
import { Icon } from "../ui/Icon";
import { useWorkspaceT } from "../ui/i18n/workspace";
import { describeAttention, summarizeAttention, type AttentionSummary } from "./attention";

function MobileMenuButtonView({
  connected,
  attention,
  expanded,
  compact,
  onClick,
}: {
  connected: boolean;
  attention: AttentionSummary;
  expanded: boolean;
  compact: boolean;
  onClick: () => void;
}) {
  const tr = useWorkspaceT();
  const attentionText = describeAttention(attention, "background session");
  const label = tr(expanded ? "closeWorkspaceMenu" : "openWorkspaceMenu", {
    attention: attentionText,
  });
  return (
    <button
      type="button"
      className={`mobile-menu-btn${compact ? " compact" : ""}`}
      aria-controls="workspace-sidebar"
      aria-expanded={expanded}
      aria-label={label}
      title={label}
      onClick={onClick}
    >
      <Icon name="sidebar" />
      {(!compact || !connected) && (
        <span className="sidebar-title">{connected ? tr("workspaces") : tr("offline")}</span>
      )}
      {!expanded && attention.count > 0 && (
        <span
          className={`attention-badge${attention.failed || attention.missed ? " attention-badge-failed" : attention.yourTurn > 0 ? " attention-badge-your-turn" : ""}`}
          aria-hidden="true"
        >
          {attention.count > 99 ? "99+" : attention.count}
        </span>
      )}
    </button>
  );
}

function ConnectedMobileMenuButton({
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
    <MobileMenuButtonView
      connected={connected}
      attention={attention}
      expanded={expanded}
      compact={compact}
      onClick={onClick}
    />
  );
}

export function MobileMenuButton({
  activeWsId = null,
  expanded = false,
  compact = false,
  attention,
  connected = true,
  onClick,
}: {
  activeWsId?: string | null;
  expanded?: boolean;
  compact?: boolean;
  attention?: AttentionSummary;
  connected?: boolean;
  onClick: () => void;
}) {
  if (attention !== undefined) {
    return (
      <MobileMenuButtonView
        connected={connected}
        attention={attention}
        expanded={expanded}
        compact={compact}
        onClick={onClick}
      />
    );
  }
  return (
    <ConnectedMobileMenuButton
      activeWsId={activeWsId}
      expanded={expanded}
      compact={compact}
      onClick={onClick}
    />
  );
}
