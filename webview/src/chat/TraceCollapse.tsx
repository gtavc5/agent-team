import type { RefObject } from "react";
import { Icon } from "../ui/Icon";
import { telemetryTarget } from "../ui/telemetryEvents";

export function BottomCollapse({
  onClick,
  label,
  action,
  tool,
  footerRef,
}: {
  onClick: () => void;
  label: string;
  action: "trace.step_toggle" | "trace.subagent_toggle" | "trace.tool_toggle";
  tool?: "input" | "output";
  footerRef?: RefObject<HTMLDivElement | null>;
}) {
  const button = (
    <button
      type="button"
      className={tool ? "btn-inline btn-quiet tool-collapse" : "trace-collapse"}
      {...telemetryTarget(action)}
      aria-label={label}
      title={tool ? label : undefined}
      onClick={onClick}
    >
      {tool && <Icon name={tool} />}
      <Icon name="chevron" />
      {!tool && label}
    </button>
  );
  return tool ? (
    button
  ) : (
    <div className="trace-collapse-footer" ref={footerRef}>
      {button}
    </div>
  );
}
