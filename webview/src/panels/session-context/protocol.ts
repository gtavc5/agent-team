import type {
  SessionContextItemBody,
  SessionContextResponse,
  SessionContextStep,
} from "../../../../shared/session-context";
import { CATEGORY_ID_SET, STEP_EVENT_SET } from "./helpers";

export type AbortControllerRef = { current: AbortController | null };

export function replaceAbortController(ref: AbortControllerRef): AbortController {
  ref.current?.abort();
  const controller = new AbortController();
  ref.current = controller;
  return controller;
}

export function abortAndClearController(ref: AbortControllerRef): void {
  ref.current?.abort();
  ref.current = null;
}

// One structural guard per payload: fields the UI renders, step/category
// shapes, browser/item structure, and status/source enums. Range checks stay
// at call sites (initial/step reject vs. load-older session-changed differ).
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const isFiniteNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);
const isInteger = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value);
const isBoolean = (value: unknown): value is boolean => typeof value === "boolean";
const isString = (value: unknown): value is string => typeof value === "string";
const isNumberOrNull = (value: unknown): boolean => value === null || isFiniteNumber(value);
const isStringOrNull = (value: unknown): boolean => value === null || isString(value);
const isOptionalStringOrNull = (value: unknown): boolean =>
  value === undefined || isStringOrNull(value);
const hasValidFields = (
  record: Record<string, unknown>,
  keys: readonly string[],
  predicate: (value: unknown) => boolean,
): boolean => keys.every((key) => predicate(record[key]));

const VALID_STATUSES = new Set(["ok", "fallback", "unavailable"]);
const VALID_SOURCES = new Set([
  "pi",
  "acp-transcript",
  "acp-usage-fallback",
  "codex",
  "codex-usage-fallback",
  "none",
]);
const VALID_PREVIEW_KINDS = new Set(["text", "diff", "code"]);
const VALID_ITEM_SOURCES = new Set([
  "pi-session",
  "codex-rollout",
  "acp-transcript-full",
  "acp-transcript",
]);
const STEP_NULLABLE_NUMBER_KEYS = ["timestamp", "promptTokens", "deltaTokens", "durationMs"];
const STEP_STRING_KEYS = ["userSummary", "toolSummary", "replySummary"];

export function areStepsOutOfRange(
  steps: readonly SessionContextStep[],
  totalSteps: number,
): boolean {
  return steps.some(
    (step, index) =>
      step.step < 1 || step.step > totalSteps || (index > 0 && step.step <= steps[index - 1].step),
  );
}

