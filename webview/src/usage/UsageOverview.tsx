import { useId } from "react";
import type {
  UsageObservation,
  UsageOverview as OverviewData,
  UsagePrice,
} from "../../../shared/usage";
import "./UsageOverview.css";

export const count = new Intl.NumberFormat("en");
const compact = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });
export const usd = new Intl.NumberFormat("en", {
  style: "currency",
  currency: "USD",
  maximumSignificantDigits: 10,
});
const percent = new Intl.NumberFormat("en", { style: "percent", maximumFractionDigits: 2 });
export const share = (numerator: number, denominator: number) =>
  denominator > 0 ? percent.format(numerator / denominator) : "Not available";

export const tokenParts = [
  ["input", "Uncached input"],
  ["cacheRead", "Cache read"],
  ["cacheWrite", "Cache write"],
  ["output", "Output"],
] as const;
const priceBases = ["reported", "channel-estimate", "api-equivalent"] as const;
export const priceLabel: Record<UsagePrice["kind"], string> = {
  reported: "Reported",
  "channel-estimate": "Channel estimate",
  "api-equivalent": "API-equivalent",
  unpriced: "Unpriced",
};
const totalTokens = (row: Pick<OverviewData, (typeof tokenParts)[number][0]>) =>
  row.input + row.cacheRead + row.cacheWrite + row.output;

const shortDate = new Intl.DateTimeFormat("en-GB", {
  month: "short",
  day: "numeric",
  timeZone: "UTC",
});
const shortHour = new Intl.DateTimeFormat("en-GB", {
  month: "short",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  timeZone: "UTC",
});
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
// Seven days of hourly buckets straddling a non-hour-aligned `since`/`until` spans at most 169 UTC hours.
const MAX_HOURLY_BUCKETS = 169;
const modelLimit = 6;
const modelName = (model: string | null) => model || "Unknown model";
const recordUnit = {
  inference: "Inference",
  turn: "Turn",
  session: "Session",
} satisfies Record<UsageObservation["unit"], string>;

type TrendRow = OverviewData["trend"][number];
type TrendWindow = { since: number; until: number; granularity: "day" | "hour" };
type Series = { label: string; fill: string; tokens: (row: TrendRow) => number };

const cacheReadShare = "Cache read share";

const tokenSeries: Series[] = tokenParts.map(([key, label]) => ({
  label,
  fill: `usage-fill-${key}`,
  tokens: (row) => row[key],
}));

function modelSeries(rows: TrendRow[]): Series[] {
  const totals = new Map<string | null, number>();
  for (const row of rows) {
    for (const { model, tokens } of row.models) {
      if (tokens > 0) totals.set(model, (totals.get(model) ?? 0) + tokens);
    }
  }
  return [
    ...Array.from(totals)
      .sort((a, b) => b[1] - a[1] || modelName(a[0]).localeCompare(modelName(b[0])))
      .map<Series>(([model], index) => ({
        label: modelName(model),
        fill: `usage-overview-family-${index % modelLimit}`,
        tokens: (row) => row.models.find((entry) => entry.model === model)?.tokens ?? 0,
      })),
    ...(rows.some((row) => row.other > 0)
      ? [{ label: "Other", fill: "usage-overview-other", tokens: (row: TrendRow) => row.other }]
      : []),
  ];
}

export type TrendMode = "types" | "models";
type TrendControl = { mode: TrendMode; setMode: (mode: TrendMode) => void };

