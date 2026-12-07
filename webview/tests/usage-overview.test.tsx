import { setLocaleOverride, resetLocaleForTests } from "../src/ui/i18n";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { UsageOverview } from "../src/usage/UsageOverview";
import { overview } from "./usageFixtures";

const props = {
  data: overview,
  since: Date.parse("2026-06-01T12:00:00Z"),
  until: Date.parse("2026-06-04T00:00:00Z"),
  granularity: "day",
  incompleteSources: 0,
  unit: "inference",
  model: "",
  mode: "types",
  setMode: () => {},
  onModelChange: () => {},
  onSessionSelect: () => {},
} as const;

it("plots UTC day buckets against the requested half-open window, including interior gaps", () => {
  const [first, last] = overview.trend;
  render(
    <UsageOverview
      {...props}
      data={{ ...overview, trend: [first, last, { ...last, day: "2026-06-04" }] }}
    />,
  );
  const chart = screen.getByRole("img", { name: "Token types by UTC day" });
  expect(chart.querySelector("desc")?.textContent).toContain("3 UTC day buckets");
  const titles = [...chart.querySelectorAll("title")].map((title) => title.textContent);
  expect(titles).toHaveLength(3);
  expect(titles[0]).toContain("Cache read share: 0%");
  expect(titles[1]).toContain("No tokens; Cache read share: Not available");
  expect(titles[2]).toContain("Cache read share: 96%");
  const slots = [...chart.querySelectorAll("g")].flatMap((group) => {
    const [hit, bar] = group.querySelectorAll("rect");
    return bar ? [hit] : [];
  });
  expect(slots).toHaveLength(2);
  expect(Number(slots[1].getAttribute("x"))).toBeCloseTo(60);
});

it.each([
  [80, 80, 90, 100],
  [60, 60, 80, 100],
  [50, 0, 50, 50],
  [undefined, 80, 90, undefined],
])("plots the cache share %s on the %s%% floor", (cacheRead, floor, middle, y) => {
  const [row] = overview.trend;
  const trend = [
    { ...row, day: "2026-06-01", prompt: 100, cacheRead: 0 },
    ...(cacheRead === undefined
      ? []
      : [
          { ...row, day: "2026-06-02", prompt: 100, cacheRead },
          { ...row, day: "2026-06-03", prompt: 100, cacheRead: 100 },
        ]),
    { ...row, day: "2026-06-04", prompt: 100, cacheRead: 0 },
  ];
  const { container } = render(
    <UsageOverview {...props} since={Date.UTC(2026, 5, 2)} data={{ ...overview, trend }} />,
  );
  const chart = screen.getByRole("img", { name: "Token types by UTC day" });
  expect(chart.querySelector("desc")?.textContent).toContain(
    `Cache read share uses the right axis, ${floor}% to 100%.`,
  );
  expect(
    [...container.querySelectorAll(".usage-share-axis span")].map((tick) => tick.textContent),
  ).toEqual(["100%", `${middle}%`, `${floor}%`]);
  const path = chart.querySelector(".usage-share-foreground path");
  if (y === undefined) {
    expect(path).toBeNull();
    expect(screen.getByText("No dated tokens returned")).toBeTruthy();
  } else {
    expect(path?.getAttribute("d")).toBe(`M 25 ${y} L 75 0`);
  }
});

it("uses server-supplied model families and never turns an unknown rank into a filter", () => {
  const onModelChange = vi.fn();
  const [unknown, known] = overview.trend;
  const data = {
    ...overview,
    trend: [unknown, { ...known, models: [{ model: "family", tokens: 75 }], other: 29 }],
  };
  render(<UsageOverview {...props} data={data} mode="models" onModelChange={onModelChange} />);
  const legend = within(screen.getByRole("list", { name: "Top model families by UTC day legend" }));
  expect(legend.getAllByRole("listitem").map((item) => item.textContent)).toEqual([
    "family",
    "Unknown model",
    "Other",
    "Cache read share",
  ]);
  const ranking = within(screen.getByRole("list", { name: "Ranked model totals" }));
  fireEvent.click(ranking.getByRole("button", { name: /^example-model/ }));
  expect(onModelChange).toHaveBeenCalledExactlyOnceWith("example-model");
  expect(ranking.queryByRole("button", { name: /unknown model/i })).toBeNull();
});

it("shows reported zero separately from API-equivalent estimates and distinguishes absent prices", () => {
  const data = { ...overview, costs: { ...overview.costs, reported: 0 } };
  const { rerender } = render(<UsageOverview {...props} data={data} />);
  expect(screen.getByText("Reported").nextElementSibling?.textContent).toBe("$0");
  expect(screen.getByText("API-equivalent estimate").nextElementSibling?.textContent).toBe(
    "$0.125",
  );
  expect(screen.getByText("1 of 2 records priced")).toBeTruthy();
  expect(screen.queryByText("Channel estimate")).toBeNull();
  rerender(
    <UsageOverview
      {...props}
      data={{
        ...data,
        costs: { reported: null, "api-equivalent": null, "channel-estimate": null },
      }}
    />,
  );
  expect(screen.getByText("No priced records in this window")).toBeTruthy();
  expect(screen.queryByText("Reported")).toBeNull();
});

it("charts the 169-hour boundary but rejects an oversized UTC window", () => {
  const since = Date.parse("2026-06-01T00:30:00Z");
  const until = since + 7 * 86_400_000;
  const { rerender } = render(
    <UsageOverview {...props} since={since} until={until} granularity="hour" />,
  );
  const chart = { name: "Token types by UTC hour" };
  expect(screen.getByRole("img", chart).querySelector("desc")?.textContent).toContain(
    "169 UTC hour buckets",
  );
  rerender(<UsageOverview {...props} since={since} until={until + 3_600_000} granularity="hour" />);
  expect(screen.queryByRole("img", chart)).toBeNull();
  expect(
    screen.getByText("Cannot chart this UTC window at the selected granularity."),
  ).toBeTruthy();
});

it("uses localized ranking entities and UTC bucket sizes in the Chinese chart description", () => {
  setLocaleOverride("zh-CN");
  try {
    const view = render(
      <UsageOverview
        {...props}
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
