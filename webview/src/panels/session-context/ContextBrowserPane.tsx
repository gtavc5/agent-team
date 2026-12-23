import { Fragment } from "react";
import type { ReactNode } from "react";
import {
  DEFAULT_TOOL_PAGE_SIZE,
  recentToolStepSet,
  type SessionContextBrowser,
  type SessionContextBrowserItem,
  type SessionContextCategoryGroup,
  type SessionContextResponse,
  type SessionContextStep,
} from "../../../../shared/session-context";
import { CopyButton } from "../../ui/CopyButton";
import { Icon } from "../../ui/Icon";
import { formatMessageTime, formatRunTime } from "../../ui/format";
import {
  categoryColor,
  formatClockTime,
  formatPercentage,
  formatTokenCount,
  formatTokenDelta,
  SCOPE_EVENT_BADGES,
  type ItemPreviewState,
  type RawItemViewState,
} from "./helpers";
import { BrowserNote, CodePreviewBox, ErrorBanner, PanelButton, SectionHeader } from "./primitives";
import { isCodexUsageOnlySnapshot } from "./protocol";

export interface ContextBrowserPaneProps {
  snapshot: SessionContextResponse;
  activeBrowser: SessionContextBrowser | null;
  steps: readonly SessionContextStep[];
  selectedStepRow: SessionContextStep | null;
  lastStepRow: SessionContextStep | null;
  selectedEpochId: string;
  showTurns: boolean;
  openCategoryIds: readonly string[];
  expandedItemId: string | null;
  toolSearchQuery: string;
  toolSortOrder: "size" | "time";
  toolExtraCount: number;
  rawItemView: RawItemViewState | null;
  itemPreviews: Record<string, ItemPreviewState>;
  stepBrowserError: string | null;
  stepBrowserSourceChanged: boolean;
  onRetryStepBrowser: () => void;
  onSelectStep: (stepNumber: number) => void;
  onToggleCategory: (group: SessionContextCategoryGroup) => void;
  onToggleItem: (item: SessionContextBrowserItem) => void;
  onToolSearchChange: (query: string) => void;
  onToggleToolSortOrder: () => void;
  onLoadMoreTools: () => void;
  onRetryItemPreview: (item: SessionContextBrowserItem) => void;
  onOpenRawViewer: (item: SessionContextBrowserItem) => void;
  onCloseRawViewer: () => void;
  onRetryRawItem: () => void;
}

