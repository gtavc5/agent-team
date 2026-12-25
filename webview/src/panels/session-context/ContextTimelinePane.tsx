import { Fragment } from "react";
import type { KeyboardEvent, MouseEvent, RefObject } from "react";
import {
  CONTEXT_CATEGORY_IDS,
  type SessionContextStep,
  type SessionContextTimeline,
  type SessionContextTiming,
} from "../../../../shared/session-context";
import { formatMessageTime, formatRunTime } from "../../ui/format";
import { Icon } from "../../ui/Icon";
import {
  ACCENT_TEXT_COLOR,
  AXIS_LABEL_STYLE,
  categoryColor,
  EVENT_BADGE_STYLES,
  formatTokenCount,
  formatTokenDelta,
  GRID_LINE_STYLE,
  MIN_STEP_COLUMN_WIDTH,
  TIMELINE_BASIS_BY_SOURCE,
  TIMELINE_PADDING_BOTTOM,
  TIMELINE_PADDING_TOP,
  type StepSelectionState,
  type TimelineTooltipState,
  type TurnSpan,
} from "./helpers";
import { CenteredSvgText, PanelButton, SectionHeader, SvgBarRect } from "./primitives";

interface TimelineAxisProps {
  width: number;
  labelX: number;
  textAnchor: "start" | "end";
  height: number;
  labels: readonly string[];
}

function TimelineAxis({ width, labelX, textAnchor, height, labels }: TimelineAxisProps) {
  const plotHeight = height - TIMELINE_PADDING_TOP - TIMELINE_PADDING_BOTTOM;
  return (
    <svg
      className="ctx-tl-axis"
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      aria-hidden="true"
    >
      {labels.map((label, index) => (
        <CenteredSvgText
          key={index}
          x={labelX}
          y={TIMELINE_PADDING_TOP + plotHeight * (1 - index / 2)}
          textAnchor={textAnchor}
          {...AXIS_LABEL_STYLE}
        >
          {label}
        </CenteredSvgText>
      ))}
    </svg>
  );
}

export interface ContextTimelinePaneProps {
  steps: readonly SessionContextStep[];
  timeline: SessionContextTimeline;
  timing: SessionContextTiming;
  sourceKind: string;
  isCodex: boolean;
  showTurns: boolean;
  showDurationOverlay: boolean;
  loadingOlder: boolean;
  desktopMaximized: boolean;
  timelineViewportBox: { scrollWidth: number | null; wrapperHeight: number };
  selection: StepSelectionState;
  selectedStepNumber: number | null;
  selectedStepIndex: number;
  selectedStepRow: SessionContextStep | null;
  tooltip: TimelineTooltipState | null;
  timelineScrollRef: RefObject<HTMLDivElement | null>;
  timelineWrapperRef: RefObject<HTMLDivElement | null>;
  onLoadAllOlder: () => void;
  onToggleDurationOverlay: () => void;
  onSelectStep: (stepNumber: number, turnBand?: number | null) => void;
  onTimelineKeyDown: (event: KeyboardEvent<HTMLDivElement>) => void;
  onShowTooltip: (step: SessionContextStep, event: MouseEvent<SVGRectElement>) => void;
  onClearTooltip: () => void;
}

