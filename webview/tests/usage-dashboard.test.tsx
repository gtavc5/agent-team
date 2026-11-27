import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { App } from "../src/App";
import { ICONS } from "../src/panels/Icon";
import { formatRecordTime, UsageDashboard } from "../src/usage/UsageDashboard";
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

it("opens Usage from the sidebar and displays server aggregates and distinct price bases", async () => {
  vi.stubGlobal("WebSocket", FakeSocket);
  const request = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(overviewResponse({ incompleteSources: 2, sourcesPending: true }));
  vi.stubGlobal("fetch", request);
  render(<App />);
  expect(request).not.toHaveBeenCalled();
  const opener = screen.getByRole("button", { name: "Usage" });
  opener.focus();
  fireEvent.click(opener);
  const dialog = within(screen.getByRole("dialog", { name: "Usage dashboard" }));
  expect(dialog.getByRole("group", { name: "Usage views" }).classList).toContain("bp-views");
  expect(dialog.getByRole("button", { name: "Overview" }).classList).not.toContain("btn-secondary");
  expect(dialog.getByText("Loading usage…")).toBeTruthy();
  expect(await dialog.findByText("92.31%")).toBeTruthy();
  expect(dialog.getByText("2 of 2 records with prompt tokens")).toBeTruthy();
  expect(dialog.getByText(/Inferences with ≥96% cache reads: 50%/).textContent).toContain(
    "1 of 2 eligible",
  );
  expect(dialog.getByText("API-equivalent estimate").nextElementSibling?.textContent).toBe(
    "$0.125",
  );
  expect(dialog.getByText("1 of 2 records priced")).toBeTruthy();
  expect(dialog.queryByText("Reported")).toBeNull();
  expect(dialog.queryByText("Channel estimate")).toBeNull();
  expect(dialog.getByText("2 sources unavailable or partially read")).toBeTruthy();
  expect(dialog.getByText("Source scan pending")).toBeTruthy();
  expect(request.mock.calls[0][0]).toBe(
    "api/usage/overview?range=30d&unit=inference&granularity=day",
  );
  fireEvent.keyDown(document.activeElement!, { key: "Escape" });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(document.activeElement).toBe(opener);
});

