import { useId } from "react";
import type {
  UsageObservation,
  UsageOverview as OverviewData,
  UsagePrice,
} from "../../../shared/usage";
import { tUsage, useUsageT } from "../i18n/usage";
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
  denominator > 0 ? percent.format(numerator / denominator) : tUsage("notAvailable");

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
const MAX_HOURLY_BUCKETS = 169;
const modelLimit = 6;
const modelName = (model: string | null) => model || tUsage("unknownModel");
const recordUnit = {
  inference: "inference",
  turn: "turn",
  session: "session",
} as const;

type TrendRow = OverviewData["trend"][number];
type TrendWindow = { since: number; until: number; granularity: "day" | "hour" };
type Series = { label: string; fill: string; tokens: (row: TrendRow) => number };

function modelSeries(rows: TrendRow[], tr: ReturnType<typeof useUsageT>): Series[] {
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
      ? [{ label: tr("other"), fill: "usage-overview-other", tokens: (row: TrendRow) => row.other }]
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
  const tr = useUsageT();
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
      ? tokenParts
          .map(([key]) => ({
            label: tr(key),
            fill: `usage-fill-${key}`,
            tokens: (row: TrendRow) => row[key],
          }))
          .filter(
            ({ fill }) =>
              fill !== "usage-fill-cacheWrite" ||
              buckets.some(({ row }) => row && row.cacheWrite > 0),
          )
      : modelSeries(
          buckets.flatMap(({ row }) => (row ? [row] : [])),
          tr,
        );
  const peak = Math.max(0, ...buckets.map(({ row }) => (row ? totalTokens(row) : 0)));
  const runs: string[][] = [];
  let run: string[] | undefined;
  for (const { row, center } of buckets) {
    if (!row || !(row.prompt > 0)) {
      run = undefined;
      continue;
    }
    if (!run) runs.push((run = []));
    run.push(`${center} ${100 * (1 - row.cacheRead / row.prompt)}`);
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
  const chartLabel = tr("chartLabel", {
    series: mode === "types" ? tr("tokenTypes") : tr("topModelFamilies"),
    granularity,
  });
  const cacheReadShare = tr("cacheReadShare");
  return (
    <figure className="usage-card usage-chart">
      <figcaption className="usage-overview-caption">
        <div>
          <h3>{tr("tokenTrend")}</h3>
          <span>{tr("trendGranularity", { granularity })}</span>
        </div>
        <div
          className="bp-views usage-overview-modes"
          role="group"
          aria-label={tr("chartBreakdown")}
        >
          <button type="button" aria-pressed={mode === "types"} onClick={() => setMode("types")}>
            {tr("tokenTypes")}
          </button>
          <button type="button" aria-pressed={mode === "models"} onClick={() => setMode("models")}>
            {tr("topModels")}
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
                {tr("chartDescription", {
                  since: new Date(since).toISOString(),
                  until: new Date(until).toISOString(),
                  count: bucketCount,
                  granularity,
                  detail:
                    peak > 0 ? tr("chartPeak", { count: count.format(peak) }) : tr("chartNoPeak"),
                })}{" "}
                {tr("chartShareNote")}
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
                  ? parts.map(({ label, value }) => `${label}: ${count.format(value)}`).join(" · ")
                  : tr("noTokens");
                let stacked = 0;
                return (
                  <g key={start}>
                    <title>{`${label} UTC · ${counts} · ${cacheReadShare}: ${share(row?.cacheRead ?? 0, row?.prompt ?? 0)}`}</title>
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
            {peak === 0 && <span className="usage-chart-empty">{tr("chartEmpty")}</span>}
          </div>
          <div className="usage-axis usage-share-axis" aria-hidden="true">
            <span>100%</span>
            <span>50%</span>
            <span>0%</span>
          </div>
          <div className="usage-dates">
            <time dateTime={new Date(since).toISOString()}>{axisFormat.format(since)}</time>
            {axisFormat.format(since) !== axisFormat.format(until) && (
              <time dateTime={new Date(until).toISOString()}>{axisFormat.format(until)}</time>
            )}
          </div>
        </div>
      ) : (
        <p>{tr("chartInvalid")}</p>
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
  const tr = useUsageT();
  const isSession = entity === "session";
  const visible = rows.slice(0, 6);
  const peak = Math.max(1, ...visible.map(({ tokens }) => tokens));
  return (
    <figure className="usage-card usage-chart">
      <figcaption>
        <h3>{isSession ? tr("topSessions") : tr("topModels")}</h3>
        <span>{isSession ? tr("sessionRecordsHint") : tr("rankedByTokens")}</span>
      </figcaption>
      {visible.length > 0 ? (
        <ol
          className="usage-overview-ranking"
          role="list"
          aria-label={tr("rankedTotalsLabel", { entity })}
        >
          {visible.map(
            ({ id, name, tokens, calls, cacheRead, prompt, onSelect, selected, disabled }) => {
              const contents = (
                <>
                  <span className="usage-overview-rank-label">
                    <span title={isSession && id !== name ? `${name} · ${id}` : name}>{name}</span>{" "}
                    <strong>{tr("tokens", { count: count.format(tokens) })}</strong>
                  </span>
                  <span className="usage-overview-rank-meta">
                    {count.format(calls)} {calls === 1 ? tr("call") : tr("calls")} ·{" "}
                    {prompt > 0
                      ? tr("cacheReadShareValue", { value: share(cacheRead, prompt) })
                      : tr("cacheShareUnavailable")}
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
        <p>{tr("noTotalsReturned", { entity })}</p>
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
  const tr = useUsageT();
  const prompt = data.input + data.cacheRead + data.cacheWrite;
  const priced = priceBases.flatMap((kind) => {
    const amount = data.costs[kind];
    return amount === null ? [] : [{ kind, amount }];
  });
  return (
    <section className="usage-overview" aria-label={tr("overview")}>
      {!data.count && (
        <p className="usage-notice" role="status">
          {tr("noUsageRecords")}
        </p>
      )}
      <div className="usage-kpis">
        <div className="usage-card">
          <h3>{tr("totalTokens")}</h3>
          <strong title={count.format(totalTokens(data))}>
            {compact.format(totalTokens(data))}
          </strong>
          <p>
            {tr("promptOutput", {
              prompt: compact.format(prompt),
              output: compact.format(data.output),
            })}
          </p>
        </div>
        <div className="usage-card">
          <h3>{tr("weightedShare")}</h3>
          <strong>{share(data.cacheRead, prompt)}</strong>
          <p>
            {tr("promptRecords", {
              withPrompt: count.format(data.promptBearing),
              total: count.format(data.count),
            })}
          </p>
        </div>
        <div className="usage-card usage-prices">
          <h3>
            {tr("costByBasis")} <small>USD</small>
          </h3>
          {priced.length ? (
            <>
              <dl>
                {priced.map(({ kind, amount }) => (
                  <div key={kind}>
                    <dt>{kind === "api-equivalent" ? tr("apiEquivalentEstimate") : tr(kind)}</dt>
                    <dd>{usd.format(amount)}</dd>
                  </div>
                ))}
              </dl>
              <p>
                {tr("recordsPriced", {
                  priced: count.format(data.count - data.unpriced),
                  total: count.format(data.count),
                })}
              </p>
            </>
          ) : (
            <p>{tr("noPricedRecords")}</p>
          )}
        </div>
        <div className="usage-card">
          <h3>{tr("usageRecords")}</h3>
          <strong>{count.format(data.count)}</strong>
          <p>{tr("recordsByUnit", { unit: tr(recordUnit[unit]) })}</p>
          {sourcesPending && (
            <p className="usage-warning" role="status">
              {tr("scanPending")}
            </p>
          )}
          {incompleteSources > 0 && (
            <p className="usage-warning">
              {tr(incompleteSources === 1 ? "sourceIncomplete" : "sourcesIncomplete", {
                count: count.format(incompleteSources),
              })}
            </p>
          )}
          {!sourcesPending && incompleteSources === 0 && <p>{tr("noSourceIssues")}</p>}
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
        <summary tabIndex={0}>{tr("measurement")}</summary>
        <dl>
          {tokenParts
            .filter(([key]) => key !== "cacheWrite" || data.cacheWrite > 0)
            .map(([key]) => (
              <div key={key}>
                <dt>{tr(key)}</dt>
                <dd>{count.format(data[key])}</dd>
              </div>
            ))}
        </dl>
        <p>
          {tr("weightedShareDetail", {
            read: count.format(data.cacheRead),
            prompt: count.format(prompt),
          })}
        </p>
        {unit === "inference" && (
          <p>
            {tr("inferenceDetail", {
              share: share(data.at96, data.eligible),
              at96: count.format(data.at96),
              eligible: count.format(data.eligible),
            })}
          </p>
        )}
        <p>{tr("pricingBasisNote")}</p>
      </details>
    </section>
  );
}
