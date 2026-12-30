import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SessionContextResponse } from "../../shared/session-context";
import { App } from "../src/App";
import {
  SessionContext,
  clearSessionContextCache,
  type AgentRuntimeInfo,
} from "../src/panels/SessionContext";
import { UsageDashboard, clearUsageOverviewCache } from "../src/usage/UsageDashboard";
import { FakeSocket, initFrame } from "./fakeSocket";
import { deferred } from "./helpers/deferred";
import { workspace } from "./helpers/fixtures";
import { overview, overviewResponse, usageUrl } from "./usageFixtures";
afterEach(() => {
  clearSessionContextCache();
  clearUsageOverviewCache();
  vi.unstubAllGlobals();
});
type FetchMock = ReturnType<typeof vi.fn<typeof fetch>>;
type DashProps = Parameters<typeof UsageDashboard>[0];
const button = (name: string | RegExp) => screen.getByRole<HTMLButtonElement>("button", { name });
const lastQuery = (request: FetchMock) =>
  Object.fromEntries(usageUrl(request.mock.lastCall![0]).searchParams);
const scrollBusy = (el: Element) => el.closest(".usage-scroll")?.getAttribute("aria-busy");
const okFetch = (fields: Record<string, unknown> = {}) =>
  vi.fn<typeof fetch>(() => Promise.resolve(overviewResponse(fields)));
const seqFetch = (...items: (Response | Promise<Response>)[]) => {
  let index = 0;
  return vi.fn<typeof fetch>(() => {
    const item = items[Math.min(index++, items.length - 1)];
    return item instanceof Promise ? item : Promise.resolve(item);
  });
};
const mountDash = (request: FetchMock, overrides: Partial<DashProps> = {}) => {
  vi.stubGlobal("fetch", request);
  return render(<UsageDashboard onClose={() => {}} onSelectWorkspace={() => {}} {...overrides} />);
};
it("accepts a vendor named constructor and opens sessions by live or archived identity", async () => {
  const { workspaceName: _name, ...inlineRow } = overview.sessionRanking[0];
  const rows = [{ ...inlineRow, workspaceId: "ws-1" }, ...overview.sessionRanking];
  const request = okFetch({ availableChannels: ["constructor"], sessionRanking: rows });
  const workspaces = [
    { id: "ws-1", name: "Live Name" },
    { id: "ws-123456789", name: "Design workspace", archivedAt: 1 },
  ];
  const onSelectWorkspace = vi.fn();
  mountDash(request, { workspaces, onSelectWorkspace });
  await screen.findByText("92.31%");
  fireEvent.click(button("constructor"));
  await waitFor(() => expect(lastQuery(request).channel).toBe("constructor"));
  fireEvent.click(await screen.findByRole("button", { name: /Live Name/ }));
  expect(onSelectWorkspace).toHaveBeenCalledWith("ws-1");
  fireEvent.click(await screen.findByRole("button", { name: /^Design workspace archived/ }));
  expect(onSelectWorkspace).toHaveBeenLastCalledWith("ws-123456789");
});
it("keeps newly available channels and keyboard focus when showing cached aggregates", async () => {
  const agyOnly = { availableChannels: ["antigravity-acp"] };
  const both = { availableChannels: ["antigravity-acp", "google-ai-ultra"] };
  const singleRequest = deferred<Response>();
  const request = seqFetch(
    overviewResponse(agyOnly),
    overviewResponse(agyOnly),
    overviewResponse(both),
    overviewResponse(both),
    singleRequest.promise,
  );
  mountDash(request);
  await screen.findByText("92.31%");
  fireEvent.click(button("Google"));
  await screen.findByText("UTC day · Google");
  expect(screen.queryByRole("group", { name: "Google channels" })).toBeNull();
  fireEvent.click(button("All"));
  await waitFor(() => expect(scrollBusy(screen.getByText("92.31%"))).toBe("false"));
  fireEvent.click(button("Google"));
  const native = await screen.findByRole("button", { name: "𝝿-Native", pressed: true });
  native.focus();
  fireEvent.click(native);
  expect(lastQuery(request).channel).toBe("antigravity-acp");
  expect(screen.getByText("UTC day · Google · Agy")).toBeTruthy();
  expect(document.activeElement).toBe(native);
  expect(native.getAttribute("aria-pressed")).toBe("false");
  singleRequest.resolve(new Response(null, { status: 503 }));
  await screen.findByText("Update failed; showing previous results");
  expect(document.activeElement).toBe(native);
});
it("aborts stale requests and recovers from repeated initial load failures via Refresh", async () => {
  const first = deferred<Response>();
  const request = seqFetch(first.promise, overviewResponse());
  const { unmount } = mountDash(request);
  expect(await screen.findByText("Loading usage…")).toBeTruthy();
  fireEvent.click(button("7d"));
  await waitFor(() => expect(request.mock.calls[0][1]?.signal?.aborted).toBe(true));
  expect(await screen.findByText("92.31%")).toBeTruthy();
  unmount();
  const pending = deferred<Response>();
  const fail = () => new Response(null, { status: 503 });
  const request2 = seqFetch(fail(), fail(), pending.promise);
  mountDash(request2);
  expect(await screen.findByText(/Could not load usage\. Use Refresh to try again\./)).toBeTruthy();
  expect(scrollBusy(screen.getByText(/Could not load usage/))).toBe("false");
  fireEvent.click(button("Refresh"));
  expect(await screen.findByText(/Could not load usage\. Use Refresh to try again\./)).toBeTruthy();
  fireEvent.click(button("Refresh"));
  expect(screen.getByText("Loading usage…")).toBeTruthy();
  expect(screen.queryByText(/Could not load usage/)).toBeNull();
  act(() => pending.resolve(overviewResponse()));
  expect(await screen.findByText("92.31%")).toBeTruthy();
  expect(lastQuery(request2).refresh).toBe("1");
});

it("applies inclusive UTC dates beyond 90 days and returns to a preset", async () => {
  const since = Date.UTC(2026, 0, 1);
  const until = Date.UTC(2026, 5, 2);
  const request = seqFetch(
    overviewResponse(),
    overviewResponse({ since, until, input: 25, cacheRead: 75, cacheWrite: 0 }),
    overviewResponse(),
  );
  mountDash(request);
  await screen.findByText("92.31%");
  fireEvent.click(button("Custom"));
  const from = screen.getByLabelText("From");
  const through = screen.getByLabelText("Through");
  fireEvent.change(from, { target: { value: "2026-01-01" } });
  expect(button("Apply").disabled).toBe(true);
  fireEvent.change(through, { target: { value: "2025-12-31" } });
  expect(button("Apply").disabled).toBe(true);
  fireEvent.change(through, { target: { value: "2026-06-01" } });
  expect(request).toHaveBeenCalledTimes(1);
  fireEvent.click(button("Apply"));
  expect(lastQuery(request)).toEqual({ since: String(since), until: String(until) });
  expect(await screen.findByText("75%")).toBeTruthy();
  const chart = screen.getByRole("img", { name: "Token types by UTC day" });
  expect(chart.querySelector("desc")?.textContent).toContain("152 UTC day buckets");
  expect(chart.querySelectorAll(".usage-bucket-hit").length).toBeLessThanOrEqual(90);
  expect(screen.getByText(/^UTC 2 days/)).toBeTruthy();
  fireEvent.click(button("24h"));
  expect(lastQuery(request)).toEqual({ range: "24h", granularity: "hour" });
  expect(screen.queryByLabelText("From")).toBeNull();
  expect(await screen.findByText("92.31%")).toBeTruthy();
});

