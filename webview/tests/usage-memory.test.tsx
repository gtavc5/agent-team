import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { MemoryUsageOverviewResponse, UsageOverviewResponse } from "../../shared/usage";
import { clearUsageOverviewCache, UsageDashboard } from "../src/usage/UsageDashboard";
import { UsageMemoryView } from "../src/usage/UsageMemoryView";
import { resetLocaleForTests, setLocaleOverride } from "../src/ui/i18n";
import { overview } from "./usageFixtures";

const since = Date.UTC(2026, 5, 1);
const until = Date.UTC(2026, 5, 4);

const memoryPriced: MemoryUsageOverviewResponse = {
  since,
  until,
  incompleteSources: 0,
  sourcesPending: false,
  totals: {
    calls: 5,
    input: 2_000,
    cacheRead: 6_000,
    cacheWrite: 0,
    output: 1_000,
    unpriced: 1,
    costs: { reported: null, "channel-estimate": 0.425, "api-equivalent": null },
  },
  byRole: [
    {
      role: "extract",
      model: "deepseek-chat",
      channel: "api.deepseek.com",
      calls: 4,
      input: 1_000,
      cacheRead: 6_000,
      cacheWrite: 0,
      output: 1_000,
      usd: 0.425,
      unpricedCalls: 0,
    },
    {
      role: "embed_index",
      model: "text-embedding-3-small",
      channel: "api.openai.com",
      calls: 1,
      input: 1_000,
      cacheRead: 0,
      cacheWrite: 0,
      output: 0,
      usd: null,
      unpricedCalls: 1,
    },
  ],
  trend: [
    {
      day: "2026-06-01",
      input: 1_500,
      cacheRead: 4_000,
      cacheWrite: 0,
      output: 500,
      roles: [
        { role: "extract", tokens: 5_000 },
        { role: "embed_index", tokens: 1_000 },
      ],
    },
    {
      day: "2026-06-03",
      input: 500,
      cacheRead: 2_000,
      cacheWrite: 0,
      output: 500,
      roles: [{ role: "extract", tokens: 3_000 }],
    },
  ],
};

const memoryEmpty: MemoryUsageOverviewResponse = {
  since,
  until,
  incompleteSources: 0,
  sourcesPending: false,
  totals: {
    calls: 0,
    input: 0,
    cacheRead: 0,
    cacheWrite: 0,
    output: 0,
    unpriced: 0,
    costs: { reported: null, "channel-estimate": null, "api-equivalent": null },
  },
  byRole: [],
  trend: [],
};

const chatResponse: UsageOverviewResponse = {
  ...overview,
  since,
  until,
  incompleteSources: 0,
  sourcesPending: false,
};

