import { fireEvent, render, screen, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { UsageOverview } from "../src/usage/UsageOverview";
import { overview } from "./usageFixtures";

type Props = Parameters<typeof UsageOverview>[0];
type TrendRow = (typeof overview)["trend"][number];
type ModelPair = [string | null, number];
const jun = (day: number) => Date.UTC(2026, 5, day);
const DAY_CHART = "Token types by UTC day";
const MODEL_CHART = "Top model families by UTC day";
const mkProps = (overrides: Partial<Props> = {}): Props => ({
  data: overview,
  since: Date.parse("2026-06-01T12:00:00Z"),
  until: Date.parse("2026-06-04T00:00:00Z"),
  granularity: "day",
  channelLabel: "",
  mode: "types",
  setMode: vi.fn<Props["setMode"]>(),
  onSessionSelect: vi.fn<Props["onSessionSelect"]>(),
  ...overrides,
});
const el = (props: Props) => <UsageOverview {...props} />;
const mount = (overrides: Partial<Props> = {}) => {
  const props = mkProps(overrides);
  return { ...render(el(props)), props };
};
const chart = (name: string) => screen.getByRole("img", { name });
const btn = (name: string | RegExp) => screen.getByRole<HTMLButtonElement>("button", { name });
const legend = () => within(screen.getByRole("list", { name: `${MODEL_CHART} legend` }));
const legendTexts = () =>
  legend()
    .getAllByRole("listitem")
    .map((i) => i.textContent);
const pane = (root: HTMLElement, label: string) =>
  within(root.querySelector<HTMLElement>(`[aria-label="Ranked ${label} totals"]`)!);
const ws123: unknown = expect.objectContaining({ workspaceId: "ws-123456789" });
const mkData = (patch: Partial<typeof overview> = {}) => ({ ...overview, ...patch });
const mods = (...list: ModelPair[]) => list.map(([model, tokens]) => ({ model, tokens }));
const row = (day: string, patch: Partial<TrendRow> = {}, base = 0): TrendRow => ({
  ...overview.trend[base],
  day,
  ...patch,
});
it("plots UTC day buckets against the half-open window, including interior and all-zero gaps", () => {
  const first = row("2026-06-01");
  const data = mkData({ trend: [first, row("2026-06-03", {}, 1), row("2026-06-04", {}, 1)] });
  const { props, rerender } = mount({ data });
  const day = chart(DAY_CHART);
  expect(day.querySelector("desc")?.textContent).toContain("3 UTC day buckets");
  const titles = [...day.querySelectorAll("title")].map((t) => t.textContent);
  expect(titles).toHaveLength(3);
  expect(titles[0]).toContain("Cache read share: 0%");
  expect(titles[1]).toContain("No tokens; Cache read share: Not available");
  expect(titles[2]).toContain("Cache read share: 96%");
  expect(screen.getByRole("heading", { name: "Token usage over time" })).toBeTruthy();
  const firstHit = day.querySelectorAll(".usage-bucket-hit")[0];
  fireEvent.mouseEnter(firstHit);
  expect(document.querySelector(".usage-chart-tip")?.textContent).toContain("2026-06-01 (UTC)");
  fireEvent.mouseLeave(firstHit);
  expect(document.querySelector(".usage-chart-tip")).toBeNull();
  const zero = { prompt: 0, cacheRead: 0, input: 0, cacheWrite: 0, output: 0 };
  const zeroData = mkData({ trend: [row("2026-06-02", zero), row("2026-06-03", zero)] });
  rerender(el(mkProps({ ...props, data: zeroData, since: jun(2), until: jun(4) })));
  expect(screen.getByText("No dated tokens returned")).toBeTruthy();
});

it.each([
  [false, 7, "UTC 4h · hourly", "168 UTC hour buckets"],
  [true, 7, "UTC 6h · hourly", "168 UTC hour buckets"],
  [true, 90, "UTC week", "90 UTC day buckets"],
])("rolls buckets into display bars (mobile=%s, days=%s)", (mobile, days, label, buckets) => {
  vi.stubGlobal("matchMedia", (q: string) => ({
    matches: mobile && q.includes("max-width"),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
  const since = jun(1);
  const until = since + days * 86_400_000;
  const empty = mkData({ trend: [] });
  mount({ since, until, granularity: days === 7 ? "hour" : "day", data: empty });
  vi.unstubAllGlobals();
  const day = chart(days === 7 ? "Token types by UTC hour" : DAY_CHART);
  expect(day.querySelector("desc")?.textContent).toContain(buckets);
  expect(screen.getByText(label)).toBeTruthy();
});

it("labels 7d and mobile 24h hourly windows cleanly even when the window ends at 13:00 UTC", () => {
  const end13 = Date.UTC(2026, 11, 10, 13, 0);
  const { unmount } = mount({
    since: end13 - 7 * 86_400_000,
    until: end13,
    granularity: "hour",
    data: mkData({ trend: [] }),
  });
  const dayLabels = [
    ...chart("Token types by UTC hour").querySelectorAll(".usage-x-axis text"),
  ].map((t) => t.textContent);
  expect(dayLabels.length).toBeGreaterThanOrEqual(6);
  expect(dayLabels).toContain("4 Dec");
  expect(dayLabels).toContain("10 Dec");
  unmount();

  vi.stubGlobal("matchMedia", (q: string) => ({
    matches: q.includes("max-width"),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
  try {
    mount({
      since: end13 - 86_400_000,
      until: end13,
      granularity: "hour",
      data: mkData({ trend: [] }),
    });
    const hourLabels = [
      ...chart("Token types by UTC hour").querySelectorAll(".usage-x-axis text"),
    ].map((t) => t.textContent);
    expect(hourLabels.length).toBeGreaterThanOrEqual(2);
    expect(hourLabels.every((l) => /^\d{2}:\d{2}$/.test(l ?? ""))).toBe(true);
    expect(new Set(hourLabels).size).toBe(hourLabels.length);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("spotlights a known model at the stack base from rankings and legend, without refetching", () => {
  const exModels = mods(["example-model", 4], [null, 2]);
  const famModels = mods(["family", 75], ["example-model", 20]);
  const trend = [
    row("2026-06-01", { models: exModels }),
    row("2026-06-02", { models: famModels, other: 29 }, 1),
  ];
  const data = mkData({ trend });
  const { props, rerender, container } = mount({ data, since: jun(1), until: jun(3) });
  const ranking = pane(container, "model");
  fireEvent.click(ranking.getByRole("button", { name: /^example-model/ }));
  expect(props.setMode).toHaveBeenCalledWith("models");

  rerender(el({ ...props, data, mode: "models" }));
  expect(legendTexts()).toEqual([
    "family",
    "example-model ×",
    "Unknown model",
    "Other",
    "Cache read share",
    "No-call bridge",
  ]);
  expect(legend().queryByRole("button", { name: /Unknown model/ })).toBeNull();
  expect(legend().queryByRole("button", { name: /^Other/ })).toBeNull();
  fireEvent.click(btn(/example-model · 24 \(21\.8%\) ×/));
  expect(ranking.getByRole<HTMLButtonElement>("button", { name: /^Unknown model/ }).disabled).toBe(
    true,
  );
});

it("spotlights one of the client-side top-6 models, folding the rest into Other", () => {
  const models = Array.from({ length: 8 }, (_, i) => ({ model: `m${i + 1}`, tokens: 80 - i * 10 }));
  const second = mods(["m1", 60], ["m2", 20]);
  const trend = [
    row("2026-06-01", { models, other: 0 }),
    row("2026-06-02", { models: second, other: 10 }),
  ];
  const data = mkData({ trend });
  const { props } = mount({ mode: "models", since: jun(1), until: jun(3), data });
  const texts = legendTexts();
  expect(texts).toEqual([
    "m1",
    "m2",
    "m3",
    "m4",
    "m5",
    "m6",
    "Other",
    "Cache read share",
    "No-call bridge",
  ]);
  expect(legend().queryByRole("button", { name: /^m[78]$/ })).toBeNull();
  fireEvent.click(legend().getByRole("button", { name: "m2" }));
  expect(props.setMode).toHaveBeenCalledWith("models");
  expect(btn(/m2 ·/)).toBeTruthy();
});

it("distinguishes models named Other and __unknown__ from their rollups", () => {
  const mountModels = (models: TrendRow["models"], other: number) => {
    const data = mkData({ trend: [row("2026-06-01", { models, other })] });
    return mount({ mode: "models", since: jun(1), until: jun(2), data });
  };
  const otherModels = mods(["Other", 50], ["alpha", 40]);
  const otherMount = mountModels(otherModels, 10);
  expect(legend().getByRole("button", { name: "Other" })).toBeTruthy();
  const items = legend().getAllByRole("listitem");
  const others = items.filter((i) => i.textContent === "Other");
  expect(others).toHaveLength(2);
  expect(others.some((i) => i.querySelector("button"))).toBe(true);
  expect(others.some((i) => !i.querySelector("button") && i.querySelector("span"))).toBe(true);
  otherMount.unmount();

  const unknownModels = mods(["__unknown__", 60], [null, 40]);
  const unknownMount = mountModels(unknownModels, 0);
  expect(legend().getByRole("button", { name: "__unknown__" })).toBeTruthy();
  expect(legend().getByText("Unknown model")).toBeTruthy();
  unknownMount.rerender(el({ ...unknownMount.props, mode: "types" }));
  unknownMount.rerender(el({ ...unknownMount.props, mode: "models" }));
  fireEvent.click(legend().getByRole("button", { name: "__unknown__" }));
  expect(legend().getByRole("button", { name: "__unknown__ ×" })).toBeTruthy();
  expect(legend().getByText("Unknown model")).toBeTruthy();
});

it("summarises KPIs, omits zero Reported cost, compacts cache-read subtitle, and shows the cost basis", () => {
  const { props, rerender } = mount();
  const show = (data: Props["data"]) => rerender(el({ ...props, data }));
  expect(screen.getByText("110")).toBeTruthy();
  expect(screen.getByText("2 calls")).toBeTruthy();
  expect(screen.getByText("104 prompt · 6 output")).toBeTruthy();
  expect(screen.getByText("92.31%")).toBeTruthy();
  expect(screen.getByText("96 / 104 prompt tokens")).toBeTruthy();
  // Billion-scale cache read subtitle uses compact numbers with exact count in title tooltip.
  show(mkData({ cacheRead: 3_266_510_681, input: 168_871_441, cacheWrite: 0 }));
  const cacheSub = screen.getByText("3.3B / 3.4B prompt tokens");
  expect(cacheSub.getAttribute("title")).toBe("3,266,510,681 / 3,435,382,122 prompt tokens");

  show(mkData({ cacheWrite: 0, cacheRead: 0, promptBearing: 0, input: 0 }));
  expect(screen.getByText("Not available")).toBeTruthy();

  // Reported === 0 is omitted when another basis exists.
  const zeroCost = mkData({ costs: { ...overview.costs, reported: 0 } });
  show(zeroCost);
  expect(screen.queryByText("Reported")).toBeNull();
  expect(screen.getByText("API-equiv")).toBeTruthy();
  expect(screen.getByText("$0.125")).toBeTruthy();
  expect(screen.getByText("1 / 2 priced")).toBeTruthy();
  expect(screen.queryByText("Channel")).toBeNull();

  // Positive Reported receipt is displayed alongside other bases.
  show(
    mkData({ costs: { reported: 42.18, "channel-estimate": 979.72, "api-equivalent": 1313.78 } }),
  );
  expect(screen.getByText("Reported")).toBeTruthy();
  expect(screen.getByText("$42.18")).toBeTruthy();
  expect(screen.getByText("$979.72")).toBeTruthy();
  expect(screen.getByText("$1,313.78")).toBeTruthy();

  // Reported === 0 alone (others null) displays $0 gracefully without a Reported row.
  show(mkData({ costs: { reported: 0, "api-equivalent": null, "channel-estimate": null } }));
  expect(screen.queryByText("Reported")).toBeNull();
  expect(screen.getByText("$0")).toBeTruthy();

  const noCost = { reported: null, "api-equivalent": null, "channel-estimate": null };
  show(mkData({ costs: noCost }));
  expect(screen.getByText("No priced records in this window")).toBeTruthy();
  expect(screen.queryByText("Reported")).toBeNull();
});

it("opens ranked sessions, disables deleted workspaces, and renders workspace tail footer and unattributed header", () => {
  const firstRanking = overview.sessionRanking.slice(0, 1);
  const { container, props, rerender } = mount({
    data: mkData({ sessionRanking: firstRanking }),
  });
  const ranking = pane(container, "session");
  fireEvent.click(ranking.getByRole("button", { name: /^Design workspace/ }));
  expect(props.onSessionSelect).toHaveBeenCalledWith(ws123);
  expect(container.querySelector(".usage-rank-foot")?.textContent).toContain(
    "All 1 workspace listed",
  );
  expect(container.querySelector(".usage-rank-foot strong")?.textContent).toBe("0");
  expect(container.querySelector(".usage-rank-unattributed")).toBeNull();

  rerender(el(mkProps()));
  expect(container.querySelector(".usage-rank-foot")?.textContent).toContain(
    "All 2 workspaces listed",
  );
  expect(container.querySelector(".usage-rank-foot strong")?.textContent).toBe("0");

  rerender(el(mkProps({ data: mkData({ otherSessions: { count: 1, tokens: 450 } }) })));
  expect(container.querySelector(".usage-rank-foot")?.textContent).toContain("Other 1 workspace");
  expect(container.querySelector(".usage-rank-foot strong")?.textContent).toBe("450");

  rerender(
    el(
      mkProps({
        data: mkData({
          otherSessions: { count: 3, tokens: 12_400 },
          unattributed: {
            tokens: 48_200,
            calls: 3,
            sources: {
              codex: { calls: 1, tokens: 8_200 },
              pi: { calls: 2, tokens: 40_000 },
            },
          },
        }),
      }),
    ),
  );
  expect(container.querySelector(".usage-rank-foot")?.textContent).toContain("Other 3 workspaces");
  expect(container.querySelector(".usage-rank-foot strong")?.textContent).toBe("12.4K");
  const warn = container.querySelector<HTMLElement>(".usage-rank-unattributed")!;
  expect(warn).toBeTruthy();
  expect(warn.textContent).toBe("48.2K unattributed");
  expect(warn.tabIndex).toBe(0);
  expect(warn.getAttribute("title")).toBe(
    "3 unattributed calls · pi (2 calls, 40K), codex (1 call, 8.2K)",
  );
  expect(warn.getAttribute("aria-label")).toBe(
    "3 unattributed calls · pi (2 calls, 40K), codex (1 call, 8.2K)",
  );

  // Zero-token unattributed calls still show the warning indicator.
  rerender(
    el(
      mkProps({
        data: mkData({
          sessionRanking: [],
          unattributed: { tokens: 0, calls: 1, sources: { acp: { calls: 1, tokens: 0 } } },
        }),
      }),
    ),
  );
  expect(screen.getByText("No session totals returned")).toBeTruthy();
  expect(container.querySelector(".usage-rank-foot")).toBeNull();
  const zeroWarn = container.querySelector<HTMLElement>(".usage-rank-unattributed")!;
  expect(zeroWarn.textContent).toBe("0 unattributed");
  expect(zeroWarn.getAttribute("title")).toBe("1 unattributed call · acp (1 call, 0)");

  const archivedWs = [{ id: "ws-123456789", archivedAt: jun(3) }];
  const archived = mount({ workspaces: archivedWs });
  expect(archived.container.textContent).toContain("archived");
  const deleted = pane(archived.container, "session").getByRole<HTMLButtonElement>("button", {
    name: /Deleted workspace/,
  });
  expect(deleted.disabled).toBe(true);
  expect(archived.container.querySelector('[title="ws-deleted"]')?.textContent).toBe(
    "Deleted workspace",
  );
});

it("disables a ranked session when its workspace leaves the live list", () => {
  const { container, rerender } = mount({ workspaces: [{ id: "ws-123456789" }] });
  expect(btn(/^Design workspace/).disabled).toBe(false);
  rerender(el(mkProps({ workspaces: [] })));
  const gone = container
    .querySelector('[title="ws-123456789"]')!
    .closest<HTMLButtonElement>("button")!;
  expect(gone.disabled).toBe(true);
  expect(gone.textContent).toContain("Deleted workspace");
});

it("keeps a nameless live workspace selectable in top sessions", () => {
  const ranking = [{ ...overview.sessionRanking[0], workspaceName: null! }];
  const data = mkData({ sessionRanking: ranking });
  const workspaces = [{ id: "ws-123456789", name: "Design workspace" }];
  const { props } = mount({ workspaces, data });
  const rowButton = btn(/Design workspace/);
  expect(rowButton.disabled).toBe(false);
  expect(screen.queryByText("Deleted workspace")).toBeNull();
  fireEvent.click(rowButton);
  expect(props.onSessionSelect).toHaveBeenCalledWith(ws123);
});

it("keeps live asides named, routing jumpable ones to their parent and disabling unjumpable ones", () => {
  const ranking = [
    { ...overview.sessionRanking[0], workspaceId: "aside-live", workspaceName: "Live Aside" },
    { ...overview.sessionRanking[0], workspaceId: "aside-orphan", workspaceName: "Detached Aside" },
  ];
  const data = mkData({ sessionRanking: ranking });
  const workspaces = [
    { id: "ws-parent", name: "Parent Root" },
    { id: "aside-live", name: "Live Aside", targetWorkspaceId: "ws-parent" },
    { id: "aside-orphan", name: "Detached Aside", targetWorkspaceId: null },
  ];
  const { props } = mount({ workspaces, data });
  expect(screen.queryByText("Deleted workspace")).toBeNull();
  const liveAsideBtn = btn(/Live Aside/);
  expect(liveAsideBtn.disabled).toBe(false);
  fireEvent.click(liveAsideBtn);
  expect(props.onSessionSelect).toHaveBeenCalledWith(
    expect.objectContaining({ workspaceId: "ws-parent" }),
  );
  const detachedBtn = btn(/Detached Aside/);
  expect(detachedBtn.disabled).toBe(true);
  expect(detachedBtn.querySelector(".usage-rank-jump")).toBeNull();
});

it("charts the 169-hour boundary but rejects an oversized UTC window", () => {
  const since = Date.parse("2026-06-01T00:30:00Z");
  const until = since + 7 * 86_400_000;
  const { props, rerender } = mount({ since, until, granularity: "hour" });
  expect(chart("Token types by UTC hour").querySelector("desc")?.textContent).toContain(
    "169 UTC hour buckets",
  );
  rerender(el({ ...props, until: until + 3_600_000 }));
  expect(screen.queryByRole("img", { name: "Token types by UTC hour" })).toBeNull();
  expect(
    screen.getByText("Cannot chart this UTC window at the selected granularity."),
  ).toBeTruthy();
});
