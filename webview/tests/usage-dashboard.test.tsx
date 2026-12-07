import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { App } from "../src/App";
import * as telemetry from "../src/ui/telemetry";
import { UsageDashboard } from "../src/usage/UsageDashboard";
import { FakeSocket } from "./fakeSocket";
import {
  compaction,
  journeyResponse,
  observation,
  overviewResponse,
  recordsUntil,
  usageUrl,
} from "./usageFixtures";

afterEach(() => vi.unstubAllGlobals());

const button = (name: string | RegExp) => screen.getByRole<HTMLButtonElement>("button", { name });
const click = (name: string | RegExp) => {
  fireEvent.click(button(name));
};
const lastQuery = (request: ReturnType<typeof vi.fn<typeof fetch>>) =>
  Object.fromEntries(usageUrl(request.mock.lastCall![0]).searchParams);
const recordsList = () => screen.findByRole("list", { name: "Recorded observations and events" });
const baseQuery = { range: "30d", unit: "inference", granularity: "day" };
const usageRequest = (records: (query: URLSearchParams) => Response) =>
  vi.fn<typeof fetch>((url) => {
    const { pathname, searchParams } = usageUrl(url);
    return Promise.resolve(
      pathname.endsWith("/overview") ? overviewResponse() : records(searchParams),
    );
  });
function openDashboard(request: typeof fetch) {
  vi.stubGlobal("fetch", request);
  render(<UsageDashboard onClose={vi.fn()} />);
}

it("loads server aggregates only after Usage opens from the sidebar", async () => {
  using record = vi.spyOn(telemetry, "recordTelemetry");
  vi.stubGlobal("WebSocket", FakeSocket);
  const request = vi
    .fn<typeof fetch>()
    .mockResolvedValue(overviewResponse({ incompleteSources: 2, sourcesPending: true }));
  vi.stubGlobal("fetch", request);
  render(<App />);
  expect(request).not.toHaveBeenCalled();
  const opener = button("Usage");
  opener.focus();
  click("Usage");
  expect(await screen.findByText("92.31%")).toBeTruthy();
  const dialog = screen.getByRole("dialog", { name: "Usage dashboard" });
  expect(within(dialog).getByText("2 sources unavailable or partially read")).toBeTruthy();
  expect(within(dialog).getByText("Source scan pending")).toBeTruthy();
  expect(lastQuery(request)).toEqual(baseQuery);
  fireEvent.keyDown(document.activeElement!, { key: "Escape" });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(document.activeElement).toBe(opener);
  expect(record.mock.calls).toEqual([["usage.open", "open"]]);
});

it("does not render a superseded Overview after Records needs authentication, and refreshes explicitly", async () => {
  let finishOverview!: (response: Response) => void;
  const overview = new Promise<Response>((resolve) => (finishOverview = resolve));
  const request = vi
    .fn<typeof fetch>()
    .mockReturnValueOnce(overview)
    .mockResolvedValueOnce(Response.json({ error: "Authentication required" }, { status: 401 }))
    .mockResolvedValueOnce(journeyResponse([]));
  openDashboard(request);
  click("Records");
  expect(await screen.findByText(/Could not load usage/)).toBeTruthy();
  expect(request.mock.calls[0][1]?.signal?.aborted).toBe(true);
  await act(() => Promise.resolve(finishOverview(overviewResponse())));
  expect(screen.queryByText("92.31%")).toBeNull();
  expect(screen.queryByText("No records match these filters.")).toBeNull();
  expect(screen.queryByText("Authentication required")).toBeNull();
  click("Refresh");
  expect(await screen.findByText("No records match these filters.")).toBeTruthy();
  expect(lastQuery(request)).toEqual({ ...baseQuery, page: "1", refresh: "1" });
});

it("keeps records newest-first with exact filter identity and does not price an undated compaction", async () => {
  const other = {
    ...observation,
    model: "Other model",
    sessionId: "different-session",
    timestamp: observation.timestamp + 90_000,
  };
  const request = usageRequest(() => journeyResponse([other, observation, compaction]));
  openDashboard(request);
  click("Records");
  const rows = within(await recordsList()).getAllByRole("listitem");
  expect(rows.map((row) => row.querySelector("summary")?.firstElementChild?.textContent)).toEqual([
    "Other model",
    "example-model",
    "Context compacted",
  ]);
  expect(rows[2].querySelector("time")).toBeNull();
  expect(within(rows[2]).queryByText("Price")).toBeNull();
  rows[0].querySelector("details")!.open = true;
  rows[1].querySelector("details")!.open = true;
  expect(within(rows[1]).getByText("API-equivalent: $0.125 USD (as of 2026-06-01)")).toBeTruthy();
  fireEvent.click(within(rows[0]).getByRole("button", { name: "different-session" }));
  expect(lastQuery(request)).toEqual({ ...baseQuery, page: "1", session: "different-session" });
  click("Remove session filter: different-session");
  expect(lastQuery(request)).toEqual({ ...baseQuery, page: "1" });
  await recordsList();
});

