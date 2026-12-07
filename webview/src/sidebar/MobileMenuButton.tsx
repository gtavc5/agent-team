import { Icon } from "../ui/Icon";
import { useWorkspaceT } from "../ui/i18n/workspace";
import { describeAttention, type AttentionSummary } from "./attention";

export function MobileMenuButton({
  attention,
  onClick,
}: {
  attention: AttentionSummary;
  onClick: () => void;
}) {
  const tr = useWorkspaceT();
  return (
    <button
      type="button"
      className="mobile-menu-btn"
      aria-label={tr("openWorkspaceMenu", {
        attention: describeAttention(attention, "background session"),
      })}
      onClick={onClick}
    >
      <Icon name="menu" />
      {attention.count > 0 && (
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
