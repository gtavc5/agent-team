import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent, MouseEvent } from "react";
import type {
  SessionContextBrowser,
  SessionContextBrowserItem,
  SessionContextCategoryGroup,
  SessionContextResponse,
  SessionContextStep,
} from "../../../../shared/session-context";
import type { AgentInfo } from "../../domain/client";
import { copyText } from "../../ui/clipboard";
import { useMedia } from "../../ui/useMedia";
import { PHONE } from "../../ui/viewportFacts";
import {
  errorMessageOf,
  INITIAL_REQUEST_STATE,
  MIN_STEP_COLUMN_WIDTH,
  scrollTimelineTo,
  stepTrackX,
  type RawItemViewState,
  type RevealOwner,
  type SessionContextRequestState,
  type StepSelectionState,
  type TimelineTooltipState,
} from "./helpers";
import {
  abortAndClearController,
  areStepsOutOfRange,
  extractSessionIdentity,
  fetchSessionContextItemBody,
  fetchSessionContextSnapshot,
  hasSessionKeyMismatch,
  isCodexUsageOnlySnapshot,
  replaceAbortController,
  validateSnapshotConsistency,
  type SessionIdentity,
} from "./protocol";

export interface UseSessionContextControllerOptions {
  workspaceId: string;
  connected: boolean;
  agents: readonly AgentInfo[];
  maximized: boolean;
}