function TokenTrend({
  trend,
  since,
  until,
  granularity,
  mode,
  setMode,
}: TrendWindow & TrendControl & { trend: TrendRow[] }) {
  const description = useId();
  const step = granularity === "hour" ? HOUR : DAY;
  const first = Math.floor(since / step) * step;
  const bucketCount = Math.ceil((until - first) / step);
  const valid = until > since && (granularity !== "hour" || bucketCount <= MAX_HOURLY_BUCKETS);
  const rows = new Map(trend.map((row) => [Date.parse(row.day), row]));
  const position = (time: number) => ((time - since) / (until - since)) * 100;

  const buckets = Array.from({ length: valid ? bucketCount : 0 }, (_, index) => {
    const start = first + index * step;
    const row = rows.get(start);
    const left = position(Math.max(since, start));
    const width = position(Math.min(until, start + step)) - left;
    return { start, row, left, width, center: left + width / 2 };
  });

  const series =
    mode === "types"
      ? tokenSeries.filter(
          ({ fill }) =>
            fill !== "usage-fill-cacheWrite" ||
            buckets.some(({ row }) => row && row.cacheWrite > 0),
        )
      : modelSeries(buckets.flatMap(({ row }) => (row ? [row] : [])));
  const peak = Math.max(0, ...buckets.map(({ row }) => (row ? totalTokens(row) : 0)));

  const minShare = buckets.reduce(
    (min, { row }) => (row && row.prompt > 0 ? Math.min(min, row.cacheRead / row.prompt) : min),
    1,
  );
  const floor = minShare >= 0.8 ? 80 : minShare >= 0.6 ? 60 : 0;

  // Break the cache-share overlay across buckets with zero prompt tokens instead of interpolating across idle gaps.
  const runs: string[][] = [];
  let run: string[] | undefined;
  for (const { row, center } of buckets) {
    if (!row || !(row.prompt > 0)) {
      run = undefined;
      continue;
    }
    if (!run) runs.push((run = []));
    const y = ((1 - row.cacheRead / row.prompt) / (1 - floor / 100)) * 100;
    run.push(`${center} ${Math.max(0, Math.min(100, y))}`);
  }
  const sharePath = runs
    .filter((points) => points.length > 1)
    .map((points) => `M ${points.join(" L ")}`)
    .join(" ");
  // A tiny round-capped stroke stays circular in CSS pixels under the non-uniform SVG scaling.
  const sharePoints = runs
    .filter((points) => points.length === 1)
    .map(([point]) => `M ${point} h .001`)
    .join(" ");

  const axisFormat = granularity === "hour" ? shortHour : shortDate;
  const chartLabel = `${mode === "types" ? "Token types" : "Top model families"} by UTC ${granularity}`;

  return (
    <figure className="usage-card usage-chart">
      <figcaption className="usage-overview-caption">
        <div>
          <h3>Token usage over time</h3>
          <span>Tokens by UTC {granularity}</span>
        </div>
        <div className="bp-views usage-overview-modes" role="group" aria-label="Chart breakdown">
          <button type="button" aria-pressed={mode === "types"} onClick={() => setMode("types")}>
            Token types
          </button>
          <button type="button" aria-pressed={mode === "models"} onClick={() => setMode("models")}>
            Top models
          </button>
        </div>
      </figcaption>
      <ul className="usage-legend" role="list" aria-label={`${chartLabel} legend`}>
        {series.map(({ label, fill }, index) => (
          <li key={index}>
            <i className={fill} aria-hidden="true" />
            {label}
          </li>
        ))}
        <li>
          <i className="usage-share-key" aria-hidden="true" />
          {cacheReadShare}
        </li>
      </ul>
      {valid ? (
        <div className="usage-trend">
          <div className="usage-axis" aria-hidden="true">
            {peak > 0 && (
              <>
                <span>{compact.format(peak)}</span>
                <span>0</span>
              </>
            )}
          </div>
          <div className="usage-plot">
            <svg
              role="img"
              aria-label={chartLabel}
              aria-describedby={description}
              viewBox="0 0 100 100"
              preserveAspectRatio="none"
            >
              <desc id={description}>
                {`${new Date(since).toISOString()} to ${new Date(until).toISOString()} (end exclusive). ${bucketCount} UTC ${granularity} buckets. ${peak > 0 ? `Peak ${count.format(peak)} tokens.` : "No dated tokens returned."} Cache read share uses the right axis, ${floor}% to 100%. Gaps have no prompt tokens.`}
              </desc>
              {[0, 50, 100].map((y) => (
                <line key={y} x1="0" x2="100" y1={y} y2={y} vectorEffect="non-scaling-stroke" />
              ))}
              {buckets.map(({ start, row, left, width, center }) => {
                const bar = Math.min(width * 0.82, 12);
                const parts = row
                  ? series.map((part) => ({ ...part, value: part.tokens(row) }))
                  : [];
                const label = row?.day ?? axisFormat.format(start);
                const counts = parts.length
                  ? parts.map(({ label, value }) => `${label}: ${count.format(value)}`).join(", ")
                  : "No tokens";
                let stacked = 0;
                return (
                  <g key={start}>
                    <title>{`${label} UTC — ${counts}; ${cacheReadShare}: ${share(row?.cacheRead ?? 0, row?.prompt ?? 0)}`}</title>
                    <rect
                      className="usage-overview-bucket-hit"
                      x={left}
                      y="0"
                      width={width}
                      height="100"
                    />
                    {parts.map(({ fill, value }, index) => {
                      if (!value) return null;
                      stacked += value;
                      return (
                        <rect
                          key={index}
                          className={fill}
                          x={center - bar / 2}
                          y={(1 - stacked / peak) * 100}
                          width={bar}
                          height={(value / peak) * 100}
                        />
                      );
                    })}
                  </g>
                );
              })}
              {[false, true].map((foreground) => (
                <g
                  key={String(foreground)}
                  className={foreground ? "usage-share-foreground" : "usage-share-halo"}
                  aria-hidden="true"
                >
                  {sharePath && <path d={sharePath} vectorEffect="non-scaling-stroke" />}
                  {sharePoints && (
                    <path
                      className="usage-share-point"
                      d={sharePoints}
                      vectorEffect="non-scaling-stroke"
                    />
                  )}
                </g>
              ))}
            </svg>
            {peak === 0 && <span className="usage-chart-empty">No dated tokens returned</span>}
          </div>
          <div className="usage-axis usage-share-axis" aria-hidden="true">
            <span>100%</span>
            <span>{(100 + floor) / 2}%</span>
            <span>{floor}%</span>
          </div>
          <div className="usage-dates">
            <time dateTime={new Date(since).toISOString()}>{axisFormat.format(since)}</time>
            {axisFormat.format(since) !== axisFormat.format(until) && (
              <time dateTime={new Date(until).toISOString()}>{axisFormat.format(until)}</time>
            )}
          </div>
        </div>
      ) : (
        <p>Cannot chart this UTC window at the selected granularity.</p>
      )}
    </figure>
  );
}

