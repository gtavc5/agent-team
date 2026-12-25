import { isZh } from "../ui/i18n";
import { useWorkspaceT } from "../ui/i18n/workspace";
import type { ModelOption } from "../domain/client";
import { sameLogicalModel } from "./models";

export function selectableLevels(levels?: string[]): levels is string[] {
  return !!levels?.some((level) => level !== "off");
}

// The effort levels a model takes, and the one it runs at when none is chosen.
export function effortOf(
  models: ModelOption[],
  model: string,
): { levels: string[]; fallback?: string } {
  const opt =
    models.find((m) => m.id === model) ?? models.find((m) => sameLogicalModel(m.id, model));
  return {
    levels: selectableLevels(opt?.effortLevels) ? opt.effortLevels : [],
    fallback: opt?.effort ?? opt?.defaultEffort,
  };
}

function effortLabel(level: string, tr: ReturnType<typeof useWorkspaceT>): string {
  if (!isZh()) return level;
  switch (level) {
    case "off":
      return tr("effortOff");
    case "minimal":
      return tr("effortMinimal");
    case "low":
      return tr("effortLow");
    case "medium":
      return tr("effortMedium");
    case "high":
      return tr("effortHigh");
    case "xhigh":
      return tr("effortXhigh");
    case "max":
      return tr("effortMax");
    default:
      return level;
  }
}

export function defaultEffortLabel(fallback?: string) {
  return fallback ? `default (${fallback})` : "default";
}

// Effort levels, "" for the model's default (`fallback`, when known): always
// for a new agent, for a running one only while none is set (set_effort moves
// between levels, not back to none). Nothing when there are no levels.
export function EffortSelect({
  levels,
  fallback,
  value,
  onChange,
  className,
  label,
  fresh = false,
  disabled = false,
}: {
  levels: string[];
  fallback?: string;
  value: string;
  onChange: (effort: string) => void;
  className?: string;
  label: string;
  fresh?: boolean;
  disabled?: boolean;
}) {
  const tr = useWorkspaceT();
  if (levels.length === 0) return null;
  return (
    <select
      className={className}
      disabled={disabled}
      aria-label={label}
      title={label}
      value={value}
      onChange={(e) => onChange(e.target.value)}
    >
      {(fresh || !value) && (
        <option value="">
          {fallback
            ? tr("effortDefaultFallback", { level: effortLabel(fallback, tr) })
            : tr("effortDefault")}
        </option>
      )}
      {/* A level saved before the model's list lost it still shows as it is. */}
      {[...(value && !levels.includes(value) ? [value] : []), ...levels].map((l) => (
        <option key={l} value={l}>
          {effortLabel(l, tr)}
        </option>
      ))}
    </select>
  );
}
