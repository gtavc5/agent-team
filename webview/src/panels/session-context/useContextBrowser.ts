import { useRef, useState } from "react";
import {
  DEFAULT_TOOL_PAGE_SIZE,
  type SessionContextBrowser,
  type SessionContextBrowserItem,
  type SessionContextCategoryGroup,
  type SessionContextItemBody,
} from "../../../../shared/session-context";
import { errorMessageOf, type ItemPreviewState, type RawItemViewState } from "./helpers";
import {
  abortAndClearController,
  fetchSessionContextItemBody,
  hasSessionKeyMismatch,
  replaceAbortController,
} from "./protocol";
import type { ContextQuery } from "./useSessionContextScope";

const INLINE_PREVIEW_LINES = 20;
const INLINE_PREVIEW_CHARS = 1200;

function clipInlinePreview(text: string): string {
  const joined = text.split("\n").slice(0, INLINE_PREVIEW_LINES).join("\n");
  return joined.length > INLINE_PREVIEW_CHARS
    ? `${joined.slice(0, INLINE_PREVIEW_CHARS - 1)}…`
    : joined;
}

export function isContextAuthDenied(error: string | null | undefined): boolean {
  return error === "HTTP 401" || error === "HTTP 403";
}

async function fetchValidatedItemBody(
  item: SessionContextBrowserItem,
  scope: RawItemScope,
  signal: AbortSignal,
): Promise<
  { ok: true; body: SessionContextItemBody } | { ok: false; error: string; sourceChanged: boolean }
> {
  const { buildScopedUrl, expectedSessionKey, isCodex } = scope;
  const targetStep = scope.step ?? item.step;
  try {
    const url = buildScopedUrl(
      [
        ["itemId", item.id],
        ["step", String(targetStep)],
      ],
      true,
    );
    const body = await fetchSessionContextItemBody(url, signal);
    if (
      body.itemId !== item.id ||
      (body.source === "codex-rollout") !== isCodex ||
      (isCodex && (body.category !== item.category || body.step !== item.step))
    ) {
      throw new Error("Item response mismatch");
    }
    if (hasSessionKeyMismatch(expectedSessionKey, body.sessionKey)) {
      return {
        ok: false,
        error: "Session source changed — refresh to reload",
        sourceChanged: true,
      };
    }
    return { ok: true, body };
  } catch (error) {
    if (errorMessageOf(error) === "STEP_OUT_OF_RANGE") {
      return {
        ok: false,
        error: "Step is no longer in this session — refresh to reload",
        sourceChanged: true,
      };
    }
    return { ok: false, error: errorMessageOf(error), sourceChanged: false };
  }
}

export interface RawItemScope {
  buildScopedUrl: (params: ContextQuery, isItemEndpoint?: boolean) => string;
  expectedSessionKey: string | null | undefined;
  isCodex: boolean;
  step: number | null;
}

function defaultOpenCategories(browser: SessionContextBrowser | null): string[] {
  const currentCategory =
    browser?.categories.find((category) => category.id === "tool") ?? browser?.categories[0];
  return currentCategory ? [currentCategory.id] : [];
}

