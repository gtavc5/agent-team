import { fireEvent, render, screen, within } from "@testing-library/react";
import { useState, type ComponentProps } from "react";
import { expect, it, vi } from "vitest";
import { UsageOverview as Overview, type TrendMode } from "../src/usage/UsageOverview";
function UsageOverview(props: Omit<ComponentProps<typeof Overview>, "mode" | "setMode">) {
  const [mode, setMode] = useState<TrendMode>("types");
  return <Overview {...props} mode={mode} setMode={setMode} />;
}

const since = Date.parse("2026-06-01T00:30:00Z");
const until = Date.parse("2026-06-01T04:15:00Z");
type Props = ComponentProps<typeof UsageOverview>;
const data: Props["data"] = {
  count: 2,
  input: 160,
  cacheRead: 0,
  cacheWrite: 0,
  output: 40,
  promptBearing: 2,
  eligible: 0,
  at96: 0,
  unpriced: 1,
  costs: { reported: 0, "channel-estimate": null, "api-equivalent": null },
  availableUnits: ["turn"],
  sessionRanking: [],
  trend: [
    {
      day: "2026-06-01T00:00:00Z",
      input: 80,
      cacheRead: 0,
      cacheWrite: 0,
      output: 20,
      prompt: 80,
      models: [{ model: "atlas", tokens: 75 }],
      other: 25,
    },
    {
      day: "2026-06-01T03:00:00Z",
      input: 80,
      cacheRead: 0,
      cacheWrite: 0,
      output: 20,
      prompt: 80,
      models: [{ model: null, tokens: 100 }],
      other: 0,
    },
  ],
  ranking: [
    { model: null, tokens: 100, calls: 1, prompt: 80, cacheRead: 0 },
    { model: "atlas-high", tokens: 75, calls: 1, prompt: 75, cacheRead: 0 },
    { model: "nebula", tokens: 25, calls: 1, prompt: 5, cacheRead: 0 },
  ],
};
const props: Props = {
  data,
  since,
  until,
  granularity: "hour",
  incompleteSources: 0,
  unit: "turn",
  model: "",
  onModelChange: () => {},
  onSessionSelect: () => {},
};

const populatedSlots = (chart: HTMLElement) =>
  [...chart.querySelectorAll("g")].flatMap((group) => {
    const [hit, bar] = group.querySelectorAll("rect");
    return bar ? [hit] : [];
  });

it("UsageOverview positions UTC hourly bars across partial endpoints and missing buckets", () => {
  render(
    <UsageOverview
      {...props}
      data={{ ...data, trend: [...data.trend, { ...data.trend[0], day: "2026-06-01T04:00:00Z" }] }}
    />,
  );
  const chart = screen.getByRole("img", { name: "Token types by UTC hour" });
  const slots = populatedSlots(chart);
  expect(slots).toHaveLength(3);
  expect(Number(slots[0].getAttribute("x"))).toBe(0);
  expect(Number(slots[0].getAttribute("width"))).toBeCloseTo((30 / 225) * 100);
  expect(Number(slots[1].getAttribute("x"))).toBeCloseTo((150 / 225) * 100);
  expect(Number(slots[1].getAttribute("width"))).toBeCloseTo((60 / 225) * 100);
  expect(Number(slots[2].getAttribute("x"))).toBeCloseTo((210 / 225) * 100);
  expect(Number(slots[2].getAttribute("width"))).toBeCloseTo((15 / 225) * 100);
  expect(chart.querySelector("desc")?.textContent).toContain(
    "2026-06-01T04:15:00.000Z (end exclusive). 5 UTC hour buckets",
  );
});

it("UsageOverview uses a half-open UTC day domain, not the first and last returned rows", () => {
  const row = data.trend[0];
  render(
    <UsageOverview
      {...props}
      granularity="day"
      since={Date.parse("2026-06-01T12:00:00Z")}
      until={Date.parse("2026-06-04T00:00:00Z")}
      data={{
        ...data,
        trend: [
          { ...row, day: "2026-06-02" },
          { ...row, day: "2026-06-04" },
        ],
      }}
    />,
  );
  const chart = screen.getByRole("img", { name: "Token types by UTC day" });
  expect(chart.querySelector("desc")?.textContent).toContain("3 UTC day buckets");
  const slots = populatedSlots(chart);
  expect(slots).toHaveLength(1);
  expect(Number(slots[0].getAttribute("x"))).toBeCloseTo(20);
  expect(Number(slots[0].getAttribute("width"))).toBeCloseTo(40);
});

