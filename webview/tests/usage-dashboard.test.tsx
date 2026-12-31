import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { App } from "../src/App";
import { UsageDashboard, clearUsageOverviewCache } from "../src/usage/UsageDashboard";
import { FakeSocket, initFrame } from "./fakeSocket";
import { deferred } from "./helpers/deferred";
import { workspace } from "./helpers/fixtures";
import { overview, overviewResponse, usageUrl } from "./usageFixtures";
afterEach(() => {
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