it("renders cached overview immediately on reopen and range switch while refreshing in background", async () => {
  const day30 = overviewResponse({ input: 100, cacheRead: 900, cacheWrite: 0, output: 10 }); // 90%
  const day7 = overviewResponse({ input: 250, cacheRead: 750, cacheWrite: 0, output: 10 }); // 75%
  const back30 = deferred<Response>();
  const firstMount = seqFetch(day30, day7, back30.promise);
  const { unmount } = mountDash(firstMount);
  expect(await screen.findByText("90%")).toBeTruthy();
  fireEvent.click(button("7d"));
  expect(await screen.findByText("75%")).toBeTruthy();
  expect(lastQuery(firstMount)).toMatchObject({ range: "7d", granularity: "hour" });
  fireEvent.click(button("30d"));
  expect(screen.getByText("90%")).toBeTruthy();
  expect(screen.getByText("Updating usage…")).toBeTruthy();
  act(() =>
    back30.resolve(overviewResponse({ input: 200, cacheRead: 800, cacheWrite: 0, output: 10 })),
  );
  expect(await screen.findByText("80%")).toBeTruthy();
  await waitFor(() => expect(screen.queryByText("Updating usage…")).toBeNull());
  unmount();

  const reopenPending = deferred<Response>();
  const refreshPending = deferred<Response>();
  const secondMount = seqFetch(reopenPending.promise, refreshPending.promise);
  const { unmount: unmount2 } = mountDash(secondMount);
  expect(screen.getByText("80%")).toBeTruthy();
  expect(screen.queryByText("Loading usage…")).toBeNull();
  expect(screen.getByText("Updating usage…")).toBeTruthy();
  expect(button("Refresh").getAttribute("aria-busy")).toBe("false");
  act(() => reopenPending.resolve(new Response(null, { status: 503 })));
  expect(await screen.findByText("Update failed; showing previous results")).toBeTruthy();
  expect(screen.getByText("80%")).toBeTruthy();

  fireEvent.click(button("Refresh"));
  expect(lastQuery(secondMount)).toEqual({ range: "30d", granularity: "day", refresh: "1" });
  expect(button("Refresh").getAttribute("aria-busy")).toBe("true");
  expect(screen.queryByText("Updating usage…")).toBeNull();
  expect(screen.getByText("80%")).toBeTruthy();
  act(() =>
    refreshPending.resolve(
      overviewResponse({ input: 350, cacheRead: 650, cacheWrite: 0, output: 10 }),
    ),
  );
  expect(await screen.findByText("65%")).toBeTruthy();
  expect(button("Refresh").getAttribute("aria-busy")).toBe("false");
  unmount2();

  const thirdMount = seqFetch(deferred<Response>().promise);
  const { unmount: unmount3 } = mountDash(thirdMount);
  expect(screen.getByText("65%")).toBeTruthy();
  expect(screen.queryByText("Loading usage…")).toBeNull();
  unmount3();

  // Auth rejection (401/403) clears cached and displayed data instead of keeping stale figures.
  const authRejected = seqFetch(new Response(null, { status: 401 }));
  const { unmount: unmount4 } = mountDash(authRejected);
  expect(await screen.findByText(/Could not load usage\. Use Refresh to try again\./)).toBeTruthy();
  expect(screen.queryByText("65%")).toBeNull();
  unmount4();

  const afterAuth = seqFetch(deferred<Response>().promise);
  mountDash(afterAuth);
  expect(screen.getByText("Loading usage…")).toBeTruthy();
  expect(screen.queryByText("65%")).toBeNull();
});

it("keeps pre-snapshot names, disables deleted last workspace after snapshot, and routes live asides to their parent", async () => {
  FakeSocket.instances = [];
  vi.stubGlobal("WebSocket", FakeSocket);
  const rootWs = workspace("ws-only", { name: "Only Workspace" });
  const liveAside = workspace("aside-1", {
    name: "Quick Aside",
    aside: {
      parentWorkspaceId: rootWs.id,
      anchorMessageId: "m1",
      anchor: { messageId: "m1", author: "You", content: "hello" },
      advisors: {},
      turnCount: 1,
      latestPreview: "reply",
      lastReplyByAdvisor: {},
      lastReplyByModel: {},
    },
  });
  const baseRow = overview.sessionRanking[0];
  const orphan = workspace("detached", {
    name: "Detached Aside",
    aside: { ...liveAside.aside!, parentWorkspaceId: "removed" },
  });
  const request = okFetch({
    sessionRanking: [
      { ...baseRow, workspaceId: orphan.id, workspaceName: orphan.name },
      { ...baseRow, workspaceId: rootWs.id, workspaceName: rootWs.name },
      { ...baseRow, workspaceId: liveAside.id, workspaceName: liveAside.name, tokens: 1200 },
    ],
  });
  vi.stubGlobal("fetch", request);
  const { unmount } = render(<App />);
  const socket = FakeSocket.instances.at(-1)!;
  act(() => socket.open());
  expect(request.mock.calls.some(([url]) => usageUrl(url).pathname === "/api/usage/overview")).toBe(
    false,
  );
  // Open Usage BEFORE the initial snapshot arrives: rows must retain server names.
  fireEvent.click(button("Usage"));
  expect(
    (await screen.findByRole<HTMLButtonElement>("button", { name: /Only Workspace/ })).disabled,
  ).toBe(false);
  expect(screen.getByRole<HTMLButtonElement>("button", { name: /Quick Aside/ }).disabled).toBe(
    false,
  );
  // Snapshot arrives with the live root and its live aside: aside stays named and jumps to its parent.
  act(() => socket.receive(initFrame([rootWs], { asides: [liveAside, orphan] })));
  const asideBtn = screen.getByRole<HTMLButtonElement>("button", { name: /Quick Aside/ });
  expect(asideBtn.disabled).toBe(false);
  expect(button(/Detached Aside/).disabled).toBe(true);
  expect(screen.queryByText("Deleted workspace")).toBeNull();
  fireEvent.click(asideBtn);
  await waitFor(() => expect(screen.queryByRole("dialog", { name: "Usage" })).toBeNull());
  expect(socket.frames("load_messages").some((f) => f.workspaceId === rootWs.id)).toBe(true);
  // Re-open Usage and delete the last remaining workspace: row must become disabled "Deleted workspace".
  fireEvent.click(button("Usage"));
  const usage = within(await screen.findByRole("dialog", { name: "Usage" }));
  expect(
    (await usage.findByRole<HTMLButtonElement>("button", { name: /Only Workspace/ })).disabled,
  ).toBe(false);
  act(() => {
    socket.receive({ type: "workspace_deleted", workspaceId: rootWs.id });
    socket.receive({ type: "workspace_deleted", workspaceId: liveAside.id });
  });
  const deletedButtons = screen.getAllByRole<HTMLButtonElement>("button", {
    name: /Deleted workspace/,
  });
  expect(deletedButtons).toHaveLength(2);
  expect(deletedButtons.every((b) => b.disabled)).toBe(true);
  unmount();
});

