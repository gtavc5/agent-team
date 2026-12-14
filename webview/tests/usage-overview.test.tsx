import { setLocaleOverride, resetLocaleForTests } from "../src/ui/i18n";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { expect, it } from "vitest";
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
  setMode: () => {},
  onSessionSelect: () => {},
  ...overrides,
});
const el = (props: Props) => <UsageOverview {...props} />;
const mount = (overrides: Partial<Props> = {}) => {
  const props = mkProps(overrides);
  return { ...render(el(props)), props };
};
const chart = (name: string) => screen.getByRole("img", { name });
const legend = () => within(screen.getByRole("list", { name: `${MODEL_CHART} legend` }));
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

it("keeps only the top six model families selectable and folds the rest into Other", () => {
  const models = Array.from({ length: 8 }, (_, i) => ({ model: `m${i + 1}`, tokens: 80 - i * 10 }));
  const second = mods(["m1", 60], ["m2", 20]);
  const trend = [
    row("2026-06-01", { models, other: 0 }),
    row("2026-06-02", { models: second, other: 10 }),
  ];
  const data = mkData({ trend });
  mount({ mode: "models", since: jun(1), until: jun(3), data });
  expect(
    legend()
      .getAllByRole("button")
      .map((button) => button.textContent),
  ).toEqual(["m1", "m2", "m3", "m4", "m5", "m6"]);
  expect(legend().getByText("Other")).toBeTruthy();
});

it("distinguishes models named Other and __unknown__ from their rollups", () => {
  const mountModels = (models: TrendRow["models"], other: number) => {
    const data = mkData({ trend: [row("2026-06-01", { models, other })] });
    return mount({ mode: "models", since: jun(1), until: jun(2), data });
  };
  const otherModels = mods(["Other", 50], ["alpha", 40]);
  const otherMount = mountModels(otherModels, 10);
  expect(legend().getByRole("button", { name: "Other" })).toBeTruthy();
  expect(legend().getAllByText("Other")).toHaveLength(2);
  otherMount.unmount();

  const unknownModels = mods(["__unknown__", 60], [null, 40]);
  mountModels(unknownModels, 0);
  expect(legend().getByRole("button", { name: "__unknown__" })).toBeTruthy();
  expect(legend().getByText("Unknown model")).toBeTruthy();
  fireEvent.click(legend().getByRole("button", { name: "__unknown__" }));
  expect(legend().getByRole("button", { name: "__unknown__ ×" })).toBeTruthy();
  expect(legend().getByText("Unknown model")).toBeTruthy();
});

it("distinguishes unavailable usage, zero cost and multiple cost bases", () => {
  const { props, rerender } = mount();
  const show = (data: Props["data"]) => rerender(el({ ...props, data }));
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

it("reports unattributed calls even with no session totals or tokens", () => {
  mount({
    data: mkData({
      sessionRanking: [],
      unattributed: { tokens: 0, calls: 1, sources: { acp: { calls: 1, tokens: 0 } } },
    }),
  });
  expect(screen.getByText("No session totals returned")).toBeTruthy();
  expect(screen.getByTitle("1 unattributed call · acp (1 call, 0)").textContent).toBe(
    "0 unattributed",
  );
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

it("uses localized ranking entities and UTC bucket sizes in the Chinese chart description", () => {
  setLocaleOverride("zh-CN");
  try {
    const view = render(
      <UsageOverview
        {...mkProps()}
        granularity="hour"
        data={{ ...overview, ranking: [], sessionRanking: [] }}
      />,
    );
    expect(screen.getByText("未返回模型用量汇总")).toBeTruthy();
    expect(screen.getByText("未返回会话用量汇总")).toBeTruthy();
    expect(
      screen.getByRole("img", { name: /UTC 每小时/ }).querySelector("desc")?.textContent,
    ).toContain("按 UTC 每小时分组");
    view.unmount();
  } finally {
    resetLocaleForTests();
  }
});