export function useSessionContextController({
  workspaceId,
  connected,
  agents,
  maximized,
}: UseSessionContextControllerOptions) {
  const [selectedAgentChoice, setSelectedAgentChoice] = useState<string | null>(null);
  const [previousConnectionState, setPreviousConnectionState] = useState({
    connected,
    agents,
    reloadTick: 0,
  });

  const isSelectionStale =
    selectedAgentChoice !== null && !agents.some((agent) => agent.id === selectedAgentChoice);
  const defaultAgentId = agents.find((agent) => agent.isDefault)?.id ?? agents[0]?.id ?? null;
  const inspectedAgentId = isSelectionStale
    ? defaultAgentId
    : (selectedAgentChoice ?? defaultAgentId);

  if (
    previousConnectionState.connected !== connected ||
    previousConnectionState.agents !== agents
  ) {
    const previousAgent =
      inspectedAgentId !== null
        ? previousConnectionState.agents.find((agent) => agent.id === inspectedAgentId)
        : undefined;
    const currentAgent =
      inspectedAgentId !== null ? agents.find((agent) => agent.id === inspectedAgentId) : undefined;
    const shouldReload =
      connected &&
      (!previousConnectionState.connected ||
        Boolean(previousAgent?.busy && currentAgent && !currentAgent.busy));
    setPreviousConnectionState({
      connected,
      agents,
      reloadTick: previousConnectionState.reloadTick + (shouldReload ? 1 : 0),
    });
  }
  if (isSelectionStale) setSelectedAgentChoice(null);

  const explicitAgentId = isSelectionStale ? null : selectedAgentChoice;
  const explicitAgentIdRef = useRef<string | null>(null);
  explicitAgentIdRef.current = explicitAgentId;

  const [snapshot, setSnapshot] = useState<SessionContextResponse | null>(null);
  const [browserSnapshot, setBrowserSnapshot] = useState<SessionContextBrowser | null>(null);
  const [requestState, setRequestState] =
    useState<SessionContextRequestState>(INITIAL_REQUEST_STATE);
  const patchRequestState = (patch: Partial<SessionContextRequestState>) =>
    setRequestState((previous) => ({ ...previous, ...patch }));

  const [selection, setSelection] = useState<StepSelectionState>({
    step: null,
    turn: null,
    originStep: null,
  });
  const [showDurationOverlay, setShowDurationOverlay] = useState(true);
  const [expandedItemId, setExpandedItemId] = useState<string | null>(null);
  const [openCategoryIds, setOpenCategoryIds] = useState<string[]>(["tool"]);
  const [toolSearchQuery, setToolSearchQuery] = useState("");
  const [toolSortOrder, setToolSortOrder] = useState<"size" | "time">("size");
  const [rawItemView, setRawItemView] = useState<RawItemViewState | null>(null);
  const [copiedRawItem, setCopiedRawItem] = useState(false);
  const [tooltip, setTooltip] = useState<TimelineTooltipState | null>(null);

  const failedOlderTargetRef = useRef<number | null>(null);
  const failedOlderOwnerRef = useRef<RevealOwner | null>(null);
  const timelineScrollRef = useRef<HTMLDivElement>(null);
  const timelineWrapperRef = useRef<HTMLDivElement>(null);
  const isPhone = useMedia(PHONE);
  const desktopMaximized = maximized && !isPhone;
  const [timelineViewportBox, setTimelineViewportBox] = useState({
    scrollWidth: 0,
    wrapperHeight: 0,
  });

  const browserSnapshotCacheRef = useRef(new Map<number, SessionContextBrowser>());
  const workingBrowserSessionRef = useRef<SessionIdentity | null>(null);
  const lastResolvedAgentIdRef = useRef<string | null>(null);
  const lastExecutedRequestRef = useRef({
    workspaceId: "",
    refreshTick: -1,
    reloadTick: -1,
    epochId: "current",
  });
  const snapshotGenerationRef = useRef(0);
  const previousScopeKeyRef = useRef<string | null>(null);
  const stepRequestSeqRef = useRef(0);
  const stepAbortRef = useRef<AbortController | null>(null);
  const olderAbortRef = useRef<AbortController | null>(null);
  const olderRequestSeqRef = useRef(0);
  const revealOwnerRef = useRef<RevealOwner | null>(null);
  const rawItemAbortRef = useRef<AbortController | null>(null);
  const copyFeedbackTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const pendingOlderScrollRef = useRef<{ left: number; width: number } | null>(null);
  const pendingRevealStepRef = useRef<number | null>(null);
  const latestStepsRef = useRef<readonly SessionContextStep[]>([]);
  const timelineInitialScrollDoneRef = useRef(false);

  const buildContextUrl = useCallback(
    (params: readonly (readonly [string, string])[], isItemEndpoint = false) => {
      const queryString = params
        .map(([key, value]) => `${key}=${encodeURIComponent(value)}`)
        .join("&");
      const basePath = `api/workspaces/${encodeURIComponent(workspaceId)}/context${isItemEndpoint ? "/item" : ""}`;
      return queryString ? `${basePath}?${queryString}` : basePath;
    },
    [workspaceId],
  );

  const requestedAgentId = explicitAgentId ?? defaultAgentId;
  const epochScope = `${workspaceId}:${requestedAgentId ?? ""}`;
  const [epochChoice, setEpochChoice] = useState({ scope: "", id: "current" });
  const selectedEpochId = epochChoice.scope === epochScope ? epochChoice.id : "current";
  const epochQueryParams: readonly (readonly [string, string])[] =
    selectedEpochId === "current" ? [] : [["epochId", selectedEpochId]];

  function changeAgent(nextAgentId: string) {
    setSelectedAgentChoice(nextAgentId);
    setEpochChoice({ scope: `${workspaceId}:${nextAgentId}`, id: "current" });
  }

  function selectEpoch(nextEpochId: string) {
    setEpochChoice({ scope: epochScope, id: nextEpochId });
  }

  const resolvedAgentId =
    explicitAgentId ??
    (snapshot?.selectedAgentId && agents.some((agent) => agent.id === snapshot.selectedAgentId)
      ? snapshot.selectedAgentId
      : defaultAgentId);
  const agentQueryParams: readonly (readonly [string, string])[] = resolvedAgentId
    ? [["agentId", resolvedAgentId]]
    : [];
  const scopedRequestParams: readonly (readonly [string, string])[] = [
    ...agentQueryParams,
    ...epochQueryParams,
  ];

  function abortSecondaryRequests() {
    abortAndClearController(olderAbortRef);
    abortAndClearController(stepAbortRef);
    abortAndClearController(rawItemAbortRef);
  }

  function clearOlderFailure() {
    failedOlderTargetRef.current = null;
    failedOlderOwnerRef.current = null;
    patchRequestState({
      failedOlderTarget: null,
      olderError: null,
      olderSourceChanged: false,
    });
  }

  function resetPendingSecondaryState() {
    clearOlderFailure();
    patchRequestState({
      loadingOlder: false,
      loadingStepBrowser: false,
      stepBrowserError: null,
      stepBrowserSourceChanged: false,
    });
    pendingOlderScrollRef.current = null;
    pendingRevealStepRef.current = null;
  }

  useEffect(() => {
    const lastExecuted = lastExecutedRequestRef.current;
    if (lastExecuted.workspaceId !== workspaceId) {
      lastResolvedAgentIdRef.current = null;
    }
    // Agents list emptied and restored to the already-loaded default: keep the
    // current snapshot (and any raw viewer) instead of resetting and refetching.
    if (
      explicitAgentIdRef.current === null &&
      requestedAgentId !== null &&
      requestedAgentId === lastResolvedAgentIdRef.current &&
      lastExecuted.workspaceId === workspaceId &&
      lastExecuted.refreshTick === requestState.refreshTick &&
      lastExecuted.reloadTick === previousConnectionState.reloadTick &&
      lastExecuted.epochId === selectedEpochId
    ) {
      return;
    }
    lastExecutedRequestRef.current = {
      workspaceId,
      refreshTick: requestState.refreshTick,
      reloadTick: previousConnectionState.reloadTick,
      epochId: selectedEpochId,
    };

    const generation = ++snapshotGenerationRef.current;
    const abortController = new AbortController();
    abortSecondaryRequests();
    setRawItemView((previous) => (previous?.loading ? null : previous));
    stepRequestSeqRef.current += 1;

    const scopeKey = `${workspaceId}:${requestedAgentId ?? ""}:${selectedEpochId}`;
    if (previousScopeKeyRef.current !== null && previousScopeKeyRef.current !== scopeKey) {
      setSnapshot(null);
      setBrowserSnapshot(null);
      workingBrowserSessionRef.current = null;
      setRawItemView(null);
      browserSnapshotCacheRef.current.clear();
      timelineInitialScrollDoneRef.current = false;
    }
    previousScopeKeyRef.current = scopeKey;
    patchRequestState({ loading: true, snapshotError: null });
    resetPendingSecondaryState();

    void (async () => {
      try {
        const url = buildContextUrl([
          ...(requestedAgentId ? ([["agentId", requestedAgentId]] as const) : []),
          ...(selectedEpochId === "current" ? [] : ([["epochId", selectedEpochId]] as const)),
        ]);
        const body = await fetchSessionContextSnapshot(url, abortController.signal);
        if (generation !== snapshotGenerationRef.current || abortController.signal.aborted) return;

        const consistencyError = validateSnapshotConsistency(
          body,
          workingBrowserSessionRef.current,
        );
        if (consistencyError) throw new Error(consistencyError);

        lastResolvedAgentIdRef.current = body.selectedAgentId ?? requestedAgentId;
        browserSnapshotCacheRef.current.clear();
        stepRequestSeqRef.current += 1;
        olderRequestSeqRef.current += 1;
        abortSecondaryRequests();
        revealOwnerRef.current = null;
        resetPendingSecondaryState();
        timelineInitialScrollDoneRef.current = false;
        setSnapshot(body);
        setBrowserSnapshot(body.browser);
        workingBrowserSessionRef.current = body.browser ? extractSessionIdentity(body) : null;
        if (body.browser) {
          browserSnapshotCacheRef.current.set(body.browser.step, body.browser);
        }
        const initialStep = body.browser?.step ?? body.timeline.steps.at(-1)?.step ?? null;
        setSelection({ step: initialStep, turn: null, originStep: null });
        setExpandedItemId(null);
        setRawItemView(null);
        setToolSearchQuery("");
        const initialOpenCategories = body.browser?.categories.some(
          (category) => category.id === "tool",
        )
          ? ["tool"]
          : body.browser?.categories[0]
            ? [body.browser.categories[0].id]
            : [];
        setOpenCategoryIds(initialOpenCategories);
      } catch (error) {
        if (generation === snapshotGenerationRef.current && !abortController.signal.aborted) {
          if (selectedEpochId !== "current" && errorMessageOf(error) === "HTTP 404") {
            // Another tab can evict a listed epoch. Return to Current so Retry
            // and the epoch picker cannot strand the panel on the stale ID.
            setEpochChoice({
              scope: `${workspaceId}:${requestedAgentId ?? ""}`,
              id: "current",
            });
          } else {
            patchRequestState({ snapshotError: errorMessageOf(error) });
          }
        }
      } finally {
        if (generation === snapshotGenerationRef.current && !abortController.signal.aborted) {
          patchRequestState({ loading: false });
        }
      }
    })();

    return () => {
      abortController.abort();
      abortSecondaryRequests();
    };
  }, [
    workspaceId,
    requestedAgentId,
    selectedEpochId,
    requestState.refreshTick,
    previousConnectionState.reloadTick,
    buildContextUrl,
  ]);

  const requestRefresh = () =>
    setRequestState((previous) => ({ ...previous, refreshTick: previous.refreshTick + 1 }));

  const steps = useMemo(() => snapshot?.timeline.steps ?? [], [snapshot?.timeline.steps]);
  latestStepsRef.current = steps;

  useLayoutEffect(() => {
    const scrollContainer = timelineScrollRef.current;
    if (!scrollContainer) return;
    if (snapshot && !timelineInitialScrollDoneRef.current) {
      timelineInitialScrollDoneRef.current = true;
      scrollContainer.scrollLeft = scrollContainer.scrollWidth;
      return;
    }
    const targetRevealStep = pendingRevealStepRef.current;
    if (targetRevealStep !== null) {
      const stepIndex = steps.findIndex((step) => step.step === targetRevealStep);
      if (stepIndex >= 0) {
        pendingRevealStepRef.current = null;
        pendingOlderScrollRef.current = null;
        const targetLeft = Math.max(
          0,
          stepTrackX(stepIndex, steps.length, scrollContainer.clientWidth) -
            scrollContainer.clientWidth / 2,
        );
        scrollTimelineTo(scrollContainer, targetLeft);
        return;
      }
    }
    const savedScroll = pendingOlderScrollRef.current;
    if (savedScroll) {
      scrollContainer.scrollLeft =
        savedScroll.left + (scrollContainer.scrollWidth - savedScroll.width);
      pendingOlderScrollRef.current = null;
    }
  }, [steps, snapshot]);

  useEffect(() => {
    const scrollContainer = timelineScrollRef.current;
    if (!scrollContainer) return;
    const handleWheel = (event: WheelEvent) => {
      if (scrollContainer.scrollWidth <= scrollContainer.clientWidth) return;
      if (Math.abs(event.deltaY) > Math.abs(event.deltaX)) {
        scrollContainer.scrollLeft += event.deltaY;
        event.preventDefault();
      }
    };
    scrollContainer.addEventListener("wheel", handleWheel, { passive: false });
    return () => scrollContainer.removeEventListener("wheel", handleWheel);
  }, [snapshot]);

  useEffect(
    () => () => {
      clearTimeout(copyFeedbackTimerRef.current);
      abortSecondaryRequests();
    },
    [],
  );

  useLayoutEffect(() => {
    const scrollContainer = timelineScrollRef.current;
    const wrapper = desktopMaximized ? timelineWrapperRef.current : null;
    if (!scrollContainer && !wrapper) return;
    const measure = () => {
      const scrollWidth = scrollContainer ? Math.round(scrollContainer.clientWidth) : 0;
      const wrapperHeight = wrapper ? Math.round(wrapper.clientHeight) : 0;
      setTimelineViewportBox((previous) =>
        previous.scrollWidth === scrollWidth && previous.wrapperHeight === wrapperHeight
          ? previous
          : { scrollWidth, wrapperHeight },
      );
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    if (scrollContainer) observer.observe(scrollContainer);
    if (wrapper) observer.observe(wrapper);
    return () => observer.disconnect();
  }, [snapshot, desktopMaximized]);

  const lastStepRow = steps.at(-1) ?? null;
  const selectedStepNumber = selection.step ?? browserSnapshot?.step ?? lastStepRow?.step ?? null;
  const selectedStepIndex = steps.findIndex((step) => step.step === selectedStepNumber);
  const selectedStepRow: SessionContextStep | null =
    selectedStepIndex >= 0 ? steps[selectedStepIndex] : lastStepRow;
  const isCodex =
    snapshot?.sourceKind === "codex" || snapshot?.sourceKind === "codex-usage-fallback";
  const showTurns = snapshot?.status !== "fallback";
  const activeBrowser = browserSnapshot ?? snapshot?.browser ?? null;

  function scrollStepIntoView(stepNumber: number) {
    const scrollContainer = timelineScrollRef.current;
    const currentSteps = latestStepsRef.current;
    if (!scrollContainer || currentSteps.length === 0) return;
    const stepIndex = currentSteps.findIndex((step) => step.step === stepNumber);
    if (stepIndex < 0) return;
    const stepX = stepTrackX(stepIndex, currentSteps.length, scrollContainer.clientWidth);
    const totalTrackWidth = Math.max(
      scrollContainer.clientWidth || 600,
      currentSteps.length * MIN_STEP_COLUMN_WIDTH + 8,
    );
    const columnWidth = (totalTrackWidth - 8) / currentSteps.length;
    if (
      stepX < scrollContainer.scrollLeft ||
      stepX + columnWidth > scrollContainer.scrollLeft + scrollContainer.clientWidth
    ) {
      scrollTimelineTo(scrollContainer, Math.max(0, stepX - scrollContainer.clientWidth / 2));
    }
  }

  function cancelPendingOlderReveal(owner?: RevealOwner) {
    if (
      owner === undefined ||
      (failedOlderTargetRef.current !== null && failedOlderOwnerRef.current === owner)
    ) {
      clearOlderFailure();
    }
    if (owner !== undefined && revealOwnerRef.current !== owner) return;
    pendingRevealStepRef.current = null;
    if (revealOwnerRef.current !== null) {
      abortAndClearController(olderAbortRef);
      revealOwnerRef.current = null;
      olderRequestSeqRef.current += 1;
      patchRequestState({ loadingOlder: false });
    }
  }

  function loadOlderSteps(targetStep?: number, owner: RevealOwner = "item") {
    const timeline = snapshot?.timeline;
    if (!timeline?.hasOlder || timeline.nextBeforeStep === null) return;
    if (targetStep === undefined && requestState.loadingOlder) return;

    const expectedSourceKind = snapshot?.sourceKind;
    const expectedSessionKey = snapshot?.sessionKey;
    const expectedFirstStep = timeline.steps[0]?.step ?? timeline.loadedRange?.firstStep ?? null;
    const expectedLastStep = timeline.steps.at(-1)?.step ?? timeline.loadedRange?.lastStep ?? null;
    clearOlderFailure();

    const generation = snapshotGenerationRef.current;
    const requestId = ++olderRequestSeqRef.current;
    revealOwnerRef.current = targetStep !== undefined ? owner : null;
    const abortController = replaceAbortController(olderAbortRef);
    const isCurrentRequest = () =>
      generation === snapshotGenerationRef.current &&
      requestId === olderRequestSeqRef.current &&
      !abortController.signal.aborted;

    pendingOlderScrollRef.current = null;
    if (targetStep !== undefined) pendingRevealStepRef.current = targetStep;
    patchRequestState({ loadingOlder: true });

    void (async () => {
      try {
        let cursorBeforeStep: number | null = timeline.nextBeforeStep;
        let hasMoreOlder = timeline.hasOlder;
        const collectedSteps: SessionContextStep[] = [];
        let latestTimeline = timeline;
        let maxObservedTotalSteps = Math.max(timeline.totalSteps, expectedLastStep ?? 0);

        while (hasMoreOlder && cursorBeforeStep !== null) {
          const pageLimit =
            targetStep !== undefined
              ? Math.min(200, Math.max(60, cursorBeforeStep - targetStep))
              : 60;
          const url = buildContextUrl([
            ...scopedRequestParams,
            ["beforeStep", String(cursorBeforeStep)],
            ["limit", String(pageLimit)],
          ]);
          const body = await fetchSessionContextSnapshot(url, abortController.signal);
          if (!isCurrentRequest()) return;

          const requestedCursor = cursorBeforeStep;
          const pageSteps = body.timeline.steps;
          const sourceChanged = [
            body.sourceKind !== expectedSourceKind,
            body.status === "unavailable",
            hasSessionKeyMismatch(expectedSessionKey, body.sessionKey),
            body.timeline.totalSteps < maxObservedTotalSteps,
            body.timeline.totalSteps > 0 && pageSteps.length === 0,
            expectedFirstStep !== null && pageSteps.some((step) => step.step >= expectedFirstStep),
            pageSteps.some((step) => step.step >= requestedCursor),
            areStepsOutOfRange(pageSteps, body.timeline.totalSteps),
          ].some(Boolean);

          if (sourceChanged) {
            pendingOlderScrollRef.current = null;
            pendingRevealStepRef.current = null;
            clearOlderFailure();
            patchRequestState({
              olderSourceChanged: true,
              olderError: "Session source changed — refresh to reload",
            });
            return;
          }

          collectedSteps.unshift(...pageSteps);
          latestTimeline = body.timeline;
          maxObservedTotalSteps = Math.max(maxObservedTotalSteps, body.timeline.totalSteps);
          hasMoreOlder = body.timeline.hasOlder;
          cursorBeforeStep = body.timeline.nextBeforeStep;
          if (cursorBeforeStep === null || cursorBeforeStep >= requestedCursor) break;
          if (
            targetStep === undefined ||
            pageSteps.some((step) => step.step <= targetStep) ||
            pageSteps.length === 0
          ) {
            break;
          }
        }

        if (!isCurrentRequest()) return;
        // Capture scroll just before prepending to preserve in-flight user scrolling.
        if (targetStep === undefined && pendingRevealStepRef.current === null) {
          const scrollContainer = timelineScrollRef.current;
          pendingOlderScrollRef.current = scrollContainer
            ? { left: scrollContainer.scrollLeft, width: scrollContainer.scrollWidth }
            : null;
        }
        setSnapshot((previous) => {
          if (!previous) return previous;
          const existingStepNumbers = new Set(previous.timeline.steps.map((step) => step.step));
          const mergedSteps = [
            ...collectedSteps.filter((step) => !existingStepNumbers.has(step.step)),
            ...previous.timeline.steps,
          ];
          const loadedRange = mergedSteps.length
            ? { firstStep: mergedSteps[0].step, lastStep: mergedSteps.at(-1)!.step }
            : null;
          return {
            ...previous,
            timeline: { ...latestTimeline, steps: mergedSteps, loadedRange },
          };
        });
      } catch (error) {
        if (isCurrentRequest()) {
          pendingOlderScrollRef.current = null;
          pendingRevealStepRef.current = null;
          failedOlderTargetRef.current = targetStep ?? null;
          failedOlderOwnerRef.current = targetStep !== undefined ? owner : null;
          patchRequestState({
            failedOlderTarget: targetStep ?? null,
            olderError: errorMessageOf(error),
          });
        }
      } finally {
        if (isCurrentRequest()) {
          revealOwnerRef.current = null;
          patchRequestState({ loadingOlder: false });
        }
      }
    })();
  }

  function revealStepOnTimeline(stepNumber: number, owner: RevealOwner) {
    if (steps.some((step) => step.step === stepNumber)) {
      scrollStepIntoView(stepNumber);
    } else if (snapshot?.timeline.hasOlder) {
      if (owner === "item" && olderAbortRef.current !== null && revealOwnerRef.current === "step") {
        return;
      }
      loadOlderSteps(stepNumber, owner);
    }
  }

  function selectStep(stepNumber: number, turnBand: number | null = null) {
    const requestId = ++stepRequestSeqRef.current;
    abortAndClearController(stepAbortRef);
    setSelection({ step: stepNumber, turn: turnBand, originStep: null });
    abortAndClearController(rawItemAbortRef);
    setRawItemView(null);
    setTooltip(null);
    patchRequestState({ stepBrowserSourceChanged: false });
    cancelPendingOlderReveal();
    revealStepOnTimeline(stepNumber, "step");

    if (snapshot && (snapshot.status === "fallback" || isCodexUsageOnlySnapshot(snapshot))) {
      setBrowserSnapshot(null);
      patchRequestState({ loadingStepBrowser: false, stepBrowserError: null });
      return;
    }

    const cachedBrowser = browserSnapshotCacheRef.current.get(stepNumber);
    if (cachedBrowser) {
      setExpandedItemId(null);
      if (workingBrowserSessionRef.current === null && snapshot) {
        workingBrowserSessionRef.current = extractSessionIdentity(snapshot);
      }
      setBrowserSnapshot(cachedBrowser);
      patchRequestState({ loadingStepBrowser: false, stepBrowserError: null });
      return;
    }

    const generation = snapshotGenerationRef.current;
    const expectedSourceKind = snapshot?.sourceKind;
    const expectedSessionKey = snapshot?.sessionKey;
    const abortController = replaceAbortController(stepAbortRef);
    patchRequestState({ loadingStepBrowser: true, stepBrowserError: null });

    void (async () => {
      try {
        const url = buildContextUrl([
          ...scopedRequestParams,
          ["step", String(stepNumber)],
          ["browserOnly", "1"],
        ]);
        const body = await fetchSessionContextSnapshot(url, abortController.signal);
        if (
          generation !== snapshotGenerationRef.current ||
          requestId !== stepRequestSeqRef.current ||
          abortController.signal.aborted
        ) {
          return;
        }
        if (
          (expectedSourceKind && body.sourceKind !== expectedSourceKind) ||
          hasSessionKeyMismatch(expectedSessionKey, body.sessionKey)
        ) {
          patchRequestState({
            stepBrowserSourceChanged: true,
            stepBrowserError: "Session source changed — refresh to reload",
          });
          return;
        }
        const consistencyError = validateSnapshotConsistency(body, null, stepNumber);
        if (consistencyError) throw new Error(consistencyError);
        const fetchedBrowser = body.browser;
        if (!fetchedBrowser) return;

        browserSnapshotCacheRef.current.set(stepNumber, fetchedBrowser);
        abortAndClearController(rawItemAbortRef);
        setRawItemView(null);
        cancelPendingOlderReveal("item");
        setSelection((previous) => ({ ...previous, originStep: null }));
        setExpandedItemId(null);
        workingBrowserSessionRef.current = extractSessionIdentity(body);
        setBrowserSnapshot(fetchedBrowser);
        if (latestStepsRef.current.some((step) => step.step === stepNumber)) {
          scrollStepIntoView(stepNumber);
        }
      } catch (error) {
        if (
          generation !== snapshotGenerationRef.current ||
          requestId !== stepRequestSeqRef.current ||
          abortController.signal.aborted
        ) {
          return;
        }
        if (errorMessageOf(error) === "STEP_OUT_OF_RANGE") {
          patchRequestState({
            stepBrowserSourceChanged: true,
            stepBrowserError: "Step is no longer in this session — refresh to reload",
          });
        } else {
          patchRequestState({ stepBrowserError: errorMessageOf(error) });
        }
      } finally {
        if (
          generation === snapshotGenerationRef.current &&
          requestId === stepRequestSeqRef.current
        ) {
          patchRequestState({ loadingStepBrowser: false });
        }
      }
    })();
  }

  function toggleItem(item: SessionContextBrowserItem) {
    cancelPendingOlderReveal("item");
    if (expandedItemId === item.id) {
      setExpandedItemId(null);
      if (selection.originStep === item.step) {
        setSelection((previous) => ({ ...previous, originStep: null }));
      }
      return;
    }
    setExpandedItemId(item.id);
    setOpenCategoryIds((previous) =>
      previous.includes(item.category) ? previous : [...previous, item.category],
    );
    setSelection((previous) => ({ ...previous, originStep: item.step }));
    revealStepOnTimeline(item.step, "item");
  }

  function toggleCategory(group: SessionContextCategoryGroup) {
    const isOpen = openCategoryIds.includes(group.id);
    if (isOpen && expandedItemId && group.items.some((item) => item.id === expandedItemId)) {
      cancelPendingOlderReveal("item");
      setExpandedItemId(null);
      setSelection((previous) => ({ ...previous, originStep: null }));
    }
    setOpenCategoryIds((previous) =>
      isOpen ? previous.filter((categoryId) => categoryId !== group.id) : [...previous, group.id],
    );
  }

  function openRawViewer(item: SessionContextBrowserItem, stepOverride?: number) {
    const abortController = replaceAbortController(rawItemAbortRef);
    const generation = snapshotGenerationRef.current;
    const expectedSessionKey = snapshot?.sessionKey;
    const targetStep = stepOverride ?? browserSnapshot?.step ?? selectedStepNumber ?? item.step;
    setCopiedRawItem(false);
    setRawItemView({
      item,
      step: targetStep,
      body: null,
      loading: true,
      error: null,
      sourceChanged: false,
    });

    const patchRawView = (patch: Partial<RawItemViewState>) =>
      setRawItemView((previous) =>
        previous && previous.item.id === item.id ? { ...previous, ...patch } : previous,
      );
    const failRawView = (error: string, sourceChanged: boolean) =>
      patchRawView({ body: null, loading: false, error, sourceChanged });

    void (async () => {
      try {
        const url = buildContextUrl(
          [...scopedRequestParams, ["itemId", item.id], ["step", String(targetStep)]],
          true,
        );
        const body = await fetchSessionContextItemBody(url, abortController.signal);
        if (generation !== snapshotGenerationRef.current || abortController.signal.aborted) return;
        if (
          body.itemId !== item.id ||
          (body.source === "codex-rollout") !== isCodex ||
          (isCodex && (body.category !== item.category || body.step !== item.step))
        ) {
          throw new Error("Item response mismatch");
        }
        if (hasSessionKeyMismatch(expectedSessionKey, body.sessionKey)) {
          failRawView("Session source changed — refresh to reload", true);
          return;
        }
        patchRawView({ body, loading: false, error: null, sourceChanged: false });
      } catch (error) {
        if (generation !== snapshotGenerationRef.current || abortController.signal.aborted) return;
        if (errorMessageOf(error) === "STEP_OUT_OF_RANGE") {
          failRawView("Step is no longer in this session — refresh to reload", true);
        } else {
          failRawView(errorMessageOf(error), false);
        }
      }
    })();
  }

  function copyRawItem() {
    if (!rawItemView?.body) return;
    void copyText(rawItemView.body.content).then((copied) => {
      if (!copied) return;
      setCopiedRawItem(true);
      clearTimeout(copyFeedbackTimerRef.current);
      copyFeedbackTimerRef.current = setTimeout(() => setCopiedRawItem(false), 1200);
    });
  }

  function closeRawViewer() {
    abortAndClearController(rawItemAbortRef);
    setRawItemView(null);
  }

  function retryRawItem() {
    if (!rawItemView) return;
    if (rawItemView.sourceChanged) requestRefresh();
    else openRawViewer(rawItemView.item, rawItemView.step);
  }

  function showTimelineTooltip(step: SessionContextStep, event: MouseEvent<SVGRectElement>) {
    const wrapper = timelineWrapperRef.current;
    if (!wrapper) return;
    const wrapperRect = wrapper.getBoundingClientRect();
    const targetRect = event.currentTarget.getBoundingClientRect();
    const left = Math.min(
      Math.max(48, targetRect.left - wrapperRect.left + targetRect.width / 2 - 95),
      Math.max(48, wrapperRect.width - 196),
    );
    setTooltip({ step: step.step, left });
  }

  function clearTimelineTooltip() {
    setTooltip(null);
  }

  function handleTimelineKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (!steps.length) return;
    const currentIndex = selectedStepIndex >= 0 ? selectedStepIndex : steps.length - 1;
    const delta = event.key === "ArrowLeft" ? -1 : event.key === "ArrowRight" ? 1 : null;
    const nextIndex =
      delta !== null
        ? currentIndex + delta
        : event.key === "Home"
          ? 0
          : event.key === "End"
            ? steps.length - 1
            : null;
    if (nextIndex === null) return;
    event.preventDefault();
    const targetStep = steps[Math.max(0, Math.min(steps.length - 1, nextIndex))];
    if (targetStep) selectStep(targetStep.step);
  }

  function loadAllOlderSteps() {
    pendingRevealStepRef.current = null;
    loadOlderSteps(undefined);
  }

  function toggleDurationOverlay() {
    setShowDurationOverlay((previous) => !previous);
  }

  function toggleToolSortOrder() {
    setToolSortOrder((previous) => (previous === "size" ? "time" : "size"));
  }

  function retryMainError() {
    if (requestState.olderSourceChanged) {
      requestRefresh();
    } else if (requestState.olderError) {
      loadOlderSteps(
        requestState.failedOlderTarget ?? undefined,
        failedOlderOwnerRef.current ?? "item",
      );
    } else {
      requestRefresh();
    }
  }

  function retryStepBrowser() {
    if (requestState.stepBrowserSourceChanged) {
      requestRefresh();
    } else if (selectedStepNumber !== null) {
      selectStep(selectedStepNumber, selection.turn);
    }
  }

  return {
    snapshot,
    activeBrowser,
    steps,
    requestState,
    selection,
    selectedStepNumber,
    selectedStepIndex,
    selectedStepRow,
    lastStepRow,
    explicitAgentId,
    defaultAgentId,
    selectedEpochId,
    isCodex,
    showTurns,
    showDurationOverlay,
    desktopMaximized,
    timelineViewportBox,
    openCategoryIds,
    expandedItemId,
    toolSearchQuery,
    toolSortOrder,
    rawItemView,
    copiedRawItem,
    tooltip,
    timelineScrollRef,
    timelineWrapperRef,
    changeAgent,
    selectEpoch,
    requestRefresh,
    retryMainError,
    retryStepBrowser,
    loadAllOlderSteps,
    toggleDurationOverlay,
    selectStep,
    handleTimelineKeyDown,
    showTimelineTooltip,
    clearTimelineTooltip,
    toggleCategory,
    toggleItem,
    setToolSearchQuery,
    toggleToolSortOrder,
    openRawViewer,
    closeRawViewer,
    copyRawItem,
    retryRawItem,
  };
}