export function isValidSessionContextResponse(body: unknown): body is SessionContextResponse {
  if (!isRecord(body)) return false;
  const { timeline, summary, timing, browser } = body;
  if (!isRecord(timeline) || !isRecord(summary) || !isRecord(timing)) return false;
  if (!Array.isArray(body.agents) || !Array.isArray(timeline.steps)) return false;
  if (!VALID_STATUSES.has(body.status as string) || !VALID_SOURCES.has(body.sourceKind as string)) {
    return false;
  }
  if (
    !isBoolean(body.partial) ||
    !(body.statusReason === undefined || isString(body.statusReason))
  ) {
    return false;
  }
  if (!hasValidFields(body, ["sessionKey", "logicalSessionKey"], isOptionalStringOrNull)) {
    return false;
  }
  if (!isInteger(body.clearCount) || body.clearCount < 0 || !isString(body.selectedEpochId)) {
    return false;
  }
  if (!body.selectedEpochId || !Array.isArray(body.epochs)) return false;
  if (!isInteger(body.retiredSessionsLimit) || body.retiredSessionsLimit < 0) return false;
  if (
    !body.epochs.every(
      (epoch) =>
        isRecord(epoch) &&
        isString(epoch.id) &&
        epoch.id.length > 0 &&
        isBoolean(epoch.current) &&
        (epoch.backend === "pi" || epoch.backend === "codex") &&
        isStringOrNull(epoch.model) &&
        isNumberOrNull(epoch.clearedAt) &&
        isNumberOrNull(epoch.lastPromptTokens),
    )
  ) {
    return false;
  }
  if (!isInteger(timeline.totalSteps) || timeline.totalSteps < 0 || !isBoolean(timeline.hasOlder)) {
    return false;
  }
  if (
    !isFiniteNumber(timeline.olderCount) ||
    !(timeline.nextBeforeStep === null || isInteger(timeline.nextBeforeStep))
  ) {
    return false;
  }
  for (const step of timeline.steps) {
    if (!isRecord(step) || !isInteger(step.step) || !(step.turn === null || isInteger(step.turn))) {
      return false;
    }
    if (
      !hasValidFields(step, STEP_NULLABLE_NUMBER_KEYS, isNumberOrNull) ||
      !hasValidFields(step, STEP_STRING_KEYS, isString)
    ) {
      return false;
    }
    if (!isStringOrNull(step.toolName) || !isFiniteNumber(step.unestimatedTokens)) return false;
    if (!(step.event === null || STEP_EVENT_SET.has(step.event as string))) return false;
    if (!Array.isArray(step.categories)) return false;
    if (
      !step.categories.every((category) => isRecord(category) && isFiniteNumber(category.tokens))
    ) {
      return false;
    }
  }
  if (
    !isBoolean(timing.available) ||
    !["3-part", "2-part", "none"].includes(timing.mode as string) ||
    (timing.basis !== undefined &&
      !["active", "elapsed", "partial"].includes(timing.basis as string))
  ) {
    return false;
  }
  if (
    !isNumberOrNull(timing.compactionMs) ||
    !isInteger(timing.compactionRuns) ||
    timing.compactionRuns < 0
  ) {
    return false;
  }
  if (browser === null) return true;
  if (
    !isRecord(browser) ||
    !isInteger(browser.step) ||
    browser.step < 1 ||
    !isBoolean(browser.isLive)
  ) {
    return false;
  }
  if (!isNumberOrNull(browser.measuredPromptTokens)) return false;
  if (!hasValidFields(browser, ["estimatedTotalTokens", "unestimatedTokens"], isFiniteNumber)) {
    return false;
  }
  return (
    Array.isArray(browser.categories) &&
    browser.categories.every(
      (category) =>
        isRecord(category) &&
        CATEGORY_ID_SET.has(category.id as string) &&
        isString(category.name) &&
        isFiniteNumber(category.estimatedTokens) &&
        isBoolean(category.recorded) &&
        Array.isArray(category.items) &&
        category.items.every(
          (item) =>
            isRecord(item) &&
            isString(item.id) &&
            isInteger(item.step) &&
            item.category === category.id &&
            (isBoolean(item.ok) || item.ok === null) &&
            isString(item.label) &&
            isString(item.tag) &&
            isString(item.preview) &&
            isFiniteNumber(item.estimatedTokens),
        ),
    )
  );
}

export function isValidSessionContextItemBody(body: unknown): body is SessionContextItemBody {
  if (!isRecord(body) || !isString(body.itemId) || !body.itemId.length) return false;
  if (!isString(body.title) || !isString(body.content) || !isFiniteNumber(body.step)) return false;
  if (!CATEGORY_ID_SET.has(body.category as string)) return false;
  if (
    !hasValidFields(body, ["estimatedTokens", "lineCount"], isFiniteNumber) ||
    !isBoolean(body.truncated)
  ) {
    return false;
  }
  return (
    VALID_ITEM_SOURCES.has(body.source as string) &&
    VALID_PREVIEW_KINDS.has(body.previewKind as string) &&
    (body.language === undefined || isString(body.language)) &&
    isOptionalStringOrNull(body.sessionKey)
  );
}

// Shared fetch: a 400 step_out_of_range surfaces as STEP_OUT_OF_RANGE so callers
// can offer Refresh instead of Retry.
async function fetchJsonWithRangeCheck(url: string, signal: AbortSignal): Promise<unknown> {
  const response = await fetch(url, { signal, cache: "no-store" });
  if (!response.ok) {
    if (response.status === 400) {
      try {
        const body: unknown = await response.json();
        if (
          isRecord(body) &&
          (body.code === "step_out_of_range" || body.error === "Step out of range")
        ) {
          throw new Error("STEP_OUT_OF_RANGE");
        }
      } catch (error) {
        if (error instanceof Error && error.message === "STEP_OUT_OF_RANGE") throw error;
      }
    }
    throw new Error(`HTTP ${response.status}`);
  }
  return response.json();
}