it("pins the Records window while paging and acquires a new window on explicit refresh", async () => {
  const refreshedUntil = recordsUntil + 86_400_000;
  const request = usageRequest((query) => {
    const page = Number(query.get("page"));
    const until = query.has("refresh")
      ? refreshedUntil
      : Number(query.get("until") ?? recordsUntil);
    return journeyResponse([{ ...observation, model: `result-${page}` }], {
      page,
      total: 91,
      until,
    });
  });
  openDashboard(request);
  click("Records");
  await screen.findByText("result-1");
  expect(button("Previous").disabled).toBe(true);
  click("Last");
  await screen.findByText("result-4");
  expect(button("Next").disabled).toBe(true);
  expect(lastQuery(request)).toEqual({ ...baseQuery, page: "4", until: String(recordsUntil) });
  click("Refresh");
  await screen.findByText("result-1");
  expect(lastQuery(request)).toEqual({ ...baseQuery, page: "1", refresh: "1" });
  click("Next");
  await screen.findByText("result-2");
  expect(lastQuery(request)).toEqual({ ...baseQuery, page: "2", until: String(refreshedUntil) });
});

it.each([false, true])(
  "keeps filters and the UTC pin on exact panel-session drilldown (failed: %s)",
  async (failed) => {
    using record = vi.spyOn(telemetry, "recordTelemetry");
    const request = usageRequest(() =>
      failed ? new Response(null, { status: 503 }) : journeyResponse([observation]),
    );
    openDashboard(request);
    await screen.findByRole("heading", { name: "Top sessions" });
    fireEvent.click(screen.getByText("Filters", { exact: true }));
    fireEvent.change(screen.getByRole("combobox", { name: "Source" }), { target: { value: "pi" } });
    fireEvent.change(screen.getByRole("textbox", { name: "Workspace contains" }), {
      target: { value: "Design" },
    });
    click("Apply changes");
    expect(button(/^Design workspace/).disabled).toBe(true);
    await screen.findByRole("button", { name: "Remove workspace filter: Design" });
    click(/^Design workspace/);
    if (failed) await screen.findByText(/Could not load usage/);
    else expect(within(await recordsList()).getByText("example-model")).toBeTruthy();
    const pinned = { ...baseQuery, workspace: "Design", source: "pi", until: String(recordsUntil) };
    expect(lastQuery(request)).toEqual({
      ...pinned,
      page: "1",
      workspaceId: observation.workspaceId,
    });
    click("Overview");
    await screen.findByRole("heading", { name: "Top sessions" });
    expect(lastQuery(request)).toEqual(pinned);
    click("Records");
    await act(() => Promise.resolve());
    click("Records");
    expect(record.mock.calls).toEqual([["usage.records"], ["usage.records"]]);
  },
);

it("uses an available reporting unit and drops hour granularity when the UTC window grows", async () => {
  const request = vi.fn<typeof fetch>(() =>
    Promise.resolve(overviewResponse({ availableUnits: ["turn"] })),
  );
  openDashboard(request);
  await screen.findByText("Turn records");
  expect(request.mock.calls.map(([url]) => usageUrl(url).searchParams.get("unit"))).toEqual([
    "inference",
    "turn",
  ]);
  const range = screen.getByRole("combobox", { name: "Window (UTC)" });
  const granularity = screen.getByRole<HTMLSelectElement>("combobox", { name: "Granularity" });
  fireEvent.change(range, { target: { value: "24h" } });
  expect(lastQuery(request)).toEqual({ range: "24h", unit: "turn", granularity: "hour" });
  fireEvent.change(range, { target: { value: "90d" } });
  expect(lastQuery(request)).toEqual({ range: "90d", unit: "turn", granularity: "day" });
  expect(granularity.disabled).toBe(true);
  await screen.findByText("Turn records");
});
