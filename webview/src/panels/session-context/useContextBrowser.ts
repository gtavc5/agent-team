import { useRef, useState } from "react";
import type {
  SessionContextBrowser,
  SessionContextBrowserItem,
  SessionContextCategoryGroup,
} from "../../../../shared/session-context";
import { errorMessageOf, type RawItemViewState } from "./helpers";
import {
  abortAndClearController,
  fetchSessionContextItemBody,
  hasSessionKeyMismatch,
  replaceAbortController,
} from "./protocol";
import type { ContextQuery } from "./useSessionContextScope";

export interface RawItemScope {
  buildScopedUrl: (params: ContextQuery, isItemEndpoint?: boolean) => string;
  expectedSessionKey: string | null | undefined;
  isCodex: boolean;
  step: number | null;
}

export function useContextBrowser() {
  const [expandedItemId, setExpandedItemId] = useState<string | null>(null);
  const [openCategoryIds, setOpenCategoryIds] = useState<string[]>(["tool"]);
  const [toolSearchQuery, setToolSearchQuery] = useState("");
  const [toolSortOrder, setToolSortOrder] = useState<"size" | "time">("size");
  const [rawItemView, setRawItemView] = useState<RawItemViewState | null>(null);
  const rawItemAbortRef = useRef<AbortController | null>(null);

  function clearExpandedItem() {
    setExpandedItemId(null);
  }

  function resetBrowser(browser: SessionContextBrowser | null) {
    clearExpandedItem();
    closeRawViewer();
    setToolSearchQuery("");
    const currentCategory =
      browser?.categories.find((category) => category.id === "tool") ?? browser?.categories[0];
    setOpenCategoryIds(currentCategory ? [currentCategory.id] : []);
  }

  function toggleItem(item: SessionContextBrowserItem) {
    if (expandedItemId === item.id) {
      clearExpandedItem();
      return false;
    }
    setExpandedItemId(item.id);
    setOpenCategoryIds((previous) =>
      previous.includes(item.category) ? previous : [...previous, item.category],
    );
    return true;
  }

  function toggleCategory(group: SessionContextCategoryGroup, onCollapseItem: () => void) {
    const isOpen = openCategoryIds.includes(group.id);
    if (isOpen && expandedItemId && group.items.some((item) => item.id === expandedItemId)) {
      onCollapseItem();
      clearExpandedItem();
    }
    setOpenCategoryIds((previous) =>
      isOpen ? previous.filter((categoryId) => categoryId !== group.id) : [...previous, group.id],
    );
  }

  function abortRawRequest() {
    abortAndClearController(rawItemAbortRef);
  }

  function closeLoadingRawViewer() {
    setRawItemView((previous) => (previous?.loading ? null : previous));
  }

  function openRawViewer(item: SessionContextBrowserItem, scope: RawItemScope) {
    const abortController = replaceAbortController(rawItemAbortRef);
    const { buildScopedUrl, expectedSessionKey, isCodex } = scope;
    const targetStep = scope.step ?? item.step;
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
        const url = buildScopedUrl(
          [
            ["itemId", item.id],
            ["step", String(targetStep)],
          ],
          true,
        );
        const body = await fetchSessionContextItemBody(url, abortController.signal);
        if (abortController.signal.aborted) return;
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
        if (abortController.signal.aborted) return;
        if (errorMessageOf(error) === "STEP_OUT_OF_RANGE") {
          failRawView("Step is no longer in this session — refresh to reload", true);
        } else {
          failRawView(errorMessageOf(error), false);
        }
      }
    })();
  }

  function closeRawViewer() {
    abortRawRequest();
    setRawItemView(null);
  }

  function toggleToolSortOrder() {
    setToolSortOrder((previous) => (previous === "size" ? "time" : "size"));
  }

  return {
    openCategoryIds,
    expandedItemId,
    toolSearchQuery,
    toolSortOrder,
    rawItemView,
    setToolSearchQuery,
    toggleItem,
    toggleCategory,
    toggleToolSortOrder,
    abortRawRequest,
    closeLoadingRawViewer,
    clearExpandedItem,
    resetBrowser,
    openRawViewer,
    closeRawViewer,
  };
}
