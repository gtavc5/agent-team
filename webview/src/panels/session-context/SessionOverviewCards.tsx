import { useState } from "react";
import type { SessionContextResponse } from "../../../../shared/session-context";
import { formatDuration } from "../../ui/format";
import { RollingText } from "../../ui/RollingText";
import { formatPercentage, formatTokenCount } from "./helpers";
import { CenteredSvgText, DonutArcCircle, SectionHeader } from "./primitives";

interface TimingBucket {
  name: string;
  durationMs: number;
  color: string;
  subtitle: string;
}

const DONUT_CENTER_PRIMARY_STYLE = {
  fontSize: 12,
  fill: "var(--text-strong)",
  fontWeight: 700,
} as const;
const DONUT_CENTER_SUBTITLE_STYLE = {
  fontSize: 9,
  fill: "var(--text-muted)",
} as const;

export function SessionOverviewCards({ snapshot }: { snapshot: SessionContextResponse | null }) {
  // Keep the reels mounted across scope requests without showing the previous scope's counts.
  const [previousSnapshot, setPreviousSnapshot] = useState(snapshot);
  if (snapshot && snapshot !== previousSnapshot) setPreviousSnapshot(snapshot);
  const overview = snapshot ?? previousSnapshot;
  if (!overview || overview.status === "unavailable") return null;

  const { summary, timing, contextWindow, status, sourceKind } = overview;
  const isCodex = sourceKind === "codex" || sourceKind === "codex-usage-fallback";
  const showTurns = status !== "fallback";
  const cacheHitPercent =
    summary.cacheHitRate != null ? `${(summary.cacheHitRate * 100).toFixed(1)}%` : null;
  const heroWindowSuffix =
    contextWindow == null
      ? ""
      : summary.livePromptTokens != null
        ? ` / ${formatTokenCount(contextWindow)} (${formatPercentage(summary.livePromptTokens, contextWindow) ?? "—"})`
        : ` / ${formatTokenCount(contextWindow)}`;

  const buildMeterSegment = (tokens: number, color: string, label: string) => ({
    tokens,
    color,
    title: `${label}: ${formatTokenCount(tokens)}`,
  });
  const meterSegments = [
    buildMeterSegment(summary.cumulativeInput, "var(--usage-input)", "Uncached input"),
    buildMeterSegment(summary.cumulativeCacheRead, "var(--usage-cacheRead)", "Cache read"),
    ...(summary.cumulativeCacheWrite > 0
      ? [buildMeterSegment(summary.cumulativeCacheWrite, "var(--usage-cacheWrite)", "Cache write")]
      : []),
    buildMeterSegment(summary.cumulativeOutput, "var(--usage-output)", "Output"),
  ];

  const peakPromptText =
    summary.peakPromptTokens !== null ? formatTokenCount(summary.peakPromptTokens) : "—";
  const peakWindowShareText =
    summary.peakPromptTokens !== null && contextWindow != null
      ? `${formatPercentage(summary.peakPromptTokens, contextWindow) ?? "—"} window`
      : "—";
  const contextEventsValue = isCodex
    ? "—"
    : `${summary.compactionCount} ✂ · ${summary.contextEditCount} E`;
  const contextEventsSubtitle = isCodex
    ? "unverified"
    : summary.compactionCount > 0
      ? "compacted"
      : summary.contextEditCount > 0
        ? "pruned"
        : "clean run";
  const uncachedPlusOutputText = formatTokenCount(
    summary.cumulativeInput + summary.cumulativeCacheWrite + summary.cumulativeOutput,
  );
  const tokenTiles = [
    [
      "var(--usage-cacheRead)",
      "Cache read",
      formatTokenCount(summary.cumulativeCacheRead),
      cacheHitPercent ?? "—",
    ],
    [
      "var(--usage-input)",
      "Uncached + Out",
      uncachedPlusOutputText,
      `${formatTokenCount(summary.cumulativeOutput)} out`,
    ],
    ["var(--cat-tool)", "Peak prompt", peakPromptText, peakWindowShareText],
    ["var(--error)", "Context events", contextEventsValue, contextEventsSubtitle, "ctx-tile-sub"],
  ] as const;

  const createTimingBucket = (
    name: string,
    durationMs: number,
    color: string,
    callCount?: number,
    unit?: string,
  ): TimingBucket => ({
    name,
    durationMs,
    color,
    subtitle: unit
      ? `${formatDuration(durationMs)} · ${callCount} ${unit}`
      : formatDuration(durationMs),
  });

  const timingBasis =
    timing.basis ?? (timing.decodeMs === null && timing.ttftMs === null ? "partial" : "active");
  const isElapsedTiming = timingBasis === "elapsed";
  const isPartialTiming = timingBasis === "partial";

  const timingBuckets: TimingBucket[] = [];
  const compactionMs =
    timing.compactionRuns > 0 && (timing.compactionMs ?? 0) > 0 ? (timing.compactionMs ?? 0) : 0;
  if (timing.mode === "3-part") {
    if (timing.ttftMs !== null) {
      timingBuckets.push(
        createTimingBucket("TTFT", timing.ttftMs, "var(--timing-ttft)", timing.ttftCalls, "calls"),
      );
    }
    if (timing.decodeMs !== null) {
      timingBuckets.push(
        createTimingBucket(
          "Model (Decode)",
          timing.decodeMs,
          "var(--timing-model)",
          timing.decodeCalls,
          "calls",
        ),
      );
    }
    const unsplitModelMs = Math.max(
      0,
      timing.totalActiveMs -
        (timing.ttftMs ?? 0) -
        (timing.decodeMs ?? 0) -
        timing.toolMs -
        compactionMs,
    );
    if (unsplitModelMs > 0) {
      timingBuckets.push(createTimingBucket("Model (unsplit)", unsplitModelMs, "var(--cat-unest)"));
    }
  } else if (timing.mode === "2-part" && timing.decodeMs !== null) {
    timingBuckets.push(
      isElapsedTiming
        ? createTimingBucket("Model & other", timing.decodeMs, "var(--timing-model)")
        : createTimingBucket(
            "Model",
            timing.decodeMs,
            "var(--timing-model)",
            timing.decodeCalls,
            "calls",
          ),
    );
  }
  if (!isPartialTiming || timing.toolRuns > 0) {
    timingBuckets.push(
      createTimingBucket("Tool runs", timing.toolMs, "var(--timing-tool)", timing.toolRuns, "runs"),
    );
  }
  if (compactionMs > 0) {
    timingBuckets.push(
      createTimingBucket(
        "Compaction",
        compactionMs,
        "var(--timing-compaction)",
        timing.compactionRuns,
        timing.compactionRuns === 1 ? "run" : "runs",
      ),
    );
  }

  const observedCallCount =
    timing.mode === "3-part" ? timing.ttftCalls || timing.decodeCalls : timing.decodeCalls;
  const totalActiveMs = timing.totalActiveMs;
  const activeDurationLabel = isPartialTiming ? "—" : formatDuration(totalActiveMs);
  const activeDurationFontSize =
    activeDurationLabel.length <= 5 ? 12 : activeDurationLabel.length <= 7 ? 10.5 : 9.5;
  const donutCenterSubtitle = isPartialTiming ? "Partial" : isElapsedTiming ? "Elapsed" : "Active";
  const circumference = 2 * Math.PI * 38;
  let cumulativeArcOffset = 0;
  const donutArcs = isPartialTiming
    ? []
    : timingBuckets.map((bucket) => {
        const arcLength =
          totalActiveMs > 0 ? (bucket.durationMs / totalActiveMs) * circumference : 0;
        const arc = { bucket, arcLength, offset: cumulativeArcOffset };
        cumulativeArcOffset += arcLength;
        return arc;
      });
  const plural = (n: number, unit: string) => `${n} ${n === 1 ? unit : `${unit}s`}`;
  const timingSubtitle = !timing.available
    ? "Observed timing unavailable"
    : isPartialTiming
      ? timing.toolRuns > 0
        ? `Partial · ${plural(timing.toolRuns, "tool")} · model n/a`
        : `Partial · ${plural(timing.compactionRuns, "compaction")} · model n/a`
      : isElapsedTiming
        ? `Observed · ${summary.totalTurns > 0 ? `${plural(summary.totalTurns, "turn")} · ` : ""}${plural(timing.toolRuns, "tool")}`
        : `Observed · ${plural(observedCallCount, "call")} · ${plural(timing.toolRuns, "tool")}`;

  const timingDonut = (
    <svg
      width={92}
      height={92}
      viewBox="0 0 92 92"
      role="img"
      aria-label={`${donutCenterSubtitle} time breakdown`}
    >
      <DonutArcCircle stroke="var(--border)" strokeWidth={8.5} />
      {donutArcs.map((arc, index) => {
        const dashArray = `${arc.arcLength.toFixed(1)} ${(circumference - arc.arcLength).toFixed(1)}`;
        const dashOffset = (-arc.offset).toFixed(1);
        return (
          <DonutArcCircle
            key={index}
            data-bucket={arc.bucket.name}
            stroke={arc.bucket.color}
            strokeDasharray={dashArray}
            strokeDashoffset={dashOffset}
          />
        );
      })}
      <CenteredSvgText
        x={46}
        y={41.5}
        {...DONUT_CENTER_PRIMARY_STYLE}
        fontSize={activeDurationFontSize}
      >
        {activeDurationLabel}
      </CenteredSvgText>
      <CenteredSvgText x={46} y={54.5} {...DONUT_CENTER_SUBTITLE_STYLE}>
        {donutCenterSubtitle}
      </CenteredSvgText>
    </svg>
  );

  return (
    <div className="ctx-split ctx-top" hidden={!snapshot}>
      <section className="ctx-pane" aria-label="Session tokens">
        <SectionHeader
          title="Session Tokens"
          subtitle={
            <>
              {plural(summary.totalSteps, "step")}
              {showTurns && summary.totalTurns > 0
                ? ` · ${plural(summary.totalTurns, "turn")}`
                : ""}
            </>
          }
          trailing={
            <span className="ctx-sec-sub tnum" hidden={!cacheHitPercent}>
              <RollingText value={cacheHitPercent ? `Cache hit ${cacheHitPercent}` : ""} />
            </span>
          }
        />
        <div className="ctx-hero">
          <div>
            <span className="ctx-hero-num tnum">
              <RollingText value={formatTokenCount(summary.cumulativeTotal)} />
            </span>
            <span className="ctx-hero-cap tnum">cumulative total</span>
          </div>
          <div className="ctx-hero-right tnum">
            <strong>
              <RollingText
                value={
                  summary.livePromptTokens !== null
                    ? formatTokenCount(summary.livePromptTokens)
                    : "—"
                }
              />
            </strong>
            {heroWindowSuffix}
          </div>
        </div>
        <div className="meter ctx-meter" aria-hidden="true">
          {summary.cumulativeTotal > 0 &&
            meterSegments.map(({ tokens, color, title }) => (
              <span
                key={title}
                style={{ width: `${(tokens / summary.cumulativeTotal) * 100}%`, background: color }}
                title={title}
              />
            ))}
        </div>
        <div className="ctx-tile-strip">
          {tokenTiles.map(([borderColor, tileName, tileValue, tileSubtitle, subtitleClass]) => (
            <div key={tileName} className="ctx-tile" style={{ borderLeftColor: borderColor }}>
              <span className="ctx-tile-name">{tileName}</span>
              <span className="ctx-tile-val tnum">
                <RollingText value={tileValue} />
              </span>
              <span className={subtitleClass ?? "ctx-tile-sub tnum"}>{tileSubtitle}</span>
            </div>
          ))}
        </div>
      </section>
      <section className="ctx-pane" aria-label="Timing stats">
        <SectionHeader
          title="Timing Stats"
          subtitle={timingSubtitle}
          trailing={
            <span
              className="ctx-sec-sub tnum ctx-tps"
              title={timing.tpsBasis ? `Basis: ${timing.tpsBasis}` : undefined}
            >
              <RollingText
                value={timing.tps !== null ? `TPS ${Math.round(timing.tps)} tok/s` : "TPS —"}
              />
            </span>
          }
        />
        {!timing.available ? (
          <div className="ctx-honest-empty">
            <span>No observed timing for this session.</span>
            <span>Prompt &amp; context breakdown remain available below.</span>
          </div>
        ) : (
          <div className="ctx-timing-wrap">
            <div className="ctx-timing-mid">
              <div className="ctx-donut-box">{timingDonut}</div>
              <div className="ctx-timing-grid">
                {timingBuckets.map((bucket) => (
                  <div key={bucket.name} className="ctx-tg-row">
                    <span className="ctx-tg-dot" style={{ background: bucket.color }} />
                    <span className="ctx-tg-name" title={bucket.name}>
                      {bucket.name}
                    </span>
                    <span className="ctx-tg-sub tnum" title={bucket.subtitle}>
                      {bucket.subtitle}
                    </span>
                    <span className="ctx-tg-pct tnum">
                      {isPartialTiming
                        ? "—"
                        : (formatPercentage(bucket.durationMs, totalActiveMs) ?? "—")}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          </div>
        )}
      </section>
    </div>
  );
}
