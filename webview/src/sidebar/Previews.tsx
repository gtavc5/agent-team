import { useContext } from "react";
import { UiBuilds } from "../state/uiBuilds";
import { Icon } from "../ui/Icon";
import { SidebarPopover } from "./SidebarPopover";

export function Previews({ sidebarOpen }: { sidebarOpen: boolean }) {
  const ui = useContext(UiBuilds);
  if (!ui) return null;
  const row = (id: string, label: string, branch?: string) => {
    const active = id === ui.current;
    return (
      <button
        type="button"
        key={id}
        disabled={active}
        aria-current={active ? "page" : undefined}
        onClick={() => ui.navigate(id)}
      >
        <span className="clip" title={label}>
          {label}
        </span>
        {branch && (
          <small className="clip" title={branch}>
            {branch}
          </small>
        )}
        {active && <Icon name="check" />}
      </button>
    );
  };
  return (
    <SidebarPopover
      label="Previews"
      icon="eye"
      sidebarOpen={sidebarOpen}
      triggerClass="sidebar-debug-action"
      className="previews-popover"
    >
      <div className="preview-list">
        {row("production", "Production")}
        {ui.previews?.map(({ id, label, branch, workspaceIds }) =>
          row(
            id,
            label,
            ui.workspace && workspaceIds?.includes(ui.workspace)
              ? `This session · ${branch}`
              : branch,
          ),
        )}
        {!ui.previews?.length && (
          <span role="status">
            {ui.error ?? (ui.previews ? "No active previews." : "Loading…")}
          </span>
        )}
      </div>
    </SidebarPopover>
  );
}