type Rank = Pick<OverviewData["ranking"][number], "tokens" | "calls" | "cacheRead" | "prompt"> & {
  id: string | null;
  name: string;
  onSelect?: () => void;
  selected?: boolean;
  disabled?: boolean;
};

function Ranking({ entity, rows }: { entity: "model" | "session"; rows: Rank[] }) {
  const isSession = entity === "session";
  const visible = rows.slice(0, 6);
  const peak = Math.max(1, ...visible.map(({ tokens }) => tokens));
  return (
    <figure className="usage-card usage-chart">
      <figcaption>
        <h3>Top {entity}s</h3>
        <span>{isSession ? "Select a session to see its records" : "Ranked by total tokens"}</span>
      </figcaption>
      {visible.length > 0 ? (
        <ol className="usage-overview-ranking" role="list" aria-label={`Ranked ${entity} totals`}>
          {visible.map(
            ({ id, name, tokens, calls, cacheRead, prompt, onSelect, selected, disabled }) => {
              const contents = (
                <>
                  <span className="usage-overview-rank-label">
                    <span title={isSession && id !== name ? `${name} (${id})` : name}>{name}</span>{" "}
                    <strong>{count.format(tokens)} tokens</strong>
                  </span>
                  <span className="usage-overview-rank-meta">
                    {count.format(calls)} {calls === 1 ? "call" : "calls"},{" "}
                    {prompt > 0
                      ? `${share(cacheRead, prompt)} cache read share`
                      : "cache read share unavailable"}
                  </span>
                  <span
                    className="usage-overview-rank-bar"
                    aria-hidden="true"
                    style={{ width: `${(100 * tokens) / peak}%` }}
                  />
                </>
              );
              return (
                <li key={JSON.stringify(id)}>
                  {onSelect ? (
                    <button
                      type="button"
                      aria-pressed={selected}
                      disabled={disabled}
                      onClick={onSelect}
                    >
                      {contents}
                    </button>
                  ) : (
                    <div className="usage-overview-rank-static">{contents}</div>
                  )}
                </li>
              );
            },
          )}
        </ol>
      ) : (
        <p>No {entity} totals returned</p>
      )}
    </figure>
  );
}