export async function fetchSessionContextSnapshot(
  url: string,
  signal: AbortSignal,
): Promise<SessionContextResponse> {
  const body = await fetchJsonWithRangeCheck(url, signal);
  if (isValidSessionContextResponse(body)) return body;
  throw new Error("Invalid snapshot payload");
}

export async function fetchSessionContextItemBody(
  url: string,
  signal: AbortSignal,
): Promise<SessionContextItemBody> {
  const body = await fetchJsonWithRangeCheck(url, signal);
  if (isValidSessionContextItemBody(body)) return body;
  throw new Error("Invalid item payload");
}

export type SessionIdentity = Pick<
  SessionContextResponse,
  "sourceKind" | "sessionKey" | "logicalSessionKey"
>;

export function extractSessionIdentity({
  sourceKind,
  sessionKey,
  logicalSessionKey,
}: SessionIdentity): SessionIdentity {
  return { sourceKind, sessionKey, logicalSessionKey };
}

const nonEmptyKey = (value: string | null | undefined): string | null =>
  typeof value === "string" && value.length > 0 ? value : null;

export function hasSessionKeyMismatch(
  expected: string | null | undefined,
  incoming: string | null | undefined,
): boolean {
  return nonEmptyKey(expected) !== null ? incoming !== expected : nonEmptyKey(incoming) !== null;
}

export function isSameLogicalSession(
  previous: SessionIdentity,
  incoming: SessionContextResponse,
): boolean {
  const previousId = nonEmptyKey(previous.logicalSessionKey) ?? nonEmptyKey(previous.sessionKey);
  const incomingId = nonEmptyKey(incoming.logicalSessionKey) ?? nonEmptyKey(incoming.sessionKey);
  if (previousId && incomingId) return previousId === incomingId;
  if (previousId && (incoming.logicalSessionKey === null || incoming.sessionKey === null)) {
    return incoming.partial;
  }
  if (!previousId && incomingId) return false;
  return (
    incoming.partial ||
    incoming.sourceKind === previous.sourceKind ||
    (previous.sourceKind === "acp-transcript" &&
      (incoming.sourceKind === "pi" || incoming.sourceKind === "acp-usage-fallback"))
  );
}

// A verified usage timeline can outlive the reconstructable prompt in a Codex rollout.
export function isCodexUsageOnlySnapshot(body: SessionContextResponse): boolean {
  return (
    body.sourceKind === "codex" &&
    body.status === "ok" &&
    body.partial &&
    !body.browser &&
    Boolean(body.statusReason)
  );
}

// Snapshot range/browser consistency for initial (requestedStep=undefined, with the
// working-browser preservation check) and per-step loads.
export function validateSnapshotConsistency(
  body: SessionContextResponse,
  workingBrowserSession: SessionIdentity | null,
  requestedStep?: number,
): string | null {
  const steps = body.timeline.steps;
  if (areStepsOutOfRange(steps, body.timeline.totalSteps)) return "Invalid snapshot payload";
  if (requestedStep !== undefined) {
    if (!body.browser) return "Snapshot unavailable";
    const browserStep = body.browser.step;
    return browserStep === requestedStep && browserStep <= body.timeline.totalSteps
      ? null
      : "Snapshot step mismatch";
  }
  const lastStep = steps.at(-1)?.step ?? null;
  if (
    (body.status === "ok" || body.status === "fallback") &&
    body.timeline.totalSteps > 0 &&
    lastStep === null
  ) {
    return "Snapshot unavailable";
  }
  if (
    workingBrowserSession &&
    !isCodexUsageOnlySnapshot(body) &&
    (body.partial || body.status === "unavailable") &&
    isSameLogicalSession(workingBrowserSession, body)
  ) {
    return "Snapshot unavailable";
  }
  if (body.status === "ok" && body.browser && body.browser.step !== lastStep) {
    return "Snapshot step mismatch";
  }
  if (body.status === "ok" && !body.browser && lastStep !== null && !body.partial) {
    return "Snapshot unavailable";
  }
  return null;
}
