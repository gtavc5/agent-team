import type { ContextUsage } from "../../../shared/context-usage";

export function contextPercent(ctx: ContextUsage | null | undefined) {
  return ctx && ctx.window > 0 ? Math.min(100, Math.round((ctx.tokens / ctx.window) * 100)) : null;
}

export function ContextRing({ percent }: { percent: number }) {
  const color = percent >= 90 ? "var(--error)" : percent >= 70 ? "var(--warning)" : "var(--accent)";
  return (
    <svg
      stroke={color}
      strokeWidth="2"
      fill="none"
      width="14"
      height="14"
      viewBox="0 0 14 14"
      aria-hidden="true"
    >
      <circle cx="7" cy="7" r="5" opacity="0.22" />
      <circle
        cx="7"
        cy="7"
        r="5"
        pathLength="100"
        strokeDasharray={`${percent} 100`}
        transform="rotate(-90 7 7)"
      />
    </svg>
  );
}
