import { useEffect, useEffectEvent, useLayoutEffect, useRef } from "react";
import type { AgentInfo } from "../domain/client";
import { usePanelT } from "../ui/i18n/panels";
import { AgentAvatar } from "../workspace/avatar";
import { SegmentedControl } from "../ui/SegmentedControl";
import "./SessionContext.css";
import { ContextBrowserPane } from "./session-context/ContextBrowserPane";
import { ContextTimelinePane } from "./session-context/ContextTimelinePane";
import { formatEpochLabels } from "./session-context/helpers";
import { ErrorBanner, PanelButton } from "./session-context/primitives";
import { SessionOverviewCards } from "./session-context/SessionOverviewCards";
import { useSessionContextController } from "./session-context/useSessionContextController";

export { clearSessionContextCache } from "./session-context/useContextSnapshots";

/** The webview-side runtime agent shape (mirrors the service AgentRuntimeInfo). */
export type AgentRuntimeInfo = AgentInfo;

export interface SessionContextProps {
  workspaceId: string;
  connected: boolean;
  agents: readonly AgentRuntimeInfo[];
  maximized: boolean;
  refreshToken: number;
  onLoadingChange: (loading: boolean) => void;
}

export function SessionContext({
  workspaceId,
  connected,
  agents,
  maximized,
  refreshToken,
  onLoadingChange,
}: SessionContextProps) {
  const tr = usePanelT();
  const controller = useSessionContextController({
    workspaceId,
    connected,
    agents,
    maximized,
  });
  const { snapshot, requestState } = controller;
  const refresh = useEffectEvent(controller.requestRefresh);
  const lastRefreshToken = useRef(refreshToken);
  useEffect(() => {
    if (lastRefreshToken.current === refreshToken) return;
    lastRefreshToken.current = refreshToken;
    refresh();
  }, [refreshToken]);
  useLayoutEffect(() => {
    onLoadingChange(requestState.loading);
    return () => onLoadingChange(true);
  }, [onLoadingChange, requestState.loading]);

  const agentSwitchOptions = agents.map((agent) => {
    const metadata = snapshot?.agents?.find((candidate) => candidate.id === agent.id);
    const title = metadata
      ? `${metadata.backend === "pi" ? "𝝿" : metadata.backend} / ${metadata.model}`
      : agent.model || undefined;
    return {
      value: agent.id,
      label: (
        <>
          <span aria-hidden="true">
            <AgentAvatar agent={agent} size={18} inline />
          </span>
          <span>{agent.name}</span>
        </>
      ),
      title,
    };
  });
  const selectedAgentSwitchValue =
    [controller.explicitAgentId, snapshot?.selectedAgentId].find(
      (id) => id && agentSwitchOptions.some((option) => option.value === id),
    ) ??
    controller.defaultAgentId ??
    agentSwitchOptions[0]?.value ??
    "";

  const { model, channel } = snapshot ?? {};
  const modelMetadataText =
    channel && model?.startsWith(`${channel}/`)
      ? model
      : [model, channel].filter(Boolean).join(" · ");
  const retiredEpochCount = snapshot?.epochs.filter((epoch) => !epoch.current).length ?? 0;
  const epochLabels = snapshot ? formatEpochLabels(snapshot.epochs) : [];
  const isClearHistoryCapped =
    snapshot !== null &&
    (snapshot.clearCount > snapshot.retiredSessionsLimit ||
      (snapshot.retiredSessionsLimit > 0 && retiredEpochCount >= snapshot.retiredSessionsLimit));
  const clearHistoryTitle = snapshot
    ? isClearHistoryCapped
      ? tr("ctxClearsCappedTitle", {
          clearCount: snapshot.clearCount,
          limit: snapshot.retiredSessionsLimit,
        })
      : tr("ctxClearsUncappedTitle", { clearCount: snapshot.clearCount })
    : "";
  const statusPillText = snapshot
    ? [
        snapshot.partial ? tr("ctxStatusPartial") : null,
        snapshot.status === "fallback" ? tr("ctxStatusFallback") : null,
      ]
        .filter(Boolean)
        .join(" · ")
    : "";

  const inlineErrorMessage = requestState.olderError
    ? tr("ctxLoadOlderError", { error: requestState.olderError })
    : tr("ctxLoadSnapshotError", { error: requestState.snapshotError ?? "" });
  const unavailableReason = snapshot?.statusReason ?? tr("ctxUnavailableDefault");

  return (
    <div className={`ctx-root${maximized ? " ctx-root-max" : ""}`}>
      <div className="ctx-toolbar">
        {agentSwitchOptions.length > 1 && (
          <SegmentedControl
            label={tr("ctxWorkspaceAgent")}
            value={selectedAgentSwitchValue}
            className="ctx-agents"
            options={agentSwitchOptions}
            onChange={controller.changeAgent}
          />
        )}
        <div className="ctx-details">
          {snapshot && snapshot.epochs.length > 1 && (
            <select
              className="fp-roots ctx-epoch-select"
              aria-label={tr("ctxEpochLabel")}
              title={isClearHistoryCapped ? clearHistoryTitle : tr("ctxSelectEpochTitle")}
              value={controller.selectedEpochId}
              onChange={(event) => controller.selectEpoch(event.target.value)}
            >
              {snapshot.epochs.map((epoch, index) => (
                <option key={epoch.id} value={epoch.id}>
                  {epochLabels[index]}
                </option>
              ))}
            </select>
          )}
          {snapshot && snapshot.clearCount > 0 && (
            <span
              className="ctx-toolbar-meta ctx-clear-count"
              aria-label={clearHistoryTitle}
              title={clearHistoryTitle}
            >
              {tr("ctxClearedCount", { count: snapshot.clearCount })}
              {isClearHistoryCapped
                ? tr("ctxClearedRecent", { limit: snapshot.retiredSessionsLimit })
                : ""}
            </span>
          )}
          {statusPillText && <span className="ctx-status-pill">{statusPillText}</span>}
          {requestState.loadingStepBrowser && (
            <span className="ctx-toolbar-meta ctx-loading-step">{tr("ctxLoadingStep")}</span>
          )}
          {modelMetadataText && (
            <span className="ctx-toolbar-meta ctx-model-meta" title={modelMetadataText}>
              {modelMetadataText}
            </span>
          )}
        </div>
      </div>
      {snapshot && (requestState.snapshotError || requestState.olderError) && (
        <ErrorBanner
          className="ctx-inline-error"
          message={inlineErrorMessage}
          actionLabel={requestState.olderSourceChanged ? tr("ctxRefresh") : tr("retry")}
          onAction={controller.retryMainError}
        />
      )}
      {snapshot?.status === "fallback" && (
        <div className="ctx-fallback-banner" role="status">
          {snapshot.statusReason ?? tr("ctxFallbackDefault")}
        </div>
      )}
      {!snapshot && requestState.loading && (
        <div className="ctx-empty" role="status">
          {tr("ctxLoading")}
        </div>
      )}
      {!snapshot && !requestState.loading && requestState.snapshotError && (
        <div className="ctx-empty">
          <p role="alert">{tr("ctxLoadSnapshotError", { error: requestState.snapshotError })}</p>
          <PanelButton onClick={controller.requestRefresh}>{tr("retry")}</PanelButton>
        </div>
      )}
      {snapshot?.status === "unavailable" && (
        <div className="ctx-empty">
          <p>{unavailableReason}</p>
        </div>
      )}
      <SessionOverviewCards snapshot={snapshot} />
      {snapshot && snapshot.status !== "unavailable" && (
        <div className="ctx-split ctx-bottom">
          <ContextTimelinePane
            steps={controller.steps}
            timeline={snapshot.timeline}
            timing={snapshot.timing}
            sourceKind={snapshot.sourceKind}
            isCodex={controller.isCodex}
            showTurns={controller.showTurns}
            showDurationOverlay={controller.showDurationOverlay}
            loadingOlder={requestState.loadingOlder}
            desktopMaximized={controller.desktopMaximized}
            timelineViewportBox={controller.timelineViewportBox}
            selection={controller.selection}
            selectedStepNumber={controller.selectedStepNumber}
            selectedStepIndex={controller.selectedStepIndex}
            selectedStepRow={controller.selectedStepRow}
            tooltip={controller.tooltip}
            timelineScrollRef={controller.timelineScrollRef}
            timelineWrapperRef={controller.timelineWrapperRef}
            onLoadAllOlder={controller.loadAllOlderSteps}
            onToggleDurationOverlay={controller.toggleDurationOverlay}
            onSelectStep={controller.selectStep}
            onTimelineKeyDown={controller.handleTimelineKeyDown}
            onShowTooltip={controller.showTimelineTooltip}
            onClearTooltip={controller.clearTimelineTooltip}
          />
          <ContextBrowserPane
            snapshot={snapshot}
            activeBrowser={controller.activeBrowser}
            steps={controller.steps}
            selectedStepRow={controller.selectedStepRow}
            lastStepRow={controller.lastStepRow}
            selectedEpochId={controller.selectedEpochId}
            showTurns={controller.showTurns}
            openCategoryIds={controller.openCategoryIds}
            expandedItemId={controller.expandedItemId}
            toolSearchQuery={controller.toolSearchQuery}
            toolSortOrder={controller.toolSortOrder}
            toolExtraCount={controller.toolExtraCount}
            rawItemView={controller.rawItemView}
            itemPreviews={controller.itemPreviews}
            stepBrowserError={requestState.stepBrowserError}
            stepBrowserSourceChanged={requestState.stepBrowserSourceChanged}
            onRetryStepBrowser={controller.retryStepBrowser}
            onSelectStep={controller.selectStep}
            onToggleCategory={controller.toggleCategory}
            onToggleItem={controller.toggleItem}
            onToolSearchChange={controller.setToolSearchQuery}
            onToggleToolSortOrder={controller.toggleToolSortOrder}
            onLoadMoreTools={controller.loadMoreTools}
            onRetryItemPreview={controller.retryItemPreview}
            onOpenRawViewer={controller.openRawViewer}
            onCloseRawViewer={controller.closeRawViewer}
            onRetryRawItem={controller.retryRawItem}
          />
        </div>
      )}
    </div>
  );
}