it("overlays exact bucket shares and breaks at both output-only and missing buckets", () => {
  const start = Date.parse("2026-06-01T00:00:00Z");
  const sample = (i: number, cacheRead: number, input: number, cacheWrite = 0) => ({
    ...data.trend[0],
    day: new Date(start + i * 3_600_000).toISOString(),
    input,
    cacheRead,
    cacheWrite,
    prompt: input + cacheRead + cacheWrite,
  });
  render(
    <UsageOverview
      {...props}
      since={start}
      until={start + 7 * 3_600_000}
      data={{
        ...data,
        cacheWrite: 2,
        trend: [
          sample(0, 964, 34, 2),
          sample(1, 0, 20),
          sample(2, 0, 0),
          sample(3, 20, 0),
          sample(5, 4, 4),
          sample(6, 10, 1),
        ],
      }}
    />,
  );
  const checkOverlay = (name: string) => {
    const chart = screen.getByRole("img", { name });
    const line =
      chart
        .querySelector(".usage-share-foreground path:not(.usage-share-point)")
        ?.getAttribute("d") ?? "";
    expect(line.match(/M/g)).toHaveLength(2);
    expect(line.match(/L/g)).toHaveLength(2);
    const y = [...line.matchAll(/[ML] [\d.]+ ([\d.]+)/g)].map((m) => Number(m[1]));
    expect(y[0]).toBeCloseTo(3.6);
    expect(y[1]).toBe(100);
    expect(y[2]).toBe(50);
    const point = chart
      .querySelector(".usage-share-foreground .usage-share-point")
      ?.getAttribute("d");
    expect(point).toBe("M 50 0 h .001");
    const titles = Array.from(chart.querySelectorAll("title"), (title) => title.textContent);
    expect(titles).toHaveLength(7);
    expect(titles[0]).toContain("Cache read share: 96.4%");
    expect(titles[1]).toContain("Cache read share: 0%");
    expect(titles[2]).toContain("Cache read share: Not available");
    expect(titles[3]).toContain("Cache read share: 100%");
    expect(titles[4]).toContain("No tokens · Cache read share: Not available");
    expect(screen.getByRole("list", { name: `${name} legend` }).textContent).toContain(
      "Cache read share",
    );
  };
  expect(screen.getAllByText("Cache write")).toHaveLength(2);
  checkOverlay("Token types by UTC hour");
  fireEvent.click(screen.getByRole("button", { name: "Top models" }));
  checkOverlay("Top model families by UTC hour");
});

it("UsageOverview shows model family series and Other without inferring names from ranked identifiers", () => {
  render(<UsageOverview {...props} />);
  expect(screen.getByRole("group", { name: "Chart breakdown" }).classList).toContain("bp-views");
  expect(screen.getByRole("button", { name: "Top models" }).classList).not.toContain(
    "btn-secondary",
  );
  fireEvent.click(screen.getByRole("button", { name: "Top models" }));
  expect(screen.getByRole("button", { name: "Top models" }).getAttribute("aria-pressed")).toBe(
    "true",
  );
  const legend = within(
    screen.getByRole("list", { name: "Top model families by UTC hour legend" }),
  );
  expect(legend.getAllByRole("listitem").map((item) => item.textContent)).toEqual([
    "Unknown model",
    "atlas",
    "Other",
    "Cache read share",
  ]);
  const chart = screen.getByRole("img", { name: "Top model families by UTC hour" });
  const first = chart.querySelector("g")!;
  expect(first.querySelector("title")?.textContent).toContain("atlas: 75 · Other: 25");
  const bars = Array.from(first.querySelectorAll("rect")).slice(1);
  expect(bars.map((bar) => bar.getAttribute("height"))).toEqual(["75", "25"]);
  expect(bars.map((bar) => bar.getAttribute("y"))).toEqual(["25", "0"]);
  fireEvent.click(screen.getByRole("button", { name: "Token types" }));
  expect(screen.getByRole("list", { name: "Token types by UTC hour legend" })).toBeTruthy();
});