export function ContextTimelinePane({
  steps,
  timeline,
  timing,
  sourceKind,
  isCodex,
  showTurns,
  showDurationOverlay,
  loadingOlder,
  desktopMaximized,
  timelineViewportBox,
  selection,
  selectedStepNumber,
  selectedStepIndex,
  selectedStepRow,
  tooltip,
  timelineScrollRef,
  timelineWrapperRef,
  onLoadAllOlder,
  onToggleDurationOverlay,
  onSelectStep,
  onTimelineKeyDown,
  onShowTooltip,
  onClearTooltip,
}: ContextTimelinePaneProps) {
  const hasMeasuredWidth = timelineViewportBox.scrollWidth !== null;
  const viewportWidth = timelineViewportBox.scrollWidth || 600;
  const canShowDurationOverlay = timing.available && steps.some((step) => step.durationMs !== null);
  const effectiveShowDuration = showDurationOverlay && canShowDurationOverlay;
  const baseChartHeight = effectiveShowDuration ? 228 : 194;
  // In desktop maximized mode `.ctx-tl-wrap` flexes to fill the exact space left after
  // SectionHeader, legend, and pane padding (`flex: 1; min-height: 0; overflow: hidden`), so
  // sizing the chart to `wrapperHeight` leaves only the pane's bottom padding with no feedback loop.
  const chartHeight =
    desktopMaximized && timelineViewportBox.wrapperHeight > 0
      ? Math.max(180, timelineViewportBox.wrapperHeight)
      : baseChartHeight;
  const plotHeight = chartHeight - TIMELINE_PADDING_TOP - TIMELINE_PADDING_BOTTOM;
  const baselineY = TIMELINE_PADDING_TOP + plotHeight;
  const maxPromptTokens = Math.max(1000, ...steps.map((step) => step.promptTokens ?? 0));
  const maxDurationSeconds = Math.max(
    5,
    ...steps.map((step) => (step.durationMs ? step.durationMs / 1000 : 0)),
  );
  const innerWidth = Math.max(viewportWidth, steps.length * MIN_STEP_COLUMN_WIDTH + 8);
  const columnWidth = steps.length ? (innerWidth - 8) / steps.length : innerWidth;
  const barWidth = Math.min(34, Math.max(8, columnWidth * 0.7));

  const turnSpans: TurnSpan[] = [];
  if (showTurns) {
    steps.forEach((step, index) => {
      if (step.turn === null) return;
      const lastSpan = turnSpans.at(-1);
      if (lastSpan && lastSpan.turn === step.turn) lastSpan.end = index;
      else turnSpans.push({ turn: step.turn, start: index, end: index });
    });
  }
  const activeTurn = showTurns ? (selection.turn ?? selectedStepRow?.turn ?? null) : null;
  const activeTurnSpan =
    activeTurn !== null ? (turnSpans.find((span) => span.turn === activeTurn) ?? null) : null;
  const hasSchemaCategory = steps.some((step) =>
    step.categories.some((category) => category.id === "schema"),
  );

  const timelineBasis =
    !isCodex && timeline.hasOlder
      ? `Showing latest ${steps.length} of ${timeline.totalSteps} steps`
      : (TIMELINE_BASIS_BY_SOURCE[sourceKind] ?? "Measured prompt");

  const durationPolylinePoints = steps
    .map((step, index) =>
      step.durationMs === null
        ? null
        : `${(4 + (index + 0.5) * columnWidth).toFixed(1)},${(baselineY - (step.durationMs / 1000 / maxDurationSeconds) * plotHeight).toFixed(1)}`,
    )
    .filter(Boolean)
    .join(" ");

  const turnBandX = activeTurnSpan ? 4 + activeTurnSpan.start * columnWidth : 0;
  const turnBandWidth = activeTurnSpan
    ? (activeTurnSpan.end - activeTurnSpan.start + 1) * columnWidth
    : 0;

  const legendItems: [string, string][] = steps.some((step) =>
    step.categories.some((category) => category.tokens > 0),
  )
    ? [
        ["var(--cat-system)", hasSchemaCategory ? "System" : "Host"],
        ...(hasSchemaCategory ? ([["var(--cat-schema)", "Schemas"]] as [string, string][]) : []),
        ["var(--cat-user)", "User"],
        ["var(--cat-assistant)", "Assistant"],
        ["var(--cat-tool)", "Tool"],
        ["var(--cat-unest)", "Unest."],
      ]
    : [["var(--usage-input)", "Measured prompt"]];

  const tooltipStep = tooltip ? (steps.find((step) => step.step === tooltip.step) ?? null) : null;
  const tooltipRows: [string, string][] = tooltipStep
    ? [
        [
          "Measured prompt",
          tooltipStep.promptTokens !== null ? formatTokenCount(tooltipStep.promptTokens) : "—",
        ],
        ["Net delta", formatTokenDelta(tooltipStep.deltaTokens)],
        [
          "Duration",
          timing.available && tooltipStep.durationMs !== null
            ? formatRunTime(tooltipStep.durationMs)
            : "—",
        ],
      ]
    : [];

  const gridLines = [0, 0.5, 1].map((fraction) => {
    const y = baselineY - plotHeight * fraction;
    return <line key={fraction} x1={0} x2={innerWidth} y1={y} y2={y} {...GRID_LINE_STYLE} />;
  });

  const stepBars = steps.map((step, index) => {
    const centerX = 4 + (index + 0.5) * columnWidth;
    const barX = centerX - barWidth / 2;
    const promptTokens = step.promptTokens ?? 0;
    const totalBarHeight =
      promptTokens > 0 ? Math.max(2, (promptTokens / maxPromptTokens) * plotHeight) : 2;
    const isSelected = step.step === selectedStepNumber;
    const isOrigin = selection.originStep !== null && step.step === selection.originStep;
    const fillOpacity = isSelected || isOrigin ? 1 : 0.84;
    const tokensByCategory = new Map(
      step.categories.map((category) => [category.id, category.tokens]),
    );
    const unestimatedColor =
      step.categories.length === 0 && promptTokens > 0 ? "var(--usage-input)" : "var(--cat-unest)";
    const stackedSegments: { id: string; tokens: number; fill: string }[] =
      CONTEXT_CATEGORY_IDS.map((id) => ({
        id,
        tokens: tokensByCategory.get(id) ?? 0,
        fill: categoryColor(id),
      })).filter((segment) => segment.tokens > 0);
    if (step.unestimatedTokens > 0) {
      stackedSegments.push({
        id: "unest",
        tokens: step.unestimatedTokens,
        fill: unestimatedColor,
      });
    }

    let currentY = baselineY;
    const eventBadge = step.event ? EVENT_BADGE_STYLES[step.event] : null;
    const hasDistinctOrigin =
      selection.originStep !== null &&
      selectedStepNumber !== null &&
      selection.originStep !== selectedStepNumber;
    const isSolidHighlight = isOrigin || (isSelected && !hasDistinctOrigin);
    const pillWidth = step.step >= 100 ? 28 : 24;
    const pillY = Math.max(3, baselineY - totalBarHeight - 17);
    const pillFill = isSolidHighlight ? ACCENT_TEXT_COLOR : "var(--bg-primary)";
    const pillTextFill = isSolidHighlight ? "var(--bg-primary)" : ACCENT_TEXT_COLOR;

    return (
      <Fragment key={`${step.step}-${index}`}>
        {stackedSegments.map((segment) => {
          const segmentHeight =
            promptTokens > 0 ? Math.max(0.8, (segment.tokens / promptTokens) * totalBarHeight) : 0;
          currentY -= segmentHeight;
          return (
            <SvgBarRect
              key={segment.id}
              x={barX}
              y={currentY}
              width={barWidth}
              height={segmentHeight}
              fill={segment.fill}
              opacity={fillOpacity}
            />
          );
        })}
        {stackedSegments.length === 0 && (
          <SvgBarRect
            x={barX}
            y={baselineY - totalBarHeight}
            width={barWidth}
            height={totalBarHeight}
            fill={unestimatedColor}
            opacity={fillOpacity}
            rx={1.5}
          />
        )}
        {eventBadge && (
          <g>
            <line
              x1={centerX}
              y1={TIMELINE_PADDING_TOP - 6}
              x2={centerX}
              y2={baselineY}
              stroke={eventBadge.color}
              strokeWidth={1.15}
              strokeDasharray="3 2"
            />
            <SvgBarRect
              x={centerX - 8}
              y={3}
              width={16}
              height={15}
              rx={4}
              fill={eventBadge.background}
              stroke={eventBadge.color}
              strokeWidth={0.9}
            />
            <CenteredSvgText
              x={centerX}
              y={10.5}
              fontSize={eventBadge.fontSize}
              fill={eventBadge.color}
              fontWeight={eventBadge.fontWeight}
            >
              {eventBadge.glyph}
            </CenteredSvgText>
          </g>
        )}
        {isSolidHighlight && (
          <SvgBarRect
            className={isOrigin ? "ctx-tl-origin-ring" : undefined}
            x={barX - 1.5}
            y={baselineY - totalBarHeight - 1.5}
            width={barWidth + 3}
            height={totalBarHeight + 3}
            fill="none"
            stroke={ACCENT_TEXT_COLOR}
            strokeWidth={1.8}
            rx={3}
          />
        )}
        {(isOrigin || isSelected) && (
          <g>
            <SvgBarRect
              x={centerX - pillWidth / 2}
              y={pillY}
              width={pillWidth}
              height={14}
              rx={3.5}
              fill={pillFill}
              stroke={ACCENT_TEXT_COLOR}
            />
            <CenteredSvgText
              x={centerX}
              y={pillY + 7}
              fontSize={8.5}
              fill={pillTextFill}
              fontWeight={700}
            >
              S{step.step}
            </CenteredSvgText>
          </g>
        )}
        <rect
          data-step={step.step}
          x={4 + index * columnWidth}
          y={TIMELINE_PADDING_TOP}
          width={columnWidth}
          height={plotHeight}
          fill="transparent"
          className="ctx-tl-hit"
          onClick={() => onSelectStep(step.step)}
          onMouseLeave={onClearTooltip}
          onMouseEnter={(event) => onShowTooltip(step, event)}
        />
      </Fragment>
    );
  });

  let previousTurnLabelRight = -Infinity;
  const turnPillElements = turnSpans.map((span, spanIndex) => {
    const startX = 4 + span.start * columnWidth + 1.5;
    const width = Math.max(4, (span.end - span.start + 1) * columnWidth - 3);
    const endStep = steps[span.end];
    const estimatedLabelWidth = `T${span.turn}`.length * 6.2 + 6;
    const showLabel =
      spanIndex === turnSpans.length - 1 ||
      selectedStepRow?.turn === span.turn ||
      (width >= estimatedLabelWidth &&
        startX + width / 2 - estimatedLabelWidth / 2 > previousTurnLabelRight + 4);
    if (showLabel) previousTurnLabelRight = startX + width / 2 + estimatedLabelWidth / 2;
    const handlePickTurn = () => {
      if (endStep) onSelectStep(endStep.step, selection.turn === span.turn ? null : span.turn);
    };
    return (
      <g
        key={`turn-${span.turn}-${span.start}`}
        className={`ctx-tl-turn-pill${selectedStepRow?.turn === span.turn ? " active" : ""}`}
        onClick={handlePickTurn}
      >
        <SvgBarRect
          x={startX}
          y={chartHeight - 21}
          width={width}
          height={15}
          rx={3}
          fill="var(--bg-tertiary)"
          stroke="var(--border)"
        />
        {showLabel && (
          <CenteredSvgText
            x={startX + width / 2}
            y={chartHeight - 13.5}
            fontSize={9.5}
            fill="var(--text-secondary)"
          >
            T{span.turn}
          </CenteredSvgText>
        )}
      </g>
    );
  });

  const leftAxisLabels = [0, 0.5, 1].map((fraction) =>
    formatTokenCount(maxPromptTokens * fraction),
  );
  const rightAxisLabels = [0, 0.5, 1].map(
    (fraction) => `${Math.round(maxDurationSeconds * fraction)}s`,
  );
  // Keep the short axis compact; reserve a stable gutter for multi-hour durations.
  const rightAxisWidth = Math.max(
    maxDurationSeconds >= 1000 ? 52 : 34,
    Math.max(...rightAxisLabels.map((label) => label.length)) * 6 + 10,
  );
  const timelineActions = (
    <div className="ctx-tl-actions">
      {timeline.hasOlder && (
        <PanelButton
          className="bp-chip ctx-lazy-btn"
          disabled={loadingOlder}
          onClick={onLoadAllOlder}
        >
          {loadingOlder ? (
            "Loading…"
          ) : (
            <>
              <Icon name="arrowLeft" />
              <span>{`Load older (${timeline.olderCount})`}</span>
            </>
          )}
        </PanelButton>
      )}
      {canShowDurationOverlay && (
        <button
          type="button"
          className="bp-chip"
          aria-pressed={showDurationOverlay}
          onClick={onToggleDurationOverlay}
        >
          Duration
        </button>
      )}
    </div>
  );

  const navigationHint =
    showTurns && turnSpans.length > 0 ? "← / → · click bar or T-pill" : "← / → · click bar";

  return (
    <section className="ctx-pane ctx-timeline-pane" aria-label="Context timeline">
      <SectionHeader
        title="Context Timeline"
        subtitle={timelineBasis}
        subtitleClassName="ctx-sec-sub"
        trailing={timelineActions}
      />
      <div className="ctx-tl-wrap" ref={timelineWrapperRef} onMouseLeave={onClearTooltip}>
        <div className="ctx-tl-viewport" style={{ height: chartHeight }}>
          <TimelineAxis
            width={46}
            labelX={40}
            textAnchor="end"
            height={chartHeight}
            labels={leftAxisLabels}
          />
          <div
            className="ctx-tl-scroll"
            ref={timelineScrollRef}
            tabIndex={0}
            role="region"
            aria-label="Context timeline"
            onKeyDown={onTimelineKeyDown}
          >
            {hasMeasuredWidth && (
              <svg
                role="img"
                aria-label="Measured prompt tokens across session steps"
                width={Math.round(innerWidth)}
                height={chartHeight}
                viewBox={`0 0 ${Math.round(innerWidth)} ${chartHeight}`}
              >
                {activeTurnSpan && (
                  <SvgBarRect
                    className="ctx-tl-band-glide"
                    x={turnBandX}
                    y={TIMELINE_PADDING_TOP - 3}
                    width={turnBandWidth}
                    height={plotHeight + 6}
                    fill="var(--accent-soft)"
                    opacity={selection.turn !== null ? 0.6 : 0.28}
                    rx={4}
                  />
                )}
                {selectedStepIndex >= 0 && (
                  <SvgBarRect
                    className="ctx-tl-band-glide"
                    x={4 + selectedStepIndex * columnWidth + columnWidth * 0.02}
                    y={TIMELINE_PADDING_TOP - 2}
                    width={columnWidth * 0.96}
                    height={plotHeight + 4}
                    fill="var(--bg-active)"
                    opacity={0.95}
                    rx={3}
                  />
                )}
                {gridLines}
                {stepBars}
                {effectiveShowDuration &&
                  (
                    [
                      [2.4, "var(--bg-primary)", undefined],
                      [1.2, "var(--text-muted)", 0.86],
                    ] as const
                  ).map(([strokeWidth, strokeColor, opacity]) => (
                    <polyline
                      key={strokeColor}
                      points={durationPolylinePoints}
                      fill="none"
                      stroke={strokeColor}
                      strokeWidth={strokeWidth}
                      opacity={opacity}
                      strokeLinejoin="round"
                    />
                  ))}
                {turnPillElements}
              </svg>
            )}
          </div>
          {effectiveShowDuration && (
            <TimelineAxis
              width={rightAxisWidth}
              labelX={6}
              textAnchor="start"
              height={chartHeight}
              labels={rightAxisLabels}
            />
          )}
        </div>
        {tooltipStep && tooltip && (
          <div className="ctx-tip tnum" style={{ left: tooltip.left, top: 8 }}>
            <div className="ctx-tip-head">
              <span>
                {showTurns && tooltipStep.turn !== null
                  ? `Turn ${tooltipStep.turn} · Step ${tooltipStep.step}`
                  : `Step ${tooltipStep.step}`}
              </span>
              <span>
                {tooltipStep.timestamp !== null ? formatMessageTime(tooltipStep.timestamp) : "—"}
              </span>
            </div>
            {tooltipRows.map(([label, value]) => (
              <div key={label} className="ctx-tip-row">
                <span>{label}</span>
                <strong>{value}</strong>
              </div>
            ))}
          </div>
        )}
      </div>
      <div className="ctx-tl-legend">
        {legendItems.map(([color, label]) => (
          <span key={label}>
            <span className="ctx-leg-swatch" style={{ background: color }} />
            {label}
          </span>
        ))}
        <span>
          <span className="ctx-leg-e">E</span> edit
        </span>
        <span>
          <span className="ctx-leg-compact">✂</span> compact
        </span>
        <span>
          <span className="ctx-leg-model">M</span> model switch
        </span>
        <span className="ctx-tl-legend-hint">{navigationHint}</span>
      </div>
    </section>
  );
}