it("suppresses superseded view results and refreshes an error", async () => {
  let finishOverview!: (response: Response) => void;
  const request = vi
    .fn<typeof fetch>()
    .mockReturnValueOnce(new Promise<Response>((resolve) => (finishOverview = resolve)))
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(journeyResponse([]));
  vi.stubGlobal("fetch", request);
  render(<UsageDashboard onClose={vi.fn()} />);
  fireEvent.click(screen.getByRole("button", { name: "Records" }));
  expect(await screen.findByText(/Could not load usage/)).toBeTruthy();
  expect(request.mock.calls[0][1]?.signal?.aborted).toBe(true);
  await act(() => {
    finishOverview(overviewResponse());
    return Promise.resolve();
  });
  expect(screen.queryByText("92.31%")).toBeNull();
  expect(screen.getByText(/Could not load usage/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
  expect(await screen.findByText("No records match these filters.")).toBeTruthy();
  expect(request.mock.calls.slice(1).map(([url]) => url)).toEqual([
    "api/usage/journey?range=30d&unit=inference&granularity=day&page=1",
    "api/usage/journey?range=30d&unit=inference&granularity=day&page=1&refresh=1",
  ]);
});

it("shows newest-first records, source status, and details on their own rows", async () => {
  const request = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(overviewResponse())
    .mockResolvedValueOnce(
      journeyResponse(
        [
          {
            ...observation,
            model: "Other model",
            sessionId: "different-session",
            timestamp: Date.UTC(2026, 5, 3, 15, 10, 47, 321),
            cacheWrite: 0,
          },
          observation,
          compaction,
        ],
        { sourcesPending: true, incompleteSources: 1 },
      ),
    );
  vi.stubGlobal("fetch", request);
  render(<UsageDashboard onClose={vi.fn()} />);
  fireEvent.click(screen.getByRole("button", { name: "Records" }));
  const rows = within(
    await screen.findByRole("list", { name: "Recorded observations and events" }),
  ).getAllByRole("listitem");
  expect(screen.getByText("Source scan pending")).toBeTruthy();
  expect(screen.getByText("1 source unavailable or partially read")).toBeTruthy();
  expect(rows.map((row) => row.querySelector("summary")?.firstElementChild?.textContent)).toEqual([
    "Other model",
    "example-model",
    "Context compacted",
  ]);
  expect(rows[2].querySelector("time")).toBeNull();
  expect(rows[2].querySelector("details")?.open).toBe(false);
  expect(within(rows[2]).queryByText("Price")).toBeNull();
  const iso = "2026-06-03T15:10:47.321Z";
  const summary = rows[0].querySelector("summary")!;
  expect(summary.querySelector("time")?.dateTime).toBe(iso);
  expect(summary.querySelector("time")?.textContent).toBe(formatRecordTime(new Date(iso)));
  expect(within(summary).queryByText(/UTC/)).toBeNull();
  rows[0].querySelector("details")!.open = true;
  rows[1].querySelector("details")!.open = true;
  const expanded = within(rows[0].querySelector(".usage-details")!);
  expect(expanded.getByText("Timestamp (UTC)").nextElementSibling?.firstElementChild).toBe(
    expanded.getByText(iso),
  );
  expect(expanded.queryByText("Cache write")).toBeNull();
  expect(within(rows[1]).getByText("Cache write").nextElementSibling?.textContent).toBe("4");
  expect(within(rows[1]).getByText("API-equivalent · $0.125 USD · as of 2026-06-01")).toBeTruthy();
  expect(within(rows[0]).getByText("different-session")).toBeTruthy();
});

function usageParams(url: Parameters<typeof fetch>[0]) {
  return usageUrl(url).searchParams;
}

it("uses hour and day only where supported, including after explicit refresh", async () => {
  const request = vi
    .fn<typeof fetch>()
    .mockImplementation(() => Promise.resolve(overviewResponse()));
  vi.stubGlobal("fetch", request);
  render(<UsageDashboard onClose={vi.fn()} />);
  const window = screen.getByRole<HTMLSelectElement>("combobox", { name: "Window (UTC)" });
  const granularity = screen.getByRole<HTMLSelectElement>("combobox", { name: "Granularity" });
  const last = () => usageParams(request.mock.lastCall![0]);
  fireEvent.click(await screen.findByRole("button", { name: "Top models" }));
  expect(granularity.disabled).toBe(true);
  fireEvent.change(window, { target: { value: "24h" } });
  expect(granularity.value).toBe("hour");
  expect(last().get("range")).toBe("24h");
  expect(last().get("granularity")).toBe("hour");
  fireEvent.change(granularity, { target: { value: "day" } });
  expect(last().get("granularity")).toBe("day");
  fireEvent.change(window, { target: { value: "7d" } });
  fireEvent.change(granularity, { target: { value: "hour" } });
  expect(last().get("granularity")).toBe("hour");
  fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
  expect(last().get("refresh")).toBe("1");
  fireEvent.change(window, { target: { value: "90d" } });
  expect(last().has("refresh")).toBe(false);
  expect(last().get("granularity")).toBe("day");
  expect(granularity.disabled).toBe(true);
  expect(within(granularity).queryByRole("option", { name: "Hour" })).toBeNull();
  await screen.findByText("92.31%");
  expect(screen.getByRole("button", { name: "Top models" }).getAttribute("aria-pressed")).toBe(
    "true",
  );
});

it.each([
  ["Design workspace", "workspace", "ws-123456789"],
  ["ws-123456789", "workspace", "ws-123456789"],
  ["pi-session", "session", "pi-session"],
  ["native-pi-session", "session", "native-pi-session"],
  ["turn-1", "turn", "turn-1"],
])("uses the record value when clicking %s and makes it removable", async (label, field, value) => {
  const request = vi.fn<typeof fetch>().mockImplementation((url) => {
    if (usageUrl(url).pathname.endsWith("/overview")) return Promise.resolve(overviewResponse());
    return Promise.resolve(journeyResponse([observation]));
  });
  vi.stubGlobal("fetch", request);
  render(<UsageDashboard onClose={vi.fn()} />);
  fireEvent.click(screen.getByRole("button", { name: "Records" }));
  const name = await screen.findByText("example-model");
  const details = name.closest("details")!;
  details.open = true;
  fireEvent.click(within(details).getByRole("button", { name: label }));
  expect(usageParams(request.mock.lastCall![0]).get(field)).toBe(value);
  expect(usageParams(request.mock.lastCall![0]).get("page")).toBe("1");
  const remover = screen.getByRole("button", { name: `Remove ${field} filter: ${value}` });
  expect(remover.classList).toContain("bp-chip");
  expect(remover.getAttribute("aria-pressed")).toBe("true");
  fireEvent.click(remover);
  expect(usageParams(request.mock.lastCall![0]).has(field)).toBe(false);
  await screen.findByText("example-model");
});

it("pins all numbered navigation, then explicitly refreshes a new first page", async () => {
  const refreshedUntil = recordsUntil + 86_400_000;
  const request = vi.fn<typeof fetch>().mockImplementation((url) => {
    if (usageUrl(url).pathname.endsWith("/overview")) return Promise.resolve(overviewResponse());
    const query = usageParams(url);
    const page = Number(query.get("page"));
    const until = query.has("refresh")
      ? refreshedUntil
      : Number(query.get("until") ?? recordsUntil);
    return Promise.resolve(
      journeyResponse([{ ...observation, model: `result-${page}` }], { page, total: 91, until }),
    );
  });
  vi.stubGlobal("fetch", request);
  render(<UsageDashboard onClose={vi.fn()} />);
  fireEvent.click(screen.getByRole("button", { name: "Records" }));
  await screen.findByText("Page 1 of 4 · 91 records");
  const button = (name: string) => screen.getByRole<HTMLButtonElement>("button", { name });
  const query = () => usageParams(request.mock.lastCall![0]);
  expect(button("First").disabled).toBe(true);
  expect(button("Previous").disabled).toBe(true);
  for (const [name, icon] of [
    ["First", "first"],
    ["Previous", "previous"],
    ["Next", "next"],
    ["Last", "last"],
  ] as const) {
    const control = button(name);
    expect(control.textContent).toBe("");
    expect(control.title).toBe(`${name} page`);
    const svg = control.querySelector("svg.icon")!;
    expect(svg.getAttribute("viewBox")).toBe("0 0 16 16");
    expect(svg.getAttribute("aria-hidden")).toBe("true");
    expect(svg.querySelector("path")?.getAttribute("d")).toBe(ICONS[icon]);
  }
  expect(query().has("until")).toBe(false);
  const go = async (action: string, page: number, until = recordsUntil) => {
    fireEvent.click(button(action));
    await screen.findByText(`result-${page}`);
    expect(query().get("page")).toBe(String(page));
    expect(query().get("until")).toBe(String(until));
    expect(query().has("cursor")).toBe(false);
    expect(query().has("refresh")).toBe(false);
  };
  await go("Last", 4);
  expect(button("Next").disabled).toBe(true);
  expect(button("Last").disabled).toBe(true);
  await go("Previous", 3);
  await go("First", 1);
  fireEvent.change(screen.getByRole("spinbutton", { name: "Page number" }), {
    target: { value: "3" },
  });
  await go("Jump", 3);
  fireEvent.click(button("Refresh"));
  await screen.findByText("result-1");
  expect(query().get("page")).toBe("1");
  expect(query().get("refresh")).toBe("1");
  expect(query().has("until")).toBe(false);
  await go("Next", 2, refreshedUntil);
});

it("formats full local dates across boundaries with fractional offsets", () => {
  expect(formatRecordTime(new Date("2026-06-01T20:45:00Z"), "Asia/Kolkata")).toBe(
    "02 Jun 2026, 02:15",
  );
  expect(formatRecordTime(new Date("2026-01-01T01:00:00Z"), "America/St_Johns")).toBe(
    "31 Dec 2025, 21:30",
  );
  expect(formatRecordTime(new Date("2026-06-01T00:00:00Z"), "UTC")).toBe("01 Jun 2026, 00:00");
});

it("drills into an exact panel session without replacing existing filters or moving the UTC window", async () => {
  const request = vi.fn<typeof fetch>().mockImplementation((url) => {
    if (usageUrl(url).pathname.endsWith("/overview")) return Promise.resolve(overviewResponse());
    return Promise.resolve(journeyResponse([observation]));
  });
  vi.stubGlobal("fetch", request);
  render(<UsageDashboard onClose={vi.fn()} />);
  const query = () => Object.fromEntries(usageParams(request.mock.lastCall![0]));
  const sessionRank = () =>
    within(
      screen.getByRole("list", { name: "Ranked session totals" }),
    ).getByRole<HTMLButtonElement>("button", { name: /Design workspace/ });
  await screen.findByRole("heading", { name: "Top sessions" });
  fireEvent.click(screen.getByText("Filters", { exact: true }));
  fireEvent.change(screen.getByRole("combobox", { name: "Source" }), { target: { value: "pi" } });
  fireEvent.change(screen.getByRole("textbox", { name: "Workspace contains" }), {
    target: { value: "Design" },
  });
  fireEvent.change(screen.getByRole("textbox", { name: "Channel contains" }), {
    target: { value: "gateway" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Apply changes" }));
  expect(sessionRank().disabled).toBe(true);
  await screen.findByRole("button", { name: "Remove channel filter: gateway" });
  const filters = {
    range: "30d",
    unit: "inference",
    granularity: "day",
    workspace: "Design",
    channel: "gateway",
    source: "pi",
  };
  expect(query()).toEqual(filters);
  await waitFor(() => expect(sessionRank().disabled).toBe(false));
  expect(sessionRank().textContent).toContain("104 tokens");
  expect(sessionRank().textContent).toContain("1 call · 96% cache read share");
  fireEvent.click(sessionRank());
  expect(document.activeElement).toBe(screen.getByRole("button", { name: "Records" }));
  await screen.findByRole("list", { name: "Recorded observations and events" });
  expect(query()).toEqual({
    ...filters,
    page: "1",
    workspaceId: observation.workspaceId,
    until: String(recordsUntil),
  });
  expect(
    screen.getByRole("button", { name: /Remove panel session filter: Design workspace/ }),
  ).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Overview" }));
  await screen.findByRole("heading", { name: "Top sessions" });
  expect(query()).toEqual({ ...filters, until: String(recordsUntil) });
  expect(screen.queryByRole("button", { name: /Remove panel session filter/ })).toBeNull();
  expect(screen.getByRole("button", { name: "Remove workspace filter: Design" })).toBeTruthy();
});

it.each(["pending", "failed"])(
  "keeps the window when returning to Overview from a %s drilldown",
  async (state) => {
    const records =
      state === "pending"
        ? new Promise<Response>(() => {})
        : Promise.resolve(new Response(null, { status: 503 }));
    const request = vi
      .fn<typeof fetch>()
      .mockImplementation((url) =>
        usageUrl(url).pathname.endsWith("/overview")
          ? Promise.resolve(overviewResponse())
          : records,
      );
    vi.stubGlobal("fetch", request);
    render(<UsageDashboard onClose={vi.fn()} />);
    fireEvent.click(await screen.findByRole("button", { name: /^Design workspace/ }));
    expect(usageParams(request.mock.lastCall![0]).get("until")).toBe(String(recordsUntil));
    if (state === "failed") await screen.findByText(/Could not load usage/);
    fireEvent.click(screen.getByRole("button", { name: "Overview" }));
    expect(usageParams(request.mock.lastCall![0]).get("until")).toBe(String(recordsUntil));
    expect(usageParams(request.mock.lastCall![0]).has("workspaceId")).toBe(false);
    await screen.findByRole("heading", { name: "Top sessions" });
  },
);

it("hides a single inference unit and keeps the selector if a non-default unit is selected", async () => {
  const request = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(overviewResponse({ availableUnits: ["inference"] }))
    .mockResolvedValueOnce(journeyResponse([], { availableUnits: ["inference", "turn"] }))
    .mockResolvedValueOnce(journeyResponse([], { availableUnits: ["inference"] }));
  vi.stubGlobal("fetch", request);
  render(<UsageDashboard onClose={vi.fn()} />);
  await screen.findByRole("heading", { name: "Top sessions" });
  const unit = { name: "Reporting unit" };
  expect(screen.queryByRole("combobox", unit)).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Records" }));
  const selector = await screen.findByRole<HTMLSelectElement>("combobox", unit);
  fireEvent.change(selector, { target: { value: "turn" } });
  await waitFor(() =>
    expect(
      selector.closest(".usage-dialog")?.querySelector(".usage-body")?.getAttribute("aria-busy"),
    ).toBe("false"),
  );
  expect(usageParams(request.mock.lastCall![0]).get("unit")).toBe("turn");
  expect(screen.getByRole<HTMLSelectElement>("combobox", unit).value).toBe("turn");
});

it("opens a ledger that has only turns on that reporting unit", async () => {
  const request = vi
    .fn<typeof fetch>()
    .mockImplementation(() => Promise.resolve(overviewResponse({ availableUnits: ["turn"] })));
  vi.stubGlobal("fetch", request);
  render(<UsageDashboard onClose={vi.fn()} />);
  await screen.findByText("Turn records");
  expect(request.mock.calls.map(([url]) => usageParams(url).get("unit"))).toEqual([
    "inference",
    "turn",
  ]);
});
