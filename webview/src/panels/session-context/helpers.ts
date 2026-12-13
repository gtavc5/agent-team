import type {
  ContextCategoryId,
  ContextStepEvent,
  SessionContextBrowserItem,
  SessionContextEpoch,
  SessionContextItemBody,
} from "../../../../shared/session-context";

export const CATEGORY_ORDER: readonly ContextCategoryId[] = [
  "system",
  "schema",
  "user",
  "assistant",
  "tool",
];

export const CATEGORY_ID_SET = new Set<string>(CATEGORY_ORDER);
export const STEP_EVENT_SET = new Set<string>(["compact", "edit", "model"]);

export const categoryColor = (categoryId: ContextCategoryId): string => `var(--cat-${categoryId})`;

export interface EventBadgeStyle {
  color: string;
  background: string;
  glyph: string;
  fontSize: number;
  fontWeight?: number;
}

export const EVENT_BADGE_STYLES: Record<ContextStepEvent, EventBadgeStyle> = {
  compact: {
    color: "var(--error)",
    background: "var(--error-soft)",
    glyph: "✂",
    fontSize: 9.5,
  },
  edit: {
    color: "var(--warning)",
    background: "var(--warning-soft)",
    glyph: "E",
    fontSize: 8.5,
    fontWeight: 700,
  },
  model: {
    color: "var(--accent-text)",
    background: "var(--accent-soft)",
    glyph: "M",
    fontSize: 8.5,
    fontWeight: 700,
  },
};

export const SCOPE_EVENT_BADGES: Record<ContextStepEvent, { className: string; text: string }> = {
  compact: { className: "ctx-sd-delta neg", text: "✂ compaction" },
  edit: { className: "ctx-sd-delta warn", text: "E context_edit" },
  model: { className: "ctx-step-match-pill", text: "M model switch" },
};

export const MAX_HIGHLIGHT_CHARS = 120_000;
export const MAX_HIGHLIGHT_LINES = 2000;
export const TIMELINE_PADDING_TOP = 24;
export const TIMELINE_PADDING_BOTTOM = 30;
export const MIN_STEP_COLUMN_WIDTH = 18;

export const TIMELINE_BASIS_BY_SOURCE: Record<string, string> = {
  codex: "Codex rollout",
  "codex-usage-fallback": "Codex · ledger fallback",
  "acp-transcript": "Measured prompt · native transcript",
  "acp-usage-fallback": "Measured prompt · ledger fallback",
  pi: "Measured prompt · 5-category stack",
};

export const GRID_LINE_STYLE = { stroke: "var(--border)", strokeWidth: 1 } as const;
export const AXIS_LABEL_STYLE = { fontSize: 9.5, fill: "var(--text-muted)" } as const;
export const ACCENT_TEXT_COLOR = "var(--accent-text)";

export const HIGHLIGHT_LANGUAGE_ALIASES = new Map<string, string>([
  ["ts", "typescript"],
  ["tsx", "typescript"],
  ["js", "javascript"],
  ["jsx", "javascript"],
  ["html", "xml"],
  ["toml", "ini"],
]);

export interface RawItemViewState {
  item: SessionContextBrowserItem;
  step: number;
  body: SessionContextItemBody | null;
  loading: boolean;
  error: string | null;
  sourceChanged?: boolean;
}

export interface StepSelectionState {
  step: number | null;
  turn: number | null;
  originStep: number | null;
}

export interface TimelineTooltipState {
  step: number;
  left: number;
}

export interface TurnSpan {
  turn: number;
  start: number;
  end: number;
}

export type RevealOwner = "step" | "item";

export interface SessionContextRequestState {
  loading: boolean;
  snapshotError: string | null;
  loadingOlder: boolean;
  olderError: string | null;
  olderSourceChanged: boolean;
  failedOlderTarget: number | null;
  loadingStepBrowser: boolean;
  stepBrowserError: string | null;
  stepBrowserSourceChanged: boolean;
  refreshTick: number;
}

export const INITIAL_REQUEST_STATE: SessionContextRequestState = {
  loading: true,
  snapshotError: null,
  loadingOlder: false,
  olderError: null,
  olderSourceChanged: false,
  failedOlderTarget: null,
  loadingStepBrowser: false,
  stepBrowserError: null,
  stepBrowserSourceChanged: false,
  refreshTick: 0,
};

export function formatTokenCount(count: number): string {
  const abs = Math.abs(count);
  if (abs >= 1e9) return `${parseFloat((count / 1e9).toFixed(2))}B`;
  if (abs >= 1e6) return `${parseFloat((count / 1e6).toFixed(1))}M`;
  if (abs >= 1e3) return `${parseFloat((count / 1e3).toFixed(1))}k`;
  return String(Math.round(count));
}

export function formatTokenDelta(delta: number | null): string {
  return delta === null ? "—" : delta > 0 ? `+${formatTokenCount(delta)}` : formatTokenCount(delta);
}

export function formatClockTime(timestampMs: number): string {
  return new Date(timestampMs).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

export function formatEpochLabel(epoch: SessionContextEpoch): string {
  if (epoch.current) return "Current context";
  if (epoch.clearedAt === null) return "Before clear · —";
  const clearedDate = new Date(epoch.clearedAt);
  const now = new Date();
  const sameDay =
    clearedDate.getFullYear() === now.getFullYear() &&
    clearedDate.getMonth() === now.getMonth() &&
    clearedDate.getDate() === now.getDate();
  const clock = formatClockTime(epoch.clearedAt);
  const day = clearedDate.toLocaleDateString([], { month: "short", day: "numeric" });
  return `Before clear · ${sameDay ? clock : `${day}, ${clock}`}`;
}

export function formatEpochLabels(epochs: readonly SessionContextEpoch[]): string[] {
  const labels = epochs.map(formatEpochLabel);
  return labels.map((label, index) => {
    if (epochs[index]?.current || labels.indexOf(label) === labels.lastIndexOf(label)) return label;
    const ordinal = labels.slice(0, index).filter((other) => other === label).length + 1;
    return `${label} · ${ordinal}`;
  });
}

export function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function formatPercentage(numerator: number, denominator: number): string | null {
  return denominator <= 0 ? null : `${((numerator / denominator) * 100).toFixed(1)}%`;
}

export function diffLineClassName(line: string): string {
  if (line.startsWith("@@")) return " ctx-diff-hunk";
  if (line.startsWith("+") && !line.startsWith("+++")) return " ctx-diff-add";
  if (line.startsWith("-") && !line.startsWith("---")) return " ctx-diff-del";
  return /^(diff |---|\+\+\+|index )/.test(line) ? " ctx-diff-hdr" : "";
}

export function scrollTimelineTo(element: HTMLElement, left: number): void {
  const prefersReducedMotion =
    typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (typeof element.scrollTo === "function") {
    element.scrollTo({ left, behavior: prefersReducedMotion ? "auto" : "smooth" });
  } else {
    element.scrollLeft = left;
  }
}

export function stepTrackX(stepIndex: number, stepCount: number, clientWidth: number): number {
  const innerWidth = Math.max(clientWidth || 600, stepCount * MIN_STEP_COLUMN_WIDTH + 8);
  return 4 + stepIndex * ((innerWidth - 8) / stepCount);
}