beforeEach(() => {
  clearUsageOverviewCache();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("renders Memory KPIs, role-stacked chart, spotlight toggle, priced/unpriced rows, and empty state", () => {
  const { rerender } = render(
    <UsageMemoryView data={memoryPriced} since={since} until={until} granularity="day" />,
  );

  expect(screen.getByText("5 calls")).toBeTruthy();
  expect(screen.getByText("75%")).toBeTruthy();
  expect(screen.getAllByText("$0.425").length).toBeGreaterThanOrEqual(1);
  expect(screen.getByText("4 / 5 priced")).toBeTruthy();

  // Chart renders 3 UTC day buckets with hover tooltip and role legend spotlighting.
  const chart = screen.getByRole("img", { name: "Memory tokens by role per UTC day" });
  expect(chart.querySelector("desc")?.textContent).toContain("3 UTC day buckets");
  const firstHit = chart.querySelectorAll(".usage-bucket-hit")[0];
  fireEvent.mouseEnter(firstHit);
  expect(document.querySelector(".usage-chart-tip")?.textContent).toContain("2026-06-01 (UTC)");
  fireEvent.mouseLeave(firstHit);
  expect(document.querySelector(".usage-chart-tip")).toBeNull();
  // Keyboard focus exposes the same bucket detail without a pointer.
  fireEvent.focus(firstHit);
  expect(firstHit.getAttribute("aria-label")).toContain("Extract: 5,000");
  expect(document.querySelector(".usage-chart-tip")?.textContent).toContain("2026-06-01 (UTC)");
  fireEvent.blur(firstHit);
  expect(document.querySelector(".usage-chart-tip")).toBeNull();

  const legend = within(screen.getByRole("list", { name: "Memory roles by UTC day legend" }));
  const extractBtn = legend.getByRole("button", { name: "Extract" });
  fireEvent.click(extractBtn);
  expect(extractBtn.getAttribute("aria-pressed")).toBe("true");
  expect(screen.getByTitle("Clear role filter")).toBeTruthy();

  // Role & model breakdown shows tokens before cost, priced USD, and unpriced label.
  const rows = within(screen.getByLabelText("Memory usage by role and model")).getAllByRole(
    "button",
  );
  expect(rows).toHaveLength(2);
  expect(rows[0].textContent).toContain("Extract");
  expect(rows[0].textContent).toContain("deepseek-chat");
  expect(rows[0].textContent).toContain("api.deepseek.com");
  expect(rows[0].textContent).toContain("8K");
  expect(rows[0].textContent).toContain("$0.425");
  expect(rows[1].textContent).toContain("Embed index");
  expect(rows[1].textContent).toContain("unpriced");

  // All-unpriced state shows "unpriced" in KPI.
  rerender(
    <UsageMemoryView
      data={{
        ...memoryPriced,
        totals: {
          ...memoryPriced.totals,
          unpriced: 5,
          costs: { reported: null, "channel-estimate": null, "api-equivalent": null },
        },
      }}
      since={since}
      until={until}
      granularity="day"
    />,
  );
  expect(screen.getByText("0 / 5 priced")).toBeTruthy();

  // Empty state renders a quiet status message without charts or tables.
  rerender(<UsageMemoryView data={memoryEmpty} since={since} until={until} granularity="day" />);
  expect(screen.getByText("No Memory provider calls in this window.")).toBeTruthy();
  expect(screen.queryByRole("img")).toBeNull();
});

it("switches between Chat and Memory tabs, hides Vendor on Memory, and caches each tab independently", async () => {
  const fetchMock = vi.fn().mockImplementation((input: string) => {
    const payload = input.startsWith("api/usage/memory") ? memoryPriced : chatResponse;
    return Promise.resolve(
      new Response(JSON.stringify(payload), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
  });
  vi.stubGlobal("fetch", fetchMock);

  render(<UsageDashboard onClose={() => {}} />);

  await waitFor(() =>
    expect(screen.getByRole("heading", { name: "Token usage over time" })).toBeTruthy(),
  );
  expect(screen.getByRole("group", { name: "Vendor" })).toBeTruthy();
  expect(fetchMock).toHaveBeenCalledWith(
    expect.stringMatching(/^api\/usage\/overview\?/),
    expect.anything(),
  );

  // Switch to Memory tab: hides Vendor, fetches api/usage/memory.
  const tabGroup = within(screen.getByRole("group", { name: "Usage view" }));
  fireEvent.click(tabGroup.getByRole("button", { name: "Memory" }));

  expect(screen.queryByRole("group", { name: "Vendor" })).toBeNull();
  await waitFor(() =>
    expect(screen.getByRole("heading", { name: "Memory tokens over time" })).toBeTruthy(),
  );
  expect(fetchMock).toHaveBeenCalledWith(
    "api/usage/memory?range=30d&granularity=day",
    expect.anything(),
  );

  const requests = fetchMock.mock.calls.length;
  try {
    act(() => setLocaleOverride("zh-CN"));
    expect(tabGroup.getByRole("button", { name: "记忆" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "记忆 Token 用量趋势" })).toBeTruthy();
    expect(screen.getByLabelText("按角色和模型统计记忆用量")).toBeTruthy();
    expect(fetchMock.mock.calls).toHaveLength(requests);
  } finally {
    act(() => setLocaleOverride(null));
    resetLocaleForTests();
  }

  // Clicking Refresh on Memory tab fetches api/usage/memory with refresh=1.
  fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
  await waitFor(() =>
    expect(fetchMock).toHaveBeenCalledWith(
      "api/usage/memory?range=30d&granularity=day&refresh=1",
      expect.anything(),
    ),
  );

  // Switching back to Chat shows cached Chat content immediately even before background fetch finishes.
  const pendingResolvers: Array<(res: Response) => void> = [];
  fetchMock.mockImplementationOnce(
    () =>
      new Promise<Response>((resolve) => {
        pendingResolvers.push(resolve);
      }),
  );
  fireEvent.click(tabGroup.getByRole("button", { name: "Chat" }));
  expect(screen.getByRole("heading", { name: "Token usage over time" })).toBeTruthy();
  expect(screen.getByRole("group", { name: "Vendor" })).toBeTruthy();

  pendingResolvers[0]?.(
    new Response(JSON.stringify(chatResponse), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }),
  );
  await waitFor(() => expect(screen.queryByText("Updating usage…")).toBeNull());
});