export function ContextBrowserPane({
  snapshot,
  activeBrowser,
  steps,
  selectedStepRow,
  lastStepRow,
  selectedEpochId,
  showTurns,
  openCategoryIds,
  expandedItemId,
  toolSearchQuery,
  toolSortOrder,
  toolExtraCount,
  rawItemView,
  itemPreviews,
  stepBrowserError,
  stepBrowserSourceChanged,
  onRetryStepBrowser,
  onSelectStep,
  onToggleCategory,
  onToggleItem,
  onToolSearchChange,
  onToggleToolSortOrder,
  onLoadMoreTools,
  onRetryItemPreview,
  onOpenRawViewer,
  onCloseRawViewer,
  onRetryRawItem,
}: ContextBrowserPaneProps) {
  const scopeStep: SessionContextStep | null = activeBrowser
    ? (steps.find((step) => step.step === activeBrowser.step) ?? null)
    : selectedStepRow;
  const liveStep = !activeBrowser?.isLive ? lastStepRow : null;
  const contextWindow = snapshot.contextWindow;
  const scopeDenominator = activeBrowser
    ? (contextWindow ?? activeBrowser.estimatedTotalTokens + activeBrowser.unestimatedTokens)
    : 0;
  const scopeTitle = activeBrowser
    ? `${activeBrowser.isLive ? (selectedEpochId === "current" ? "Live · " : "Final · ") : ""}${scopeStep && showTurns && scopeStep.turn !== null ? `Turn ${scopeStep.turn} · ` : ""}Step ${scopeStep?.step ?? activeBrowser.step}`
    : "";
  const scopeMeasuredText = !activeBrowser
    ? "—"
    : activeBrowser.measuredPromptTokens !== null
      ? formatTokenCount(activeBrowser.measuredPromptTokens)
      : scopeStep?.promptTokens != null
        ? formatTokenCount(scopeStep.promptTokens)
        : "—";
  const scopeWindowSuffix =
    activeBrowser && contextWindow != null && activeBrowser.measuredPromptTokens !== null
      ? ` / ${formatTokenCount(contextWindow)} tokens · ${formatPercentage(activeBrowser.measuredPromptTokens, contextWindow) ?? "—"}`
      : "";

  const scopeSummaryRows: [string, ReactNode][] = scopeStep
    ? [
        ["User", scopeStep.userSummary || "—"],
        [
          "Tool",
          <>
            {scopeStep.toolName ? <code>{scopeStep.toolName} </code> : null}
            {scopeStep.toolSummary || "—"}
          </>,
        ],
        ["Reply", scopeStep.replySummary || "—"],
      ]
    : [];

  const durationText = scopeStep?.durationMs != null ? formatRunTime(scopeStep.durationMs) : "—";
  const timestampText = scopeStep?.timestamp != null ? formatMessageTime(scopeStep.timestamp) : "";
  const deltaClassName = `ctx-sd-delta tnum${scopeStep?.deltaTokens == null ? "" : scopeStep.deltaTokens < 0 ? " neg" : " pos"}`;
  const unestimatedMeterStyle = {
    width: `${scopeDenominator > 0 ? ((activeBrowser?.unestimatedTokens ?? 0) / scopeDenominator) * 100 : 0}%`,
    background: "var(--cat-unest)",
  };

  const scopeSummarySection = activeBrowser ? (
    <div className="ctx-scope-box">
      <div className="ctx-sd-head">
        <span className="ctx-sd-title">{scopeTitle}</span>
        {scopeStep && (
          <span className={deltaClassName}>Δ {formatTokenDelta(scopeStep.deltaTokens)}</span>
        )}
        <span className="ctx-sd-dur tnum">{durationText}</span>
        {scopeStep?.event && (
          <span className={SCOPE_EVENT_BADGES[scopeStep.event].className}>
            {SCOPE_EVENT_BADGES[scopeStep.event].text}
          </span>
        )}
        <span className="ctx-sd-time tnum">{timestampText}</span>
      </div>
      <div className="ctx-scope-gauge">
        <div className="ctx-scope-gauge-row tnum">
          <span>
            <strong>{scopeMeasuredText}</strong>
            {scopeWindowSuffix}
          </span>
          <span>{`Est. ≈ ${formatTokenCount(activeBrowser.estimatedTotalTokens)} + ${formatTokenCount(activeBrowser.unestimatedTokens)} unest.`}</span>
        </div>
        <div className="meter ctx-scope-meter" aria-hidden="true">
          {activeBrowser.categories.map((category) => (
            <span
              key={category.id}
              style={{
                width: `${scopeDenominator > 0 ? (category.estimatedTokens / scopeDenominator) * 100 : 0}%`,
                background: categoryColor(category.id),
              }}
              title={`${category.name}: ≈ ${formatTokenCount(category.estimatedTokens)}`}
            />
          ))}
          {activeBrowser.unestimatedTokens > 0 && (
            <span
              style={unestimatedMeterStyle}
              title={`Unestimated remainder: ${formatTokenCount(activeBrowser.unestimatedTokens)}`}
            />
          )}
          <span className="ctx-scope-meter-free" title="Free context window" />
        </div>
      </div>
      {scopeStep && (
        <div className="ctx-sd-grid">
          {scopeSummaryRows.map(([key, value]) => (
            <Fragment key={key}>
              <span className="ctx-sd-k">{key}</span>
              <span className="ctx-sd-v">{value}</span>
            </Fragment>
          ))}
        </div>
      )}
    </div>
  ) : null;

  const categoryElements = activeBrowser
    ? activeBrowser.categories.map((group) => {
        const isOpen = openCategoryIds.includes(group.id);
        let visibleItems = group.items;
        let remainingToolCount = 0;
        if (group.id === "tool") {
          const normalizedQuery = toolSearchQuery.trim().toLowerCase();
          if (normalizedQuery) {
            visibleItems = visibleItems.filter(
              (item) =>
                item.label.toLowerCase().includes(normalizedQuery) ||
                item.tag.toLowerCase().includes(normalizedQuery),
            );
          }
          const sortedItems = [...visibleItems].sort((left, right) =>
            toolSortOrder === "size"
              ? right.estimatedTokens - left.estimatedTokens || right.step - left.step
              : right.step - left.step,
          );
          let baseCount = DEFAULT_TOOL_PAGE_SIZE;
          if (!normalizedQuery && toolSortOrder === "time") {
            const recentSteps = recentToolStepSet(sortedItems);
            baseCount = sortedItems.filter((item) => recentSteps.has(item.step)).length;
          }
          visibleItems = sortedItems.slice(0, baseCount + toolExtraCount);
          remainingToolCount = Math.max(0, sortedItems.length - visibleItems.length);
        }
        const categoryShareText =
          activeBrowser.estimatedTotalTokens > 0
            ? `${Math.round((group.estimatedTokens / activeBrowser.estimatedTotalTokens) * 100)}%`
            : "0%";

        return (
          <div key={group.id} className={`ctx-acc-group${isOpen ? " open" : ""}`}>
            <button
              type="button"
              className="ctx-acc-trigger"
              aria-expanded={isOpen}
              onClick={() => onToggleCategory(group)}
            >
              <Icon name="chevron" />
              <span className="ctx-acc-dot" style={{ background: categoryColor(group.id) }} />
              <span className="ctx-acc-title">{group.name}</span>
              <span className="ctx-acc-count tnum">{group.items.length}</span>
              <span className="ctx-acc-right tnum">
                <strong>≈ {formatTokenCount(group.estimatedTokens)}</strong>
                <span>{categoryShareText}</span>
              </span>
            </button>
            {isOpen && (
              <div className="ctx-acc-body">
                {!group.recorded && group.items.length === 0 ? (
                  <BrowserNote>Not recorded</BrowserNote>
                ) : (
                  <>
                    {group.id === "tool" && (
                      <div className="ctx-browser-toolbar">
                        <label className="ctx-browser-search">
                          <Icon name="search" />
                          <input
                            type="text"
                            placeholder="Filter by tool or arguments…"
                            value={toolSearchQuery}
                            onChange={(event) => onToolSearchChange(event.target.value)}
                            aria-label="Filter by tool or arguments"
                          />
                        </label>
                        <PanelButton className="bp-chip" onClick={onToggleToolSortOrder}>
                          <span>{toolSortOrder === "size" ? "Largest" : "Newest"}</span>
                          <Icon name="arrowDown" />
                        </PanelButton>
                      </div>
                    )}
                    <div className="ctx-item-rows">
                      {visibleItems.map((item) => {
                        const isExpanded = expandedItemId === item.id;
                        const matchesInspectedStep =
                          item.step === activeBrowser.step && (isExpanded || !activeBrowser.isLive);
                        const itemClockText =
                          item.timestamp !== null ? formatClockTime(item.timestamp) : "";
                        const lazyPreview =
                          item.preview === undefined ? itemPreviews[item.id] : undefined;
                        const previewText = item.preview ?? lazyPreview?.preview ?? null;
                        const previewKind =
                          item.preview !== undefined
                            ? item.previewKind
                            : (lazyPreview?.previewKind ?? item.previewKind);
                        const previewLanguage =
                          item.preview !== undefined
                            ? item.language
                            : (lazyPreview?.language ?? item.language);

                        return (
                          <div
                            key={item.id}
                            className={`ctx-item-row${isExpanded ? " expanded" : ""}`}
                          >
                            <button
                              type="button"
                              className="ctx-item-btn"
                              aria-expanded={isExpanded}
                              onClick={() => onToggleItem(item)}
                            >
                              <Icon name="chevron" />
                              <span className="ctx-tool-pill">
                                {item.ok === false && (
                                  <span
                                    className="ctx-err-dot"
                                    role="img"
                                    aria-label="Tool error"
                                  />
                                )}
                                {item.tag}
                              </span>
                              <span className="ctx-item-label" title={item.label}>
                                {matchesInspectedStep && (
                                  <span className="ctx-step-match-pill">S{item.step}</span>
                                )}{" "}
                                {item.label}
                              </span>
                              <span className="ctx-item-time tnum">{itemClockText}</span>
                              <span
                                className={`ctx-item-tok tnum${item.estimatedTokens >= 5000 ? " heavy" : ""}`}
                              >
                                ≈ {formatTokenCount(item.estimatedTokens)}
                              </span>
                            </button>
                            {isExpanded && (
                              <div className="ctx-item-preview">
                                <div className="ctx-prev-meta tnum">
                                  {item.ok !== null && (
                                    <span className={item.ok ? "ctx-prev-ok" : "ctx-prev-err"}>
                                      {item.ok ? "OK" : "Error"}
                                    </span>
                                  )}
                                  <span>
                                    {`Step ${item.step}${item.timestamp !== null ? ` · ${formatMessageTime(item.timestamp)}` : ""} · ${item.lineCount} ${item.lineCount === 1 ? "line" : "lines"}${item.durationMs !== null ? ` · ${formatRunTime(item.durationMs)}` : ""}`}
                                  </span>
                                  <span className="ctx-prev-actions">
                                    {item.step !== activeBrowser.step && (
                                      <PanelButton
                                        className="panel-btn ctx-prev-inspect"
                                        onClick={() => onSelectStep(item.step)}
                                      >
                                        {`Inspect @ S${item.step}`}
                                      </PanelButton>
                                    )}
                                    <button
                                      type="button"
                                      className="side-panel-btn"
                                      title="Open raw viewer"
                                      aria-label="Open raw viewer"
                                      onClick={() => onOpenRawViewer(item)}
                                    >
                                      <Icon name="code" />
                                    </button>
                                  </span>
                                </div>
                                {previewText !== null ? (
                                  <CodePreviewBox
                                    text={previewText}
                                    kind={previewKind}
                                    language={previewLanguage}
                                  />
                                ) : lazyPreview?.error ? (
                                  <ErrorBanner
                                    message={`Could not load preview: ${lazyPreview.error}`}
                                    actionLabel={lazyPreview.sourceChanged ? "Refresh" : "Retry"}
                                    onAction={() => onRetryItemPreview(item)}
                                  />
                                ) : lazyPreview?.loading ? (
                                  <BrowserNote role="status">Loading preview…</BrowserNote>
                                ) : (
                                  <BrowserNote>
                                    Preview not loaded.
                                    <PanelButton onClick={() => onRetryItemPreview(item)}>
                                      Load preview
                                    </PanelButton>
                                  </BrowserNote>
                                )}
                              </div>
                            )}
                          </div>
                        );
                      })}
                      {visibleItems.length === 0 && (
                        <BrowserNote>
                          {toolSearchQuery.trim()
                            ? "No items match the filter."
                            : `No items at Step ${activeBrowser.step}`}
                        </BrowserNote>
                      )}
                      {remainingToolCount > 0 && (
                        <div className="ctx-browser-more">
                          <PanelButton className="bp-chip" onClick={onLoadMoreTools}>
                            {`Load more (${remainingToolCount})`}
                          </PanelButton>
                        </div>
                      )}
                    </div>
                  </>
                )}
              </div>
            )}
          </div>
        );
      })
    : null;

  const rawItemMetadata = rawItemView
    ? rawItemView.body
      ? `Step ${rawItemView.body.step} · ${rawItemView.body.lineCount} lines · ≈ ${formatTokenCount(rawItemView.body.estimatedTokens)} tokens${rawItemView.body.truncated ? " · truncated" : ""}`
      : `Step ${rawItemView.item.step} · ${rawItemView.item.lineCount} lines · ≈ ${formatTokenCount(rawItemView.item.estimatedTokens)} tokens`
    : "";

  const backToLiveButton = liveStep ? (
    <PanelButton className="bp-chip ctx-back-live" onClick={() => onSelectStep(liveStep.step)}>
      {selectedEpochId === "current" ? "Back to live" : "Back to final step"}
    </PanelButton>
  ) : null;

  return (
    <section className="ctx-pane ctx-browser-pane" aria-label="Context browser">
      {stepBrowserError && (
        <ErrorBanner
          message={`Could not load step: ${stepBrowserError}`}
          actionLabel={stepBrowserSourceChanged ? "Refresh" : "Retry"}
          onAction={onRetryStepBrowser}
        />
      )}
      {rawItemView ? (
        <div className="ctx-raw-view">
          <div className="ctx-sec-head ctx-raw-head">
            <div className="ctx-sec-title-group ctx-raw-title-group">
              <PanelButton onClick={onCloseRawViewer}>
                <Icon name="arrowLeft" />
                <span>Back to browser</span>
              </PanelButton>
              <span className="ctx-sec-title ctx-raw-title">
                {rawItemView.body?.title ?? rawItemView.item.label}
              </span>
            </div>
            <CopyButton
              className="side-panel-btn"
              source={rawItemView.body}
              disabled={!rawItemView.body}
              text={() => rawItemView.body?.content ?? ""}
            />
          </div>
          <div className="ctx-sec-sub tnum ctx-raw-meta">{rawItemMetadata}</div>
          {rawItemView.loading && <BrowserNote role="status">Loading raw item…</BrowserNote>}
          {rawItemView.error && (
            <ErrorBanner
              message={`Could not load raw item: ${rawItemView.error}`}
              actionLabel={rawItemView.sourceChanged ? "Refresh" : "Retry"}
              onAction={onRetryRawItem}
            />
          )}
          {rawItemView.body && (
            <CodePreviewBox
              text={rawItemView.body.content}
              kind={rawItemView.body.previewKind}
              language={rawItemView.body.language}
            />
          )}
        </div>
      ) : snapshot.status === "fallback" ? (
        <>
          <SectionHeader title="Context Browser" />
          <BrowserNote>
            Per-item transcript breakdown is unavailable in ledger fallback mode.
          </BrowserNote>
        </>
      ) : activeBrowser ? (
        <>
          <SectionHeader title="Context Browser" trailing={backToLiveButton} />
          {scopeSummarySection}
          <div className="ctx-acc-list">{categoryElements}</div>
        </>
      ) : (
        <>
          <SectionHeader title="Context Browser" />
          <BrowserNote>
            {isCodexUsageOnlySnapshot(snapshot)
              ? snapshot.statusReason
              : "No browser snapshot for this session yet."}
          </BrowserNote>
        </>
      )}
    </section>
  );
}