it("UsageOverview toggles a named ranked model and does not turn an unknown model into a filter", () => {
  const onModelChange = vi.fn();
  const { rerender } = render(<UsageOverview {...props} onModelChange={onModelChange} />);
  const ranking = within(screen.getByRole("list", { name: "Ranked model totals" }));
  const atlas = ranking.getByRole("button", {
    name: "atlas-high 75 tokens 1 call · 0% cache read share",
  });
  expect(atlas.getAttribute("aria-pressed")).toBe("false");
  fireEvent.click(atlas);
  expect(onModelChange).toHaveBeenLastCalledWith("atlas-high");
  rerender(<UsageOverview {...props} model="atlas-high" onModelChange={onModelChange} />);
  expect(atlas.getAttribute("aria-pressed")).toBe("true");
  fireEvent.click(atlas);
  expect(onModelChange).toHaveBeenLastCalledWith("");
  expect(ranking.getByText("Unknown model")).toBeTruthy();
  expect(ranking.queryByRole("button", { name: /unknown model/i })).toBeNull();
});

it("UsageOverview permits all 169 hourly buckets of a misaligned seven-day window", () => {
  const { rerender } = render(<UsageOverview {...props} until={since + 7 * 86_400_000} />);
  expect(
    screen.getByRole("img", { name: "Token types by UTC hour" }).querySelector("desc")?.textContent,
  ).toContain("169 UTC hour buckets");
  rerender(<UsageOverview {...props} until={since + 7 * 86_400_000 + 3_600_000} />);
  expect(screen.queryByRole("img", { name: "Token types by UTC hour" })).toBeNull();
  expect(
    screen.getByText("Cannot chart this UTC window at the selected granularity."),
  ).toBeTruthy();
});

it("shows separate price bases and explicit coverage without combining amounts", () => {
  const { container } = render(
    <UsageOverview
      {...props}
      data={{
        ...data,
        count: 11_244,
        unpriced: 3_103,
        costs: { reported: 8, "api-equivalent": 3, "channel-estimate": null },
      }}
    />,
  );
  const card = within(container.querySelector(".usage-prices")!);
  expect(card.getByText("Reported").nextElementSibling?.textContent).toBe("$8");
  expect(card.getByText("API-equivalent estimate").nextElementSibling?.textContent).toBe("$3");
  expect(card.getByText("8,141 of 11,244 records priced")).toBeTruthy();
  expect(card.queryByText("Channel estimate")).toBeNull();
  expect(card.queryByText("$11")).toBeNull();
});

it("UsageOverview distinguishes missing usage, source status and a reported zero price", () => {
  const { rerender } = render(<UsageOverview {...props} sourcesPending incompleteSources={1} />);
  expect(screen.getByText("Turn records")).toBeTruthy();
  expect(screen.getByText("1 of 2 records priced")).toBeTruthy();
  expect(screen.getByRole("status").textContent).toBe("Source scan pending");
  expect(screen.getByText("1 source unavailable or partially read")).toBeTruthy();
  expect(screen.getByText("Reported").nextElementSibling?.textContent).toBe("$0");
  expect(screen.queryByText("Channel estimate")).toBeNull();
  expect(screen.queryByText("Cache write")).toBeNull();
  expect(screen.queryByText(/Inferences with/)).toBeNull();
  rerender(
    <UsageOverview
      {...props}
      data={{
        ...data,
        count: 0,
        promptBearing: 0,
        unpriced: 0,
        input: 0,
        output: 0,
        costs: { ...data.costs, reported: null },
        trend: [],
        ranking: [],
      }}
    />,
  );
  expect(screen.getByRole("status").textContent).toBe("No usage records returned.");
  expect(screen.getByText("No dated tokens returned")).toBeTruthy();
  expect(screen.getByText("No model totals returned")).toBeTruthy();
  expect(screen.getByText("No priced records in this window")).toBeTruthy();
  expect(screen.queryByText("Reported")).toBeNull();
  expect(screen.getByText("Not available")).toBeTruthy();
  expect(screen.getByText("No source issues reported")).toBeTruthy();
});
