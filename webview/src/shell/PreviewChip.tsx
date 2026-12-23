import { useContext } from "react";
import { UiBuilds } from "../state/uiBuilds";

export function PreviewChip() {
  const ui = useContext(UiBuilds);
  if (!ui || ui.current === "production") return null;
  const target = ui.previews?.find((p) => p.id === ui.current);
  const label = ui.error ?? target?.label ?? "Preview";
  return (
    <button
      type="button"
      className="preview-chip"
      title={`${label} · Back to Production`}
      aria-label="Preview — Back to Production"
      onClick={() => ui.navigate("production")}
    >
      Preview
    </button>
  );
}