export function useContextBrowser(initialBrowser?: SessionContextBrowser | null) {
  const [expandedItemId, setExpandedItemId] = useState<string | null>(null);
  const [openCategoryIds, setOpenCategoryIds] = useState<string[]>(() =>
    initialBrowser === undefined ? ["tool"] : defaultOpenCategories(initialBrowser),
  );
  const [toolSearchQuery, setToolSearchQueryState] = useState("");
  const [toolSortOrder, setToolSortOrder] = useState<"size" | "time">("time");
  const [toolExtraCount, setToolExtraCount] = useState(0);
  const [rawItemView, setRawItemView] = useState<RawItemViewState | null>(null);
  const [itemPreviews, setItemPreviews] = useState<Record<string, ItemPreviewState>>({});
  const rawItemAbortRef = useRef<AbortController | null>(null);
  const previewAbortRef = useRef<AbortController | null>(null);

  function abortPreviewRequest() {
    abortAndClearController(previewAbortRef);
    setItemPreviews((previous) => {
      const loadingIds = Object.keys(previous).filter((id) => previous[id].loading);
      if (loadingIds.length === 0) return previous;
      const next = { ...previous };
      for (const id of loadingIds) delete next[id];
      return next;
    });
  }

  function clearExpandedItem() {
    abortPreviewRequest();
    setExpandedItemId(null);
  }

  function resetToolPagination() {
    setToolExtraCount(0);
  }

  function resetBrowser(browser: SessionContextBrowser | null) {
    clearExpandedItem();
    closeRawViewer();
    setItemPreviews({});
    setToolSearchQueryState("");
    setToolExtraCount(0);
    setOpenCategoryIds(defaultOpenCategories(browser));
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

  function loadItemPreview(
    item: SessionContextBrowserItem,
    scope: RawItemScope,
    onAuthDenied?: (error: string) => void,
  ) {
    // Clear any prior item's loading entry before replacing the shared AbortController so A→B→A never wedges A.
    abortPreviewRequest();
    const abortController = replaceAbortController(previewAbortRef);
    setItemPreviews((previous) => ({
      ...previous,
      [item.id]: {
        preview: null,
        previewKind: item.previewKind,
        ...(item.language ? { language: item.language } : {}),
        loading: true,
        error: null,
        sourceChanged: false,
      },
    }));

    void fetchValidatedItemBody(item, scope, abortController.signal).then((result) => {
      if (abortController.signal.aborted) return;
      if (result.ok) {
        const hasCanonicalPreview = result.body.preview !== undefined;
        setItemPreviews((previous) => ({
          ...previous,
          [item.id]: {
            preview: hasCanonicalPreview
              ? result.body.preview!
              : clipInlinePreview(result.body.content),
            previewKind: hasCanonicalPreview ? item.previewKind : result.body.previewKind,
            ...(hasCanonicalPreview
              ? item.language
                ? { language: item.language }
                : {}
              : result.body.language
                ? { language: result.body.language }
                : {}),
            loading: false,
            error: null,
            sourceChanged: false,
          },
        }));
      } else if (isContextAuthDenied(result.error) && onAuthDenied) {
        onAuthDenied(result.error);
      } else {
        setItemPreviews((previous) => ({
          ...previous,
          [item.id]: {
            preview: null,
            previewKind: item.previewKind,
            ...(item.language ? { language: item.language } : {}),
            loading: false,
            error: result.error,
            sourceChanged: result.sourceChanged,
          },
        }));
      }
    });
  }

  function openRawViewer(
    item: SessionContextBrowserItem,
    scope: RawItemScope,
    onAuthDenied?: (error: string) => void,
  ) {
    abortPreviewRequest();
    const abortController = replaceAbortController(rawItemAbortRef);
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

    void fetchValidatedItemBody(item, scope, abortController.signal).then((result) => {
      if (abortController.signal.aborted) return;
      if (result.ok) {
        patchRawView({ body: result.body, loading: false, error: null, sourceChanged: false });
      } else if (isContextAuthDenied(result.error) && onAuthDenied) {
        onAuthDenied(result.error);
      } else {
        patchRawView({
          body: null,
          loading: false,
          error: result.error,
          sourceChanged: result.sourceChanged,
        });
      }
    });
  }

  function closeRawViewer() {
    abortRawRequest();
    setRawItemView(null);
  }

  function setToolSearchQuery(query: string) {
    setToolSearchQueryState(query);
    setToolExtraCount(0);
  }

  function toggleToolSortOrder() {
    setToolSortOrder((previous) => (previous === "size" ? "time" : "size"));
    setToolExtraCount(0);
  }

  function loadMoreTools(step = DEFAULT_TOOL_PAGE_SIZE) {
    setToolExtraCount((previous) => previous + step);
  }

  return {
    openCategoryIds,
    expandedItemId,
    toolSearchQuery,
    toolSortOrder,
    toolExtraCount,
    rawItemView,
    itemPreviews,
    setToolSearchQuery,
    toggleItem,
    toggleCategory,
    toggleToolSortOrder,
    loadMoreTools,
    resetToolPagination,
    abortRawRequest,
    abortPreviewRequest,
    closeLoadingRawViewer,
    clearExpandedItem,
    resetBrowser,
    loadItemPreview,
    openRawViewer,
    closeRawViewer,
  };
}
