import { useState, type KeyboardEvent } from "react";
import {
  DEFAULT_TOOL_PAGE_SIZE,
  type SessionContextBrowserItem,
  type SessionContextCategoryGroup,
  type SessionContextResponse,
} from "../../../../shared/session-context";
import { recordTelemetry } from "../../ui/telemetry";
import { useContextBrowser, type RawItemScope } from "./useContextBrowser";
import { contextCacheKey, getCachedSessionContext } from "./snapshotCache";
import { useContextSnapshots } from "./useContextSnapshots";
import { timelineKeyboardStep, useContextTimeline } from "./useContextTimeline";
import { useSessionContextScope, type SessionContextScopeOptions } from "./useSessionContextScope";

export interface UseSessionContextControllerOptions extends SessionContextScopeOptions {
  maximized: boolean;
}

export function useSessionContextController({
  maximized,
  ...options
}: UseSessionContextControllerOptions) {
  const scope = useSessionContextScope(options);
  const [initialCached] = useState(() =>
    getCachedSessionContext(
      contextCacheKey(scope.workspaceId, scope.requestedAgentId, scope.selectedEpochId),
    ),
  );
  const [snapshot, setSnapshot] = useState<SessionContextResponse | null>(initialCached);
  const timeline = useContextTimeline(snapshot, maximized);
  const browser = useContextBrowser(initialCached ? initialCached.browser : undefined);
  const context = useContextSnapshots({ snapshot, setSnapshot, scope, timeline, browser });

  function selectStep(stepNumber: number, turnBand: number | null = null) {
    recordTelemetry("context.step_select");
    context.selectStep(stepNumber, turnBand);
  }

  function handleTimelineKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const target = timelineKeyboardStep(event.key, timeline.steps, context.selectedStepIndex);
    if (!target) return;
    event.preventDefault();
    selectStep(target.step);
  }

  function loadAllOlderSteps() {
    recordTelemetry("context.load_older");
    context.loadAllOlderSteps();
  }

  const rawScope: RawItemScope = {
    buildScopedUrl: context.buildScopedUrl,
    expectedSessionKey: snapshot?.sessionKey,
    isCodex: context.isCodex,
    step: context.rawStep,
  };

  function toggleItem(item: SessionContextBrowserItem) {
    context.cancelPendingOlderReveal("item");
    if (browser.toggleItem(item)) {
      context.setOriginStep(item.step);
      context.revealStepOnTimeline(item.step, "item");
      const cached = browser.itemPreviews[item.id];
      if (item.preview === undefined && cached?.preview == null && !cached?.loading) {
        browser.loadItemPreview(item, rawScope, context.clearOnAuthDenied);
      }
    } else if (context.selection.originStep === item.step) {
      context.setOriginStep(null);
    }
  }

  function retryItemPreview(item: SessionContextBrowserItem) {
    const entry = browser.itemPreviews[item.id];
    if (entry?.sourceChanged) context.requestRefresh();
    else browser.loadItemPreview(item, rawScope, context.clearOnAuthDenied);
  }

  function toggleCategory(group: SessionContextCategoryGroup) {
    browser.toggleCategory(group, () => {
      context.cancelPendingOlderReveal("item");
      context.setOriginStep(null);
    });
  }

  function openRawViewer(item: SessionContextBrowserItem) {
    recordTelemetry("context.raw_view");
    browser.openRawViewer(item, rawScope, context.clearOnAuthDenied);
  }

  function closeRawViewer() {
    browser.closeRawViewer();
    const expandedId = browser.expandedItemId;
    if (!expandedId || !context.activeBrowser) return;
    const expandedItem = context.activeBrowser.categories
      .flatMap((group) => group.items)
      .find((item) => item.id === expandedId);
    const cached = browser.itemPreviews[expandedId];
    if (
      expandedItem &&
      expandedItem.preview === undefined &&
      cached?.preview == null &&
      !cached?.loading
    ) {
      browser.loadItemPreview(expandedItem, rawScope, context.clearOnAuthDenied);
    }
  }

  function retryRawItem() {
    const view = browser.rawItemView;
    if (!view) return;
    if (view.sourceChanged) context.requestRefresh();
    else
      browser.openRawViewer(view.item, { ...rawScope, step: view.step }, context.clearOnAuthDenied);
  }

  return {
    snapshot,
    activeBrowser: context.activeBrowser,
    steps: timeline.steps,
    requestState: context.requestState,
    selection: context.selection,
    selectedStepNumber: context.selectedStepNumber,
    selectedStepIndex: context.selectedStepIndex,
    selectedStepRow: context.selectedStepRow,
    lastStepRow: context.lastStepRow,
    explicitAgentId: scope.explicitAgentId,
    defaultAgentId: scope.defaultAgentId,
    selectedEpochId: scope.selectedEpochId,
    isCodex: context.isCodex,
    showTurns: context.showTurns,
    showDurationOverlay: timeline.showDurationOverlay,
    desktopMaximized: timeline.desktopMaximized,
    timelineViewportBox: timeline.timelineViewportBox,
    openCategoryIds: browser.openCategoryIds,
    expandedItemId: browser.expandedItemId,
    toolSearchQuery: browser.toolSearchQuery,
    toolSortOrder: browser.toolSortOrder,
    toolExtraCount: browser.toolExtraCount,
    rawItemView: browser.rawItemView,
    itemPreviews: browser.itemPreviews,
    tooltip: timeline.tooltip,
    timelineScrollRef: timeline.timelineScrollRef,
    timelineWrapperRef: timeline.timelineWrapperRef,
    changeAgent: scope.changeAgent,
    selectEpoch: scope.selectEpoch,
    requestRefresh: context.requestRefresh,
    retryMainError: context.retryMainError,
    retryStepBrowser: context.retryStepBrowser,
    loadAllOlderSteps,
    toggleDurationOverlay: timeline.toggleDurationOverlay,
    selectStep,
    handleTimelineKeyDown,
    showTimelineTooltip: timeline.showTimelineTooltip,
    clearTimelineTooltip: timeline.clearTimelineTooltip,
    toggleCategory,
    toggleItem,
    setToolSearchQuery: browser.setToolSearchQuery,
    toggleToolSortOrder: browser.toggleToolSortOrder,
    loadMoreTools: () => browser.loadMoreTools(DEFAULT_TOOL_PAGE_SIZE),
    retryItemPreview,
    openRawViewer,
    closeRawViewer,
    retryRawItem,
  };
}