it.each([
  ["missing otherSessions", { otherSessions: undefined }],
  ["negative otherSessions tokens", { otherSessions: { count: 1, tokens: -5 } }],
  ["missing unattributed", { unattributed: undefined }],
  [
    "unknown unattributed source key",
    { unattributed: { tokens: 10, calls: 1, sources: { unknown: { calls: 1, tokens: 10 } } } },
  ],
  [
    "invalid unattributed source entry",
    { unattributed: { tokens: 10, calls: 1, sources: { pi: { calls: 1, tokens: -1 } } } },
  ],
] as const)("rejects malformed %s before caching", async (_label, patch) => {
  const { unmount } = mountDash(okFetch(patch));
  expect(await screen.findByText(/Could not load usage\. Use Refresh to try again\./)).toBeTruthy();
  unmount();

  mountDash(seqFetch(deferred<Response>().promise));
  expect(screen.getByText("Loading usage…")).toBeTruthy();
});
describe("SessionContext", () => {
  type CtxStep = SessionContextResponse["timeline"]["steps"][number];
  type CtxBrowser = NonNullable<SessionContextResponse["browser"]>;
  type CtxItem = CtxBrowser["categories"][number]["items"][number];
  type CtxOpts = Partial<SessionContextResponse> & {
    agent?: string;
    hasOlder?: boolean;
    nextBeforeStep?: number | null;
    totalSteps?: number;
  };
  const ctxAgents = (["a", "b"] as const).map((s): AgentRuntimeInfo => ({
    id: `agent-${s}`,
    name: `Agent ${s.toUpperCase()}`,
    model: `model-${s}`,
    avatar: s,
    color: "#4285f4",
    isDefault: s === "a",
  }));
  const tokIn = { promptTokens: 1000, inputTokens: 100, cacheReadTokens: 900 };
  const tokOut = { cacheWriteTokens: 0, outputTokens: 10, deltaTokens: 100 };
  const stepDur = { durationMs: 1000, ttftMs: 100, decodeMs: 500, toolMs: 400 };
  const stepMisc = { event: null, unestimatedTokens: 0, toolName: null, toolSummary: "" };
  const ctxStep = (step: number, patch: Partial<CtxStep> = {}): CtxStep => ({
    ...tokIn,
    ...tokOut,
    ...stepDur,
    ...stepMisc,
    step,
    turn: step,
    entryId: `e${step}`,
    timestamp: Date.UTC(2026, 4, 22),
    model: "model-a",
    categories: [{ id: "system", tokens: 1000 }],
    userSummary: `User ${step}`,
    replySummary: `Reply ${step}`,
    ...patch,
  });
  const itemCat = { category: "tool" as const, tag: "read" };
  const itemKind = { previewKind: "text" as const, hasMoreBody: false };
  const itemEst = { estimatedTokens: 100, ok: true, durationMs: null };
  const itemNums = { lineCount: 1, timestamp: null };
  const ctxItem = (step: number, patch: Partial<CtxItem> = {}): CtxItem => ({
    ...itemCat,
    ...itemKind,
    ...itemEst,
    ...itemNums,
    id: `item-${step}`,
    step: patch.step ?? step,
    label: `label-${step}`,
    preview: `preview-${step}`,
    ...patch,
  });
  const cat = { id: "tool" as const, name: "Tool Results", estimatedTokens: 100, recorded: true };
  const ctxBrowser = (step: number, itemStep = step): CtxBrowser => ({
    step,
    isLive: true,
    measuredPromptTokens: 1000,
    estimatedTotalTokens: 100,
    unestimatedTokens: 0,
    categories: [{ ...cat, items: [ctxItem(step, { step: itemStep })] }],
  });
  const stepCounts = { totalSteps: 0, totalTurns: 0 };
  const editCounts = { compactionCount: 0, contextEditCount: 0, modelSwitchCount: 0 };
  const cacheSums = { cumulativeInput: 0, cumulativeCacheRead: 0 };
  const tokSums = { cumulativeCacheWrite: 0, cumulativeOutput: 0, cumulativeTotal: 1000 };
  const promptSums = { cacheHitRate: null, livePromptTokens: 1000, peakPromptTokens: 1000 };
  const ctxSummary = {
    ...stepCounts,
    ...editCounts,
    ...cacheSums,
    ...tokSums,
    ...promptSums,
    hasRecordedSystem: true,
  };
  const timingNums = {
    totalActiveMs: 0,
    ttftCalls: 0,
    decodeCalls: 0,
    toolMs: 0,
    toolRuns: 0,
    compactionRuns: 0,
  };
  const timingNulls = {
    ttftMs: null,
    decodeMs: null,
    compactionMs: null,
    tps: null,
    tpsBasis: null,
  };
  const ctxTiming: SessionContextResponse["timing"] = {
    available: false,
    mode: "none",
    ...timingNums,
    ...timingNulls,
  };
  const wsMeta = { workspaceId: "ws-1", workspaceName: "WS" };
  const ctxMeta = { model: "model-a", channel: null, contextWindow: 100_000 };
  const currentEpoch: SessionContextResponse["epochs"][number] = {
    id: "current",
    current: true,
    backend: "pi",
    model: "model-a",
    clearedAt: null,
    lastPromptTokens: 1000,
  };
  const mkCtx = (steps: CtxStep[], opts: CtxOpts = {}): SessionContextResponse => ({
    ...wsMeta,
    agents: ctxAgents.map((a) => ({ ...a, backend: "pi" })),
    selectedAgentId: opts.agent ?? "agent-a",
    clearCount: opts.clearCount ?? 0,
    selectedEpochId: opts.selectedEpochId ?? "current",
    epochs: opts.epochs ?? [currentEpoch],
    retiredSessionsLimit: opts.retiredSessionsLimit ?? 15,
    status: opts.status ?? "ok",
    ...(opts.statusReason !== undefined ? { statusReason: opts.statusReason } : {}),
    sourceKind: opts.sourceKind ?? "pi",
    ...(opts.sessionKey !== undefined ? { sessionKey: opts.sessionKey } : {}),
    ...(opts.logicalSessionKey !== undefined ? { logicalSessionKey: opts.logicalSessionKey } : {}),
    partial: opts.partial ?? false,
    ...ctxMeta,
    summary: {
      ...ctxSummary,
      ...opts.summary,
      totalSteps: opts.summary?.totalSteps ?? steps.length,
      totalTurns: opts.summary?.totalTurns ?? steps.length,
    },
    timing: opts.timing ?? ctxTiming,
    timeline: {
      totalSteps:
        opts.totalSteps ?? Math.max(steps.length, steps.at(-1)?.step ?? 0, opts.hasOlder ? 120 : 0),
      loadedRange: steps.length ? { firstStep: steps[0].step, lastStep: steps.at(-1)!.step } : null,
      hasOlder: !!opts.hasOlder,
      olderCount: opts.hasOlder ? 60 : 0,
      nextBeforeStep: opts.nextBeforeStep ?? null,
      steps,
    },
    browser:
      opts.browser === undefined && steps.length
        ? ctxBrowser(steps.at(-1)!.step)
        : (opts.browser ?? null),
  });
  const range = (a: number, b: number) =>
    Array.from({ length: b - a + 1 }, (_, i) => ctxStep(a + i));
  const two = () => [ctxStep(1), ctxStep(2)];
  const res = (steps: CtxStep[], opts: CtxOpts = {}) => Response.json(mkCtx(steps, opts));
  const paged = (a: number, b: number, opts: CtxOpts = {}) =>
    mkCtx(range(a, b), { totalSteps: 120, sessionKey: "sess-a", ...opts });
  const page = (a: number, b: number, opts: CtxOpts = {}) => Response.json(paged(a, b, opts));
  const stepOutBody = { error: "Step out of range", code: "step_out_of_range" };
  const rawHead = { title: "raw title", step: 2, category: "tool", estimatedTokens: 100 };
  const rawTail = { lineCount: 1, truncated: false, source: "pi-session", previewKind: "text" };
  const rawBody = (p: URLSearchParams, content = "raw-2", patch: Record<string, unknown> = {}) => ({
    itemId: p.get("itemId"),
    ...rawHead,
    ...rawTail,
    content,
    ...patch,
  });
  const ctxFetch = (route: (p: URLSearchParams) => Response | Promise<Response>) =>
    vi.fn<typeof fetch>((input) => Promise.resolve(route(usageUrl(input).searchParams)));
  const ignoreLoadingChange = () => {};
  const ctxEl = (agents: readonly AgentRuntimeInfo[], connected = true, refreshToken = 0) => (
    <SessionContext
      workspaceId="ws-1"
      connected={connected}
      agents={agents}
      maximized
      refreshToken={refreshToken}
      onLoadingChange={ignoreLoadingChange}
    />
  );
  const renderCtx = (request: FetchMock, agents = ctxAgents, connected = true) => {
    vi.stubGlobal("fetch", request);
    vi.stubGlobal("matchMedia", () => ({ matches: true }));
    return render(ctxEl(agents, connected));
  };
  const hits = (r: Element) =>
    [...r.querySelectorAll(".ctx-tl-hit")].map((e) => e.getAttribute("data-step"));
  const clickStep = (root: HTMLElement, step: number) =>
    fireEvent.click(root.querySelector(`[data-step="${step}"]`)!);
  const clickBtn = (name: string | RegExp) => fireEvent.click(button(name));
  const openRaw = (label: string | RegExp) => {
    clickBtn(label);
    clickBtn(/Open raw viewer/);
  };
  const hasText = (root: HTMLElement, txt: string) =>
    [...root.querySelectorAll("text")].some((t) => t.textContent === txt);
  const callsMatching = (req: FetchMock, key: string, val?: string) =>
    req.mock.calls.filter(([input]) => {
      const p = usageUrl(input).searchParams;
      return val === undefined ? p.has(key) : p.get(key) === val;
    });
  const cnt = (req: FetchMock, key: string, val?: string) => callsMatching(req, key, val).length;
  const lastAborted = (req: FetchMock, key: string, val?: string) =>
    callsMatching(req, key, val).at(-1)?.[1]?.signal?.aborted;
  const findAlert = async (text?: string) => {
    const alert = await screen.findByRole("alert");
    if (text) expect(alert.textContent).toContain(text);
    return alert;
  };
  const alertClick = async (name: string) =>
    fireEvent.click(within(await screen.findByRole("alert")).getByRole("button", { name }));
  const copyBtn = () => screen.getByRole<HTMLButtonElement>("button", { name: "Copy" });
  type RouteFn = (p: URLSearchParams) => Response | Promise<Response>;
  async function mountPaged(older: RouteFn) {
    const mainOpts = { hasOlder: true, nextBeforeStep: 61, browser: ctxBrowser(120, 2) };
    const request = ctxFetch((p) => {
      if (p.has("beforeStep")) return older(p);
      const step = p.get("step");
      if (step) return page(Number(step), Number(step), { browser: ctxBrowser(Number(step)) });
      return page(61, 120, mainOpts);
    });
    const view = renderCtx(request);
    await screen.findByRole("button", { name: /Load older/ });
    return { ...view, request };
  }
  it("reserves the duration axis for multi-hour step labels", async () => {
    const timing = { ...ctxTiming, available: true, mode: "2-part" as const };
    renderCtx(ctxFetch(() => res([ctxStep(1, { durationMs: 10_800_000 })], { timing })));
    const axis = (await screen.findByText("10800s")).closest("svg");
    expect(Number(axis?.getAttribute("width"))).toBeGreaterThanOrEqual(52);
  });

  it("renders Codex elapsed timing as Model & other + Elapsed without 0 calls or an empty Duration toggle", async () => {
    const timing: SessionContextResponse["timing"] = {
      ...ctxTiming,
      available: true,
      mode: "2-part",
      basis: "elapsed",
      totalActiveMs: 100_000,
      decodeMs: 53_100,
      decodeCalls: 0,
      toolMs: 46_900,
      toolRuns: 12,
    };
    const codexStep = {
      ...ctxStep(1),
      durationMs: null,
      ttftMs: null,
      decodeMs: null,
      toolMs: null,
    };
    const request = ctxFetch(() =>
      res([codexStep], {
        sourceKind: "codex",
        timing,
        summary: { ...ctxSummary, totalTurns: 2 },
      }),
    );
    const { unmount } = renderCtx(request);
    const modelRow = (
      await screen.findByText("Model & other", { exact: true })
    ).closest<HTMLElement>(".ctx-tg-row")!;
    expect(within(modelRow).getByText("53.1%")).toBeTruthy();
    expect(within(modelRow).queryByText(/calls/)).toBeNull();
    expect(screen.getByText("Observed · 2 turns · 12 tools")).toBeTruthy();
    expect(screen.getByText("Elapsed")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Duration" })).toBeNull();
    unmount();
  });
  it("renders partial timing without a fake 100% ring or percentage", async () => {
    const timing: SessionContextResponse["timing"] = {
      ...ctxTiming,
      available: true,
      mode: "2-part",
      basis: "partial",
      totalActiveMs: 42_000,
      decodeMs: null,
      decodeCalls: 0,
      toolMs: 42_000,
      toolRuns: 7,
    };
    const codexStep = {
      ...ctxStep(1),
      durationMs: null,
      ttftMs: null,
      decodeMs: null,
      toolMs: null,
    };
    const request = ctxFetch(() => res([codexStep], { sourceKind: "codex", timing }));
    const { container, unmount } = renderCtx(request);
    const toolRow = (await screen.findByText("Tool runs", { exact: true })).closest<HTMLElement>(
      ".ctx-tg-row",
    )!;
    const timingPane = container.querySelector<HTMLElement>('section[aria-label="Timing stats"]')!;
    expect(within(toolRow).getByText("42s · 7 runs")).toBeTruthy();
    expect(within(toolRow).getByText("—")).toBeTruthy();
    expect(within(timingPane).queryByText("100.0%")).toBeNull();
    expect(within(timingPane).queryByText("100%")).toBeNull();
    expect(within(timingPane).getByText("Partial · 7 tools · model n/a")).toBeTruthy();
    expect(within(timingPane).getByText("Partial")).toBeTruthy();
    unmount();
  });
  it("keeps retired epochs reachable while current Codex context is unavailable, scopes requests and raw items, surfaces the retention cap, and resets on agent switches", async () => {
    const retiredEpochs: SessionContextResponse["epochs"] = Array.from({ length: 15 }, (_, i) => ({
      id: `epoch-${i}`,
      current: false,
      backend: "pi",
      model: "model-a",
      clearedAt: Date.UTC(2026, 4, 22, 10, 0),
      lastPromptTokens: 2_000 + i,
    }));
    const epochs: SessionContextResponse["epochs"] = [
      { ...currentEpoch, backend: "codex" },
      ...retiredEpochs,
    ];
    const unavailableCurrent = mkCtx([], {
      status: "unavailable",
      sourceKind: "codex",
      statusReason: "No verified Codex usage available.",
      clearCount: 17,
      epochs,
    });
    const retiredSummary = {
      ...ctxSummary,
      totalSteps: 2,
      totalTurns: 2,
      compactionCount: 1,
    };
    const request = ctxFetch((p) => {
      if (p.has("itemId")) return Response.json(rawBody(p));
      if (p.get("agentId") === "agent-b") return res([ctxStep(1)], { agent: "agent-b" });
      if (p.get("epochId") === "epoch-1") return new Response(null, { status: 404 });
      if (p.get("epochId") === "epoch-0") {
        const step = Number(p.get("step") ?? 2);
        const browser = { ...ctxBrowser(step), isLive: step === 2 };
        return res(two(), {
          clearCount: 17,
          selectedEpochId: "epoch-0",
          epochs,
          summary: retiredSummary,
          browser,
        });
      }
      return Response.json(unavailableCurrent);
    });
    const { container, unmount } = renderCtx(request);
    expect(await screen.findByText("No verified Codex usage available.")).toBeTruthy();
    const epochSelect = () =>
      screen.getByRole<HTMLSelectElement>("combobox", { name: "Context epoch" });
    expect(epochSelect().options).toHaveLength(16);
    expect(new Set([...epochSelect().options].map((option) => option.textContent)).size).toBe(16);
    expect(epochSelect().value).toBe("current");
    expect(screen.getByText("Cleared 17× · recent 15")).toBeTruthy();

    fireEvent.change(epochSelect(), { target: { value: "epoch-1" } });
    await waitFor(() => expect(lastQuery(request).epochId).toBe("epoch-1"));
    await waitFor(() => expect(lastQuery(request).epochId).toBeUndefined());
    expect(await screen.findByText("No verified Codex usage available.")).toBeTruthy();
    expect(epochSelect().value).toBe("current");

    fireEvent.change(epochSelect(), { target: { value: "epoch-0" } });
    expect(await screen.findByText("label-2")).toBeTruthy();
    expect(lastQuery(request).epochId).toBe("epoch-0");
    expect(hits(container)).toEqual(["1", "2"]);
    expect(screen.getByText("Final · Turn 2 · Step 2")).toBeTruthy();
    clickStep(container, 1);
    expect(await screen.findByText("label-1")).toBeTruthy();
    clickBtn("Back to final step");
    expect(await screen.findByText("label-2")).toBeTruthy();

    openRaw(/label-2/);
    expect(await screen.findByText("raw-2")).toBeTruthy();
    const rawCall = callsMatching(request, "itemId").at(-1)!;
    expect(usageUrl(rawCall[0]).searchParams.get("epochId")).toBe("epoch-0");

    fireEvent.change(epochSelect(), { target: { value: "current" } });
    expect(await screen.findByText("No verified Codex usage available.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Back to browser/ })).toBeNull();
    expect(epochSelect().value).toBe("current");

    fireEvent.change(epochSelect(), { target: { value: "epoch-0" } });
    expect(await screen.findByText("label-2")).toBeTruthy();
    clickBtn("Agent B");
    expect(await screen.findByText("label-1")).toBeTruthy();
    await waitFor(() => expect(lastQuery(request).agentId).toBe("agent-b"));
    expect(lastQuery(request).epochId).toBeUndefined();
    expect(screen.queryByRole("combobox", { name: "Context epoch" })).toBeNull();

    clickBtn("Agent A");
    expect(await screen.findByText("No verified Codex usage available.")).toBeTruthy();
    expect(lastQuery(request).epochId).toBeUndefined();
    expect(epochSelect().value).toBe("current");
    unmount();
  });
  it("rolls changed whole-session KPIs on agent, epoch, and manual refresh results", async () => {
    const retiredEpoch = {
      ...currentEpoch,
      id: "retired",
      current: false,
      clearedAt: Date.UTC(2026, 4, 22),
    };
    const agentReady = deferred();
    let refreshed = false;
    const request = ctxFetch((p) => {
      const agent = p.get("agentId") ?? "agent-a";
      const selectedEpochId = p.get("epochId") ?? "current";
      const scale = refreshed ? 4 : selectedEpochId === "retired" ? 3 : agent === "agent-b" ? 2 : 1;
      const response = res(two(), {
        agent,
        selectedEpochId,
        epochs: [currentEpoch, retiredEpoch],
        clearCount: 1,
        summary: {
          ...ctxSummary,
          cumulativeTotal: 54_000 * scale,
          livePromptTokens: 12_000 * scale,
          cumulativeCacheRead: 37_000 * scale,
          cumulativeInput: 16_000 * scale,
          cumulativeOutput: 1_000 * scale,
          peakPromptTokens: 24_000 * scale,
          cacheHitRate: (40 + 10 * scale) / 100,
          compactionCount: scale,
          contextEditCount: 2 * scale,
        },
        timing: { ...ctxTiming, tps: 90 * scale },
      });
      return agent === "agent-b" && selectedEpochId === "current"
        ? agentReady.promise.then(() => response)
        : response;
    });
    const { rerender } = renderCtx(request);
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query !== "(prefers-reduced-motion: reduce)",
    }));
    const tokens = () => within(screen.getByRole("region", { name: "Session tokens" }));
    const timing = () => within(screen.getByRole("region", { name: "Timing stats" }));
    const assertKpis = (scale: number, rolling = true) => {
      for (const value of [
        `${54 * scale}k`,
        `${12 * scale}k`,
        `${37 * scale}k`,
        `${17 * scale}k`,
        `${24 * scale}k`,
        `Cache hit ${40 + 10 * scale}.0%`,
        `${scale} ✂ · ${2 * scale} E`,
      ]) {
        const text = tokens().getByText(value, { exact: true });
        expect(!!text.parentElement?.querySelector('[aria-hidden="true"]')).toBe(rolling);
      }
      const tps = timing().getByText(`TPS ${90 * scale} tok/s`, { exact: true });
      expect(!!tps.parentElement?.querySelector('[aria-hidden="true"]')).toBe(rolling);
    };
    await screen.findByText("54k");
    assertKpis(1, false);

    clickBtn("Agent B");
    expect(screen.getByText("Loading session context…")).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Session tokens" })).toBeNull();
    agentReady.resolve();
    await screen.findByText("108k");
    assertKpis(2);
    expect(lastQuery(request)).toEqual({ agentId: "agent-b" });

    fireEvent.change(screen.getByRole("combobox", { name: "Context epoch" }), {
      target: { value: "retired" },
    });
    await screen.findByText("162k");
    assertKpis(3);
    expect(lastQuery(request)).toEqual({ agentId: "agent-b", epochId: "retired" });

    refreshed = true;
    rerender(ctxEl(ctxAgents, true, 1));
    await screen.findByText("216k");
    assertKpis(4);
    expect(lastQuery(request)).toEqual({ agentId: "agent-b", epochId: "retired" });
  });
  it("live agents prop is authoritative and inspected raw viewer survives an unrelated agent turn end", async () => {
    const request = ctxFetch((p) => {
      if (p.has("itemId")) return Response.json(rawBody(p));
      return p.get("agentId") === "agent-b" ? res(two(), { agent: "agent-b" }) : res(two());
    });
    const busyB = (busy: boolean) => [
      { ...ctxAgents[0], busy: false },
      { ...ctxAgents[1], busy },
    ];
    const { rerender } = renderCtx(request, busyB(true));
    expect(await screen.findByText("label-2")).toBeTruthy();
    expect(screen.getByRole("group", { name: "Workspace agent" })).toBeTruthy();
    rerender(ctxEl([ctxAgents[0]]));
    expect(screen.queryByRole("group", { name: "Workspace agent" })).toBeNull();
    rerender(ctxEl(ctxAgents));
    clickBtn("Agent B");
    await waitFor(() => expect(lastQuery(request).agentId).toBe("agent-b"));
    rerender(ctxEl([ctxAgents[0]]));
    await waitFor(() => expect(lastQuery(request).agentId).toBe("agent-a"));
    rerender(ctxEl([]));
    await waitFor(() => expect(lastQuery(request).agentId).toBeUndefined());
    expect(screen.queryByRole("group", { name: "Workspace agent" })).toBeNull();
    expect(await screen.findByText("label-2")).toBeTruthy();
    rerender(ctxEl(busyB(true)));
    expect(await screen.findByRole("button", { name: /label-2/ })).toBeTruthy();
    openRaw(/label-2/);
    expect(await screen.findByText("raw-2")).toBeTruthy();
    const calls = request.mock.calls.length;
    rerender(ctxEl(busyB(false)));
    expect(screen.getByText("raw-2")).toBeTruthy();
    expect(request.mock.calls.length).toBe(calls);
  });
  it("reveals an unloaded older step over multiple pages", async () => {
    const cursors: (string | null)[] = [];
    const olderD = (p: URLSearchParams) => {
      cursors.push(p.get("beforeStep"));
      return p.get("beforeStep") === "61"
        ? page(31, 60, { hasOlder: true, nextBeforeStep: 31 })
        : page(1, 30);
    };
    const { container: containerD, unmount: unmountD } = await mountPaged(olderD);
    clickBtn(/label-120/);
    expect(screen.getByText("preview-120")).toBeTruthy();
    await waitFor(() => expect(hits(containerD)).toContain("2"));
    expect(cursors).toContain("31");
    expect(hits(containerD)).toContain("61");
    expect(screen.getByText("preview-120")).toBeTruthy();
    expect(hasText(containerD, "S2")).toBe(true);
    unmountD();
  });
  it("keeps cached steps on failure and refreshes after retry and reconnect", async () => {
    let phase: "init" | "fail" | "live3" | "live4" = "init";
    const busyAgents = (busy: boolean) => [{ ...ctxAgents[0], busy }, ctxAgents[1]];
    const request = ctxFetch((p) => {
      if (p.get("step") === "1") return res(two(), { browser: ctxBrowser(1) });
      if (phase === "fail") return new Response(null, { status: 503 });
      return res(range(1, phase === "init" ? 2 : phase === "live3" ? 3 : 4));
    });
    const { container, rerender } = renderCtx(request, busyAgents(true));
    expect(await screen.findByText("label-2")).toBeTruthy();
    clickStep(container, 1);
    expect(await screen.findByText("label-1")).toBeTruthy();
    clickStep(container, 2);
    phase = "fail";
    rerender(ctxEl(busyAgents(false)));
    await findAlert("HTTP 503");
    expect(screen.getByText("label-2")).toBeTruthy();
    const before = cnt(request, "step", "1");
    clickStep(container, 1);
    expect(screen.getByText("label-1")).toBeTruthy();
    expect(cnt(request, "step", "1")).toBe(before);

    clickStep(container, 2);
    phase = "live3";
    await alertClick("Retry");
    expect(await screen.findByText("label-3")).toBeTruthy();
    phase = "live4";
    rerender(ctxEl(busyAgents(false), false));
    rerender(ctxEl(busyAgents(false), true));
    expect(await screen.findByText("label-4")).toBeTruthy();
  });
  it.each([
    ["sourceKind change", "60", () => paged(60, 60, { sourceKind: "acp-transcript" })],
    ["different sessionKey", "1", () => paged(1, 60, { sessionKey: "sess-new" })],
    ["totalSteps shrinks (120 -> 140 -> 130)", "1", () => paged(1, 30, { totalSteps: 130 }), true],
  ])(
    "rejects Load older guard (%s), offers Refresh, and keeps Load older and range",
    async (
      _name: string,
      forbidden: string,
      pageBody: () => SessionContextResponse,
      shrink?: boolean,
    ) => {
      const older = (p: URLSearchParams) =>
        shrink && p.get("beforeStep") === "61"
          ? page(31, 60, { hasOlder: true, nextBeforeStep: 31, totalSteps: 140 })
          : Response.json(pageBody());
      const { container } = await mountPaged(older);
      clickBtn(/Load older/);
      if (shrink) {
        await waitFor(() => expect(hits(container)).toContain("31"));
        clickBtn(/Load older/);
      }
      const alert = await findAlert("Session source changed — refresh to reload");
      expect(within(alert).queryByRole("button", { name: "Retry" })).toBeNull();
      expect(within(alert).getByRole("button", { name: "Refresh" })).toBeTruthy();
      expect(screen.getByRole("button", { name: /Load older/ })).toBeTruthy();
      expect(hits(container)).not.toContain(forbidden);
      expect(hits(container)).toContain(shrink ? "31" : "61");
      expect(hits(container)).toContain("120");
    },
  );
  it("retains the view with inline Retry when Load older fails transiently", async () => {
    let failOlder = true;
    const { container } = await mountPaged(() => {
      if (!failOlder) return page(60, 60);
      failOlder = false;
      return new Response(null, { status: 503 });
    });
    clickBtn(/Load older/);
    await findAlert("HTTP 503");
    expect(screen.getByText("label-120")).toBeTruthy();
    await alertClick("Retry");
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    expect(hits(container)).toContain("60");
  });
  it("rejects a step response after a sessionKey mismatch, keeps the old browser, and offers Refresh", async () => {
    const mismatch = { sessionKey: "sess-new", browser: ctxBrowser(1) };
    const sessA = { sessionKey: "sess-a" };
    const request = ctxFetch((p) =>
      p.get("step") === "1" ? res(two(), mismatch) : res(two(), sessA),
    );
    const { container, unmount } = renderCtx(request);
    expect(await screen.findByText("label-2")).toBeTruthy();
    clickStep(container, 1);
    const alert = await findAlert("Session source changed — refresh to reload");
    expect(screen.getByText("label-2")).toBeTruthy();
    expect(screen.queryByText("label-1")).toBeNull();
    expect(within(alert).queryByRole("button", { name: "Retry" })).toBeNull();
    clickStep(container, 1);
    await findAlert("Session source changed — refresh to reload");
    expect(cnt(request, "step", "1")).toBe(2);
    await alertClick("Refresh");
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    expect(screen.getByText("label-2")).toBeTruthy();
    unmount();
    let reset = false,
      fail98 = true;
    const mainOpts = { totalSteps: 100, hasOlder: true, nextBeforeStep: 61, sessionKey: "sess-1" };
    const request2 = ctxFetch((p) => {
      if (p.get("step") === "98") {
        if (fail98) {
          fail98 = false;
          return new Response(null, { status: 503 });
        }
        return res([ctxStep(98)], { browser: ctxBrowser(98), sessionKey: "sess-1" });
      }
      if (p.get("step") === "99") return Response.json(stepOutBody, { status: 400 });
      if (reset) return res(range(1, 5), { totalSteps: 5, sessionKey: "sess-2" });
      return res(range(61, 100), mainOpts);
    });
    const view2 = renderCtx(request2);
    expect(await screen.findByText("label-100")).toBeTruthy();
    clickStep(view2.container, 98);
    const transient = await findAlert("HTTP 503");
    expect(within(transient).queryByRole("button", { name: "Refresh" })).toBeNull();
    await alertClick("Retry");
    expect(await screen.findByText("label-98")).toBeTruthy();
    reset = true;
    clickStep(view2.container, 99);
    const resetAlert = await findAlert("refresh to reload");
    expect(within(resetAlert).queryByRole("button", { name: "Retry" })).toBeNull();
    expect(screen.getByText("label-98")).toBeTruthy();
    await alertClick("Refresh");
    expect(await screen.findByText("label-5")).toBeTruthy();
    expect(hits(view2.container)).toEqual(["1", "2", "3", "4", "5"]);
  });
  it("refreshes measured Codex steps when the prompt can no longer be reconstructed", async () => {
    let changed = false;
    const view = renderCtx(
      ctxFetch(() =>
        res(changed ? range(1, 3) : two(), {
          sourceKind: "codex",
          sessionKey: "thread",
          ...(changed && {
            browser: null,
            partial: true,
            statusReason: "Prompt history unavailable.",
          }),
        }),
      ),
    );
    await screen.findByText("label-2");
    changed = true;
    view.rerender(ctxEl(ctxAgents, true, 1));
    await waitFor(() => expect(hits(view.container)).toEqual(["1", "2", "3"]));
    expect(screen.queryByText("label-2")).toBeNull();
    expect(screen.getByText("Prompt history unavailable.")).toBeTruthy();
  });
  it("ACP ledger fallback suppresses bands/tooltips and keeps selection local, and step fetch 503 with a null browser offers Retry before Back aborts pending raw", async () => {
    const acpPatch = { turn: null, categories: [], unestimatedTokens: 1000 };
    const steps = [1, 2].map((n) => ctxStep(n, acpPatch));
    const request = ctxFetch(() =>
      res(steps, { status: "fallback", sourceKind: "acp-usage-fallback", browser: null }),
    );
    const { container, unmount } = renderCtx(request);
    await waitFor(() => expect(container.querySelectorAll(".ctx-tl-hit")).toHaveLength(2));
    expect(container.querySelectorAll(".ctx-tl-turn-pill")).toHaveLength(0);
    expect(container.textContent).not.toContain("Turn ");
    expect(await screen.findByText("Measured prompt")).toBeTruthy();
    const hit1 = container.querySelector('.ctx-tl-hit[data-step="1"]')!;
    fireEvent.mouseEnter(hit1);
    expect(container.querySelector(".ctx-tip")?.textContent).toContain("Step 1");
    expect(container.querySelector(".ctx-tip")?.textContent).not.toContain("Turn ");
    const calls = request.mock.calls.length;
    fireEvent.click(hit1);
    expect(request.mock.calls.length).toBe(calls);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(hasText(container, "S1")).toBe(true);
    unmount();
    let failedS = false;
    const rawDS = deferred<Response>();
    const requestS = ctxFetch((p) => {
      if (p.has("itemId")) return rawDS.promise;
      if (p.get("step") === "1") {
        if (!failedS) {
          failedS = true;
          return new Response(null, { status: 503 });
        }
        return res([ctxStep(1)], { browser: ctxBrowser(1) });
      }
      return res(two(), { browser: null, partial: true });
    });
    const { container: containerS } = renderCtx(requestS);
    expect(await screen.findByText("No browser snapshot for this session yet.")).toBeTruthy();
    clickStep(containerS, 1);
    await findAlert("Could not load step");
    await alertClick("Retry");
    expect(lastQuery(requestS).step).toBe("1");
    fireEvent.click(await screen.findByRole("button", { name: /Tool Results/ }));
    expect(await screen.findByText("label-1")).toBeTruthy();
    openRaw(/label-1/);
    clickBtn(/Back to browser/);
    expect(lastAborted(requestS, "itemId")).toBe(true);
    expect(screen.queryByRole("button", { name: /Back to browser/ })).toBeNull();
  });
  it("raw viewer rejects an itemId-mismatched body with Retry and Copy disabled, then recovers and copies large payloads intact", async () => {
    let attempt = 0;
    const request = ctxFetch((p) => {
      if (p.has("itemId")) {
        attempt += 1;
        return attempt === 1
          ? Response.json(rawBody(p, "wrong-body", { itemId: "other-item" }))
          : Response.json(rawBody(p, "valid-raw-body", { truncated: true }));
      }
      return res(two());
    });
    const { unmount } = renderCtx(request);
    expect(await screen.findByRole("button", { name: /label-2/ })).toBeTruthy();
    openRaw(/label-2/);
    await findAlert("Item response mismatch");
    expect(screen.queryByText("wrong-body")).toBeNull();
    expect(copyBtn().disabled).toBe(true);
    await alertClick("Retry");
    expect(await screen.findByText("valid-raw-body")).toBeTruthy();
    expect(await screen.findByText(/truncated/)).toBeTruthy();
    expect(copyBtn().disabled).toBe(false);
    unmount();

    const content = "x\n".repeat(2000);
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    const requestU = ctxFetch((p) =>
      p.has("itemId") ? Response.json(rawBody(p, content, { lineCount: 2001 })) : res(two()),
    );
    renderCtx(requestU);
    expect(await screen.findByRole("button", { name: /label-2/ })).toBeTruthy();
    openRaw(/label-2/);
    await waitFor(() => expect(copyBtn().disabled).toBe(false));
    clickBtn("Copy");
    await waitFor(() => expect(writeText).toHaveBeenCalledExactlyOnceWith(content));
  });
  it("raw viewer rejects a replacement-session body, offers Refresh, and does not render the secret", async () => {
    let swapped = false;
    const acpBrowser = (label: string) => {
      const browser = ctxBrowser(1);
      browser.categories[0].items = [ctxItem(1, { id: "acp:0", label })];
      return browser;
    };
    const acpOpts = (sessionKey: string, logical: string, label: string) => ({
      sourceKind: "acp-transcript" as const,
      sessionKey,
      logicalSessionKey: logical,
      browser: acpBrowser(label),
    });
    const request = ctxFetch((p) => {
      if (p.has("itemId"))
        return Response.json(
          rawBody(p, "replacement-session-secret", {
            source: "acp-transcript",
            sessionKey: "acp-uuid-2",
            step: 1,
          }),
        );
      return swapped
        ? res([ctxStep(1)], acpOpts("acp-uuid-2", "pi-2", "new-acp-item"))
        : res([ctxStep(1)], acpOpts("acp-uuid-1", "pi-1", "old-acp-item"));
    });
    renderCtx(request);
    expect(await screen.findByRole("button", { name: /old-acp-item/ })).toBeTruthy();
    clickBtn(/old-acp-item/);
    swapped = true;
    clickBtn(/Open raw viewer/);
    const alert = await findAlert("Session source changed — refresh to reload");
    expect(screen.queryByText("replacement-session-secret")).toBeNull();
    expect(copyBtn().disabled).toBe(true);
    expect(within(alert).queryByRole("button", { name: "Retry" })).toBeNull();
    await alertClick("Refresh");
    expect(await screen.findByText("new-acp-item")).toBeTruthy();
  });
  it("raw viewer offers Refresh when the item returns step_out_of_range after the session shrinks", async () => {
    let shrunk = false;
    const request = ctxFetch((p) => {
      if (p.has("itemId")) return Response.json(stepOutBody, { status: 400 });
      return res(shrunk ? [ctxStep(1)] : two(), { sessionKey: "sess-1" });
    });
    const { container } = renderCtx(request);
    expect(await screen.findByRole("button", { name: /label-2/ })).toBeTruthy();
    clickBtn(/label-2/);
    shrunk = true;
    clickBtn(/Open raw viewer/);
    const alert = await findAlert("refresh to reload");
    expect(within(alert).queryByRole("button", { name: "Retry" })).toBeNull();
    expect(copyBtn().disabled).toBe(true);
    await alertClick("Refresh");
    expect(await screen.findByText("label-1")).toBeTruthy();
    expect(hits(container)).toEqual(["1"]);
  });
  it("reopens from cached snapshot without flashing loading and still replaces it on a session swap", async () => {
    const refreshReply = deferred<Response>();
    let phase: "initial" | "reopen" = "initial";
    const request = ctxFetch(() => {
      if (phase === "initial") return res(two(), { sessionKey: "pi-1" });
      return refreshReply.promise;
    });
    const first = renderCtx(request);
    expect(await screen.findByText("label-2")).toBeTruthy();
    first.unmount();

    phase = "reopen";
    renderCtx(request);
    expect(screen.queryByText("Loading session context…")).toBeNull();
    expect(screen.getByText("label-2")).toBeTruthy();

    refreshReply.resolve(
      res([ctxStep(1)], {
        sourceKind: "codex",
        sessionKey: "codex-1",
        browser: {
          ...ctxBrowser(1),
          categories: [{ ...cat, items: [ctxItem(1, { label: "codex-item" })] }],
        },
      }),
    );
    expect(await screen.findByText("codex-item")).toBeTruthy();
    expect(screen.getByText("Codex rollout")).toBeTruthy();
  });
  it("slices Tool Results by recent 3 steps / top 10 largest, searches all items, and lazily fetches missing previews", async () => {
    const items = Array.from({ length: 12 }, (_, idx) => {
      const step = idx + 1;
      return ctxItem(step, {
        estimatedTokens: step === 1 ? 9000 : step * 100,
        preview: step >= 10 ? `inline-preview-${step}` : undefined,
      });
    });
    const browser: CtxBrowser = {
      step: 12,
      isLive: true,
      measuredPromptTokens: 12_000,
      estimatedTotalTokens: 12_000,
      unestimatedTokens: 0,
      categories: [{ ...cat, items }],
    };
    const request = ctxFetch((p) => {
      if (p.has("itemId")) {
        return Response.json(rawBody(p, "lazy-preview-body", { step: 1 }));
      }
      return res(range(1, 12), { browser });
    });
    const { container } = renderCtx(request);
    await screen.findByText("label-12");
    const visibleLabels = () =>
      [...container.querySelectorAll(".ctx-item-label")].map((el) => el.textContent?.trim());

    expect(visibleLabels()).toEqual(["label-12", "label-11", "label-10"]);
    clickBtn("Load more (9)");
    expect(visibleLabels()).toHaveLength(12);
    expect(screen.queryByRole("button", { name: /^Load more/ })).toBeNull();

    clickBtn("Newest");
    expect(visibleLabels()).toHaveLength(10);
    expect(visibleLabels()[0]).toBe("label-1");
    expect(screen.getByRole("button", { name: "Load more (2)" })).toBeTruthy();

    clickBtn(/label-1\b/);
    expect(await screen.findByText("lazy-preview-body")).toBeTruthy();
    expect(cnt(request, "itemId", "item-1")).toBe(1);
    clickBtn(/label-1\b/);
    clickBtn(/label-1\b/);
    expect(await screen.findByText("lazy-preview-body")).toBeTruthy();
    expect(cnt(request, "itemId", "item-1")).toBe(1);

    clickBtn("Largest");
    expect(visibleLabels()).toEqual(["label-12", "label-11", "label-10"]);
    fireEvent.change(screen.getByRole("textbox", { name: "Filter by tool or arguments" }), {
      target: { value: "label-2" },
    });
    expect(visibleLabels()).toEqual(["label-2"]);
  });
  it("recovers aborted lazy previews on A -> B -> A and raw -> back, and clears cache on 401", async () => {
    const items = [
      ctxItem(1, { preview: undefined }),
      ctxItem(2, { preview: undefined }),
      ctxItem(3, { preview: "eager-3" }),
    ];
    const browser: CtxBrowser = {
      step: 3,
      isLive: true,
      measuredPromptTokens: 3000,
      estimatedTotalTokens: 3000,
      unestimatedTokens: 0,
      categories: [{ ...cat, items }],
    };
    const item1First = deferred<Response>();
    const item1Retry = deferred<Response>();
    const item2First = deferred<Response>();
    let item1Calls = 0;
    let deny = false;
    const request = ctxFetch((p) => {
      if (deny) return new Response(null, { status: 401 });
      if (p.get("itemId") === "item-1") {
        item1Calls += 1;
        return item1Calls === 1 ? item1First.promise : item1Retry.promise;
      }
      if (p.get("itemId") === "item-2") return item2First.promise;
      return res(range(1, 3), { browser });
    });
    const first = renderCtx(request);
    await screen.findByText("label-3");
    clickBtn(/label-1\b/);
    expect(await screen.findByText("Loading preview…")).toBeTruthy();
    clickBtn(/label-2\b/);
    expect(item1Calls).toBe(1);
    clickBtn(/label-1\b/);
    expect(item1Calls).toBe(2);
    item1Retry.resolve(
      Response.json(rawBody(new URLSearchParams("itemId=item-1"), "recovered-1", { step: 1 })),
    );
    expect(await screen.findByText("recovered-1")).toBeTruthy();
    first.unmount();

    deny = true;
    renderCtx(request);
    await findAlert("HTTP 401");
    expect(screen.queryByText("label-3")).toBeNull();
  });
  it("prefers canonical backend preview on lazy item fetches instead of clipping raw content", async () => {
    const items = [
      ctxItem(1, { preview: undefined, previewKind: "code", language: "bash" }),
      ctxItem(2, { preview: "eager-2" }),
    ];
    const browser: CtxBrowser = {
      step: 2,
      isLive: true,
      measuredPromptTokens: 2000,
      estimatedTotalTokens: 2000,
      unestimatedTokens: 0,
      categories: [{ ...cat, items }],
    };
    const request = ctxFetch((p) => {
      if (p.get("itemId") === "item-1") {
        return Response.json(
          rawBody(p, "[Error]\nfull raw body", {
            step: 1,
            previewKind: "text",
            preview: "canonical preview output",
          }),
        );
      }
      return res(range(1, 2), { browser });
    });
    renderCtx(request);
    await screen.findByText("label-2");
    clickBtn(/label-1\b/);
    expect(await screen.findByText("canonical preview output")).toBeTruthy();
    expect(screen.queryByText("[Error]")).toBeNull();
  });
});
