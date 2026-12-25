import {
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from "react";
import type {
  SessionContextBrowser,
  SessionContextResponse,
  SessionContextStep,
} from "../../../../shared/session-context";
import {
  errorMessageOf,
  INITIAL_REQUEST_STATE,
  type RevealOwner,
  type SessionContextRequestState,
  type StepSelectionState,
} from "./helpers";
import {
  abortAndClearController,
  areStepsOutOfRange,
  extractSessionIdentity,
  fetchSessionContextSnapshot,
  hasSessionKeyMismatch,
  isCodexUsageOnlySnapshot,
  replaceAbortController,
  validateSnapshotConsistency,
  type SessionIdentity,
} from "./protocol";
import { isContextAuthDenied, type useContextBrowser } from "./useContextBrowser";
import type { useContextTimeline } from "./useContextTimeline";
import {
  sessionContextParams,
  type ContextQuery,
  type useSessionContextScope,
} from "./useSessionContextScope";

const SESSION_CONTEXT_CACHE_LIMIT = 24;
const snapshotCache = new Map<string, SessionContextResponse>();

export function contextCacheKey(
  workspaceId: string,
  agentId: string | null,
  epochId: string,
): string {
  return JSON.stringify([workspaceId, agentId ?? "", epochId]);
}

export function getCachedSessionContext(key: string): SessionContextResponse | null {
  const cached = snapshotCache.get(key) ?? null;
  if (cached) {
    snapshotCache.delete(key);
    snapshotCache.set(key, cached);
  }
  return cached;
}

function putCachedSessionContext(key: string, body: SessionContextResponse): void {
  snapshotCache.delete(key);
  snapshotCache.set(key, body);
  if (snapshotCache.size > SESSION_CONTEXT_CACHE_LIMIT) {
    const oldest = snapshotCache.keys().next().value;
    if (oldest !== undefined) snapshotCache.delete(oldest);
  }
}

export function clearSessionContextCache(): void {
  snapshotCache.clear();
}

export function clearSessionContextForWorkspace(workspaceId: string, agentId?: string): void {
  for (const key of snapshotCache.keys()) {
    try {
      const [cachedWs, cachedAgent] = JSON.parse(key) as [string, string, string];
      if (cachedWs !== workspaceId) continue;
      if (agentId !== undefined && cachedAgent !== "" && cachedAgent !== agentId) continue;
      snapshotCache.delete(key);
    } catch {
      snapshotCache.delete(key);
    }
  }
}

interface ContextSnapshotOptions {
  snapshot: SessionContextResponse | null;
  setSnapshot: Dispatch<SetStateAction<SessionContextResponse | null>>;
  scope: ReturnType<typeof useSessionContextScope>;
  timeline: ReturnType<typeof useContextTimeline>;
  browser: ReturnType<typeof useContextBrowser>;
}

export function useContextSnapshots({
  snapshot,
  setSnapshot,
  scope,
  timeline: timelineView,
  browser,
}: ContextSnapshotOptions) {
  const {
    workspaceId,
    requestedAgentId,
    explicitAgentIdRef,
    selectedEpochId,
    reloadTick,
    buildContextUrl,
    selectEpoch,
    resolveAgentId,
  } = scope;
  const { steps } = timelineView;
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
  const failedOlderTargetRef = useRef<number | null>(null);
  const failedOlderOwnerRef = useRef<RevealOwner | null>(null);
  const browserSnapshotCacheRef = useRef(new Map<number, SessionContextBrowser>());
  const workingBrowserSessionRef = useRef<SessionIdentity | null>(null);
  const lastResolvedAgentIdRef = useRef<string | null>(null);
  const lastExecutedRequestRef = useRef({
    workspaceId: "",
    requestedAgentId: null as string | null,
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
  function buildScopedUrl(params: ContextQuery, isItemEndpoint = false) {
    return buildContextUrl(
      [
        ...sessionContextParams(resolveAgentId(snapshot?.selectedAgentId), selectedEpochId),
        ...params,
      ],
      isItemEndpoint,
    );
  }

  function abortSecondaryRequests() {
    abortAndClearController(olderAbortRef);
    abortAndClearController(stepAbortRef);
    browser.abortPreviewRequest();
    browser.abortRawRequest();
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
    timelineView.clearPendingScroll();
  }

  // UI updates follow a snapshot request without making pane state an input
  // to the request effect.
  const beginSnapshotRequest = useEffectEvent((scopeKey: string) => {
    abortSecondaryRequests();
    browser.closeLoadingRawViewer();
    stepRequestSeqRef.current += 1;

    if (previousScopeKeyRef.current !== null && previousScopeKeyRef.current !== scopeKey) {
      const cached = getCachedSessionContext(scopeKey);
      setSnapshot(cached);
      setBrowserSnapshot(null);
      workingBrowserSessionRef.current = null;
      browser.closeRawViewer();
      browserSnapshotCacheRef.current.clear();
      timelineView.resetInitialScroll();
      if (cached) {
        const initialStep = cached.browser?.step ?? cached.timeline.steps.at(-1)?.step ?? null;
        setSelection({ step: initialStep, turn: null, originStep: null });
        browser.resetBrowser(cached.browser);
      }
    }
    previousScopeKeyRef.current = scopeKey;
    patchRequestState({ loading: true, snapshotError: null });
    resetPendingSecondaryState();
  });

  const commitSnapshot = useEffectEvent(
    (body: SessionContextResponse, agentId: string | null, scopeKey: string) => {
      putCachedSessionContext(scopeKey, body);
      lastResolvedAgentIdRef.current = body.selectedAgentId ?? agentId;
      browserSnapshotCacheRef.current.clear();
      stepRequestSeqRef.current += 1;
      olderRequestSeqRef.current += 1;
      abortSecondaryRequests();
      revealOwnerRef.current = null;
      resetPendingSecondaryState();
      timelineView.resetInitialScroll();
      setSnapshot(body);
      setBrowserSnapshot(body.browser);
      workingBrowserSessionRef.current = body.browser ? extractSessionIdentity(body) : null;
      if (body.browser) {
        browserSnapshotCacheRef.current.set(body.browser.step, body.browser);
      }
      const initialStep = body.browser?.step ?? body.timeline.steps.at(-1)?.step ?? null;
      setSelection({ step: initialStep, turn: null, originStep: null });
      browser.resetBrowser(body.browser);
    },
  );

  function clearOnAuthDenied(error: string) {
    clearSessionContextCache();
    abortSecondaryRequests();
    browserSnapshotCacheRef.current.clear();
    workingBrowserSessionRef.current = null;
    setSnapshot(null);
    setBrowserSnapshot(null);
    browser.resetBrowser(null);
    timelineView.resetInitialScroll();
    patchRequestState({
      loading: false,
      snapshotError: error,
      loadingOlder: false,
      olderError: null,
      olderSourceChanged: false,
      loadingStepBrowser: false,
      stepBrowserError: null,
      stepBrowserSourceChanged: false,
    });
  }

  const abortSnapshotChildren = useEffectEvent(abortSecondaryRequests);
  const denySnapshotAccess = useEffectEvent(clearOnAuthDenied);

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
      requestedAgentId === lastExecuted.requestedAgentId &&
      lastExecuted.workspaceId === workspaceId &&
      lastExecuted.refreshTick === requestState.refreshTick &&
      lastExecuted.reloadTick === reloadTick &&
      lastExecuted.epochId === selectedEpochId
    ) {
      return;
    }
    lastExecutedRequestRef.current = {
      workspaceId,
      requestedAgentId,
      refreshTick: requestState.refreshTick,
      reloadTick: reloadTick,
      epochId: selectedEpochId,
    };

    const generation = ++snapshotGenerationRef.current;
    const abortController = new AbortController();
    const scopeKey = contextCacheKey(workspaceId, requestedAgentId, selectedEpochId);
    beginSnapshotRequest(scopeKey);

    void (async () => {
      try {
        const url = buildContextUrl(sessionContextParams(requestedAgentId, selectedEpochId));
        const body = await fetchSessionContextSnapshot(url, abortController.signal);
        if (generation !== snapshotGenerationRef.current || abortController.signal.aborted) return;

        const consistencyError = validateSnapshotConsistency(
          body,
          workingBrowserSessionRef.current,
        );
        if (consistencyError) throw new Error(consistencyError);

        commitSnapshot(body, requestedAgentId, scopeKey);
      } catch (error) {
        if (generation === snapshotGenerationRef.current && !abortController.signal.aborted) {
          const message = errorMessageOf(error);
          if (isContextAuthDenied(message)) {
            denySnapshotAccess(message);
          } else if (selectedEpochId !== "current" && message === "HTTP 404") {
            // Another tab can evict a listed epoch. Return to Current so Retry
            // and the epoch picker cannot strand the panel on the stale ID.
            snapshotCache.delete(scopeKey);
            selectEpoch("current");
          } else {
            patchRequestState({ snapshotError: message });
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
      abortSnapshotChildren();
    };
  }, [
    workspaceId,
    requestedAgentId,
    selectedEpochId,
    requestState.refreshTick,
    reloadTick,
    buildContextUrl,
    explicitAgentIdRef,
    selectEpoch,
  ]);

  const requestRefresh = () =>
    setRequestState((previous) => ({ ...previous, refreshTick: previous.refreshTick + 1 }));

  // The main effect can skip fetching after a transient agent-list change,
  // leaving subsequently opened secondary requests to the unmount cleanup.
  useEffect(() => () => abortSnapshotChildren(), []);

  const lastStepRow = steps.at(-1) ?? null;
  const selectedStepNumber = selection.step ?? browserSnapshot?.step ?? lastStepRow?.step ?? null;
  const selectedStepIndex = steps.findIndex((step) => step.step === selectedStepNumber);
  const selectedStepRow: SessionContextStep | null =
    selectedStepIndex >= 0 ? steps[selectedStepIndex] : lastStepRow;
  const isCodex =
    snapshot?.sourceKind === "codex" || snapshot?.sourceKind === "codex-usage-fallback";
  const showTurns = snapshot?.status !== "fallback";
  const activeBrowser = browserSnapshot ?? snapshot?.browser ?? null;

  function cancelPendingOlderReveal(owner?: RevealOwner) {
    if (
      owner === undefined ||
      (failedOlderTargetRef.current !== null && failedOlderOwnerRef.current === owner)
    ) {
      clearOlderFailure();
    }
    if (owner !== undefined && revealOwnerRef.current !== owner) return;
    timelineView.clearPendingReveal();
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

    timelineView.prepareOlderRequest(targetStep);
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
          const url = buildScopedUrl([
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
            timelineView.clearPendingScroll();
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
        timelineView.preserveScrollBeforePrepend(targetStep);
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
          const message = errorMessageOf(error);
          if (isContextAuthDenied(message)) {
            clearOnAuthDenied(message);
            return;
          }
          timelineView.clearPendingScroll();
          failedOlderTargetRef.current = targetStep ?? null;
          failedOlderOwnerRef.current = targetStep !== undefined ? owner : null;
          patchRequestState({
            failedOlderTarget: targetStep ?? null,
            olderError: message,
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
      timelineView.scrollStepIntoView(stepNumber);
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
    browser.closeRawViewer();
    browser.resetToolPagination();
    timelineView.clearTimelineTooltip();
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
      browser.clearExpandedItem();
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
        const url = buildScopedUrl([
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
        browser.closeRawViewer();
        cancelPendingOlderReveal("item");
        setSelection((previous) => ({ ...previous, originStep: null }));
        browser.clearExpandedItem();
        workingBrowserSessionRef.current = extractSessionIdentity(body);
        setBrowserSnapshot(fetchedBrowser);
        timelineView.scrollStepIntoView(stepNumber);
      } catch (error) {
        if (
          generation !== snapshotGenerationRef.current ||
          requestId !== stepRequestSeqRef.current ||
          abortController.signal.aborted
        ) {
          return;
        }
        const message = errorMessageOf(error);
        if (isContextAuthDenied(message)) {
          clearOnAuthDenied(message);
        } else if (message === "STEP_OUT_OF_RANGE") {
          patchRequestState({
            stepBrowserSourceChanged: true,
            stepBrowserError: "Step is no longer in this session — refresh to reload",
          });
        } else {
          patchRequestState({ stepBrowserError: message });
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

  function loadAllOlderSteps() {
    timelineView.clearPendingReveal();
    loadOlderSteps();
  }

  function setOriginStep(originStep: number | null) {
    setSelection((previous) => ({ ...previous, originStep }));
  }

  return {
    activeBrowser,
    requestState,
    selection,
    selectedStepNumber,
    selectedStepIndex,
    selectedStepRow,
    lastStepRow,
    isCodex,
    showTurns,
    rawStep: activeBrowser?.step ?? selectedStepNumber,
    clearOnAuthDenied,
    requestRefresh,
    retryMainError,
    retryStepBrowser,
    loadAllOlderSteps,
    cancelPendingOlderReveal,
    revealStepOnTimeline,
    selectStep,
    setOriginStep,
    buildScopedUrl,
  };
}
