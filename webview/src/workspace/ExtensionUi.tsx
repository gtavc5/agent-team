import { sameAgent, type Placement } from "../../../shared/extension-ui";
import type { LiveUi, LiveNotice } from "../state/extensionUi";
import type { Workspace } from "../domain/client";
import { Toast } from "../ui/Toast";
import { Icon } from "../ui/Icon";
import { useWorkspaceT } from "../ui/i18n/workspace";

export function ExtensionNotices({
  workspace,
  ui,
  dismiss,
}: {
  workspace: Workspace;
  ui: LiveUi;
  dismiss: (n: LiveNotice) => void;
}) {
  const t = useWorkspaceT();
  // Keep the polite region mounted so the first notice is announced too.
  return (
    <div className="extension-notices" role="status" aria-atomic="false" aria-relevant="additions">
      {ui.notices.map((n) => {
        if (n.workspaceId !== workspace.id) return null;
        const agent = workspace.agents.find((a) => a.id === n.agentId);
        if (
          !agent ||
          !ui.agents.some((a) => sameAgent(a, n) && a.processGeneration === n.processGeneration)
        )
          return null;
        return (
          <Toast
            key={JSON.stringify([n.workspaceId, n.agentId, n.processGeneration, n.id])}
            role="presentation"
            tone={n.level}
            title={workspace.agents.length > 1 ? agent.name : n.message}
            detail={workspace.agents.length > 1 ? n.message : undefined}
          >
            <button
              type="button"
              className="btn-inline icon-btn"
              aria-label={t("dismissNotification")}
              title={t("dismissNotification")}
              onClick={() => dismiss(n)}
            >
              <Icon name="close" />
            </button>
          </Toast>
        );
      })}
    </div>
  );
}

// Persistent widgets and statuses stay in flow on either side of the composer.
export function ExtensionUi({
  workspace,
  ui,
  placement,
}: {
  workspace: Workspace;
  ui: LiveUi;
  placement: Placement;
}) {
  const t = useWorkspaceT();
  const above = placement === "aboveEditor";
  const nodes = workspace.agents.flatMap((agent) => {
    const state = ui.agents.find((a) => a.workspaceId === workspace.id && a.agentId === agent.id);
    const statuses = above ? (state?.statuses.filter((s) => s.text) ?? []) : [];
    const widgets = state?.widgets.filter((w) => w.placement === placement && w.lines.length) ?? [];
    if (!statuses.length && !widgets.length) return [];
    return (
      <section key={agent.id} aria-label={t("agentExtensionUi", { name: agent.name })}>
        {workspace.agents.length > 1 && <strong>{agent.name}</strong>}
        {statuses.length > 0 && (
          <div className="extension-statuses">
            {statuses.map((s) => (
              <span className="extension-status" key={s.key}>
                {s.text}
              </span>
            ))}
          </div>
        )}
        {widgets.map((w) => (
          <div className="extension-widget" key={w.key}>
            {w.lines.join("\n")}
          </div>
        ))}
      </section>
    );
  });
  return nodes.length ? (
    <div className="extension-ui" data-placement={placement}>
      {nodes}
    </div>
  ) : null;
}