export function UsageOverview({
  data,
  incompleteSources,
  sourcesPending,
  since,
  until,
  granularity,
  unit,
  model,
  onModelChange,
  onSessionSelect,
  canOpenSession = true,
  mode,
  setMode,
}: TrendWindow &
  TrendControl & {
    data: OverviewData;
    incompleteSources: number;
    sourcesPending?: boolean;
    unit: UsageObservation["unit"];
    model: string;
    onModelChange: (model: string) => void;
    onSessionSelect: (session: OverviewData["sessionRanking"][number]) => void;
    canOpenSession?: boolean;
  }) {
  const prompt = data.input + data.cacheRead + data.cacheWrite;
  const priced = priceBases.flatMap((kind) => {
    const amount = data.costs[kind];
    return amount === null ? [] : [{ kind, amount }];
  });
  return (
    <section className="usage-overview" aria-label="Overview">
      {!data.count && (
        <p className="usage-notice" role="status">
          No usage records returned.
        </p>
      )}
      <div className="usage-kpis">
        <div className="usage-card">
          <h3>Total tokens</h3>
          <strong title={count.format(totalTokens(data))}>
            {compact.format(totalTokens(data))}
          </strong>
          <p>
            {compact.format(prompt)} prompt, {compact.format(data.output)} output
          </p>
        </div>
        <div className="usage-card">
          <h3>Weighted cache read share</h3>
          <strong>{share(data.cacheRead, prompt)}</strong>
          <p>
            {count.format(data.promptBearing)} of {count.format(data.count)} records with prompt
            tokens
          </p>
        </div>
        <div className="usage-card usage-prices">
          <h3>
            Cost by basis <small>USD</small>
          </h3>
          {priced.length ? (
            <>
              <dl>
                {priced.map(({ kind, amount }) => (
                  <div key={kind}>
                    <dt>
                      {kind === "api-equivalent" ? "API-equivalent estimate" : priceLabel[kind]}
                    </dt>
                    <dd>{usd.format(amount)}</dd>
                  </div>
                ))}
              </dl>
              <p>
                {count.format(data.count - data.unpriced)} of {count.format(data.count)} records
                priced
              </p>
            </>
          ) : (
            <p>No priced records in this window</p>
          )}
        </div>
        <div className="usage-card">
          <h3>Usage records</h3>
          <strong>{count.format(data.count)}</strong>
          <p>{recordUnit[unit]} records</p>
          {sourcesPending && (
            <p className="usage-warning" role="status">
              Source scan pending
            </p>
          )}
          {incompleteSources > 0 && (
            <p className="usage-warning">
              {count.format(incompleteSources)} {incompleteSources === 1 ? "source" : "sources"}{" "}
              unavailable or partially read
            </p>
          )}
          {!sourcesPending && incompleteSources === 0 && <p>No source issues reported</p>}
        </div>
      </div>
      <div className="usage-charts">
        <TokenTrend
          mode={mode}
          setMode={setMode}
          trend={data.trend}
          since={since}
          until={until}
          granularity={granularity}
        />
        <div className="usage-rankings">
          <Ranking
            entity="model"
            rows={data.ranking.map((row) => ({
              ...row,
              id: row.model,
              name: modelName(row.model),
              selected: row.model ? model === row.model : undefined,
              onSelect: row.model
                ? () => onModelChange(model === row.model ? "" : row.model!)
                : undefined,
            }))}
          />
          <Ranking
            entity="session"
            rows={data.sessionRanking.map((row) => ({
              ...row,
              id: row.workspaceId,
              name: row.workspaceName || row.workspaceId,
              disabled: !canOpenSession,
              onSelect: () => onSessionSelect(row),
            }))}
          />
        </div>
      </div>
      <details className="usage-method">
        <summary tabIndex={0}>Measurement details and benchmarks</summary>
        <dl>
          {tokenParts
            .filter(([key]) => key !== "cacheWrite" || data.cacheWrite > 0)
            .map(([key, label]) => (
              <div key={key}>
                <dt>{label}</dt>
                <dd>{count.format(data[key])}</dd>
              </div>
            ))}
        </dl>
        <p>
          Weighted cache read share: {count.format(data.cacheRead)} cache-read /{" "}
          {count.format(prompt)} prompt tokens (uncached input, cache reads and cache writes). The
          98% benchmark is for reference only.
        </p>
        {unit === "inference" && (
          <p>
            Inferences with ≥96% cache reads: {share(data.at96, data.eligible)} (
            {count.format(data.at96)} of {count.format(data.eligible)} eligible). Only inferences
            with prompt tokens are eligible. The 99% benchmark is for reference only.
          </p>
        )}
        <p>
          Each amount covers only records priced on that basis. API-equivalent estimates are not
          account charges.
        </p>
      </details>
    </section>
  );
}
