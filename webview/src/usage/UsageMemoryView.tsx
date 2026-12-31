import { useId, useLayoutEffect, useRef, useState } from "react";
import {
  MEMORY_USAGE_ROLES,
  type MemoryUsageOverview,
  type MemoryUsageRole,
} from "../../../shared/usage";
import { useUsageT } from "../ui/i18n/usage";
import { Icon } from "../ui/Icon";
import { RollingText } from "../ui/RollingText";
import { useMedia } from "../ui/useMedia";
import { PHONE } from "../ui/viewportFacts";
import { compact, count, formatUsd, share } from "./UsageOverview";
import "./UsageOverview.css";

function roleMeta(tr: ReturnType<typeof useUsageT>) {
  return {
    extract: { label: tr("memExtract"), paint: "var(--usage-family-0)" },
    channel_b: { label: tr("memChannelB"), paint: "var(--usage-family-1)" },
    sleep: { label: tr("memSleep"), paint: "var(--usage-family-2)" },
    resolution: { label: tr("memResolution"), paint: "var(--usage-family-3)" },
    embed_index: { label: tr("memEmbedIndex"), paint: "var(--usage-family-4)" },
    embed_query: { label: tr("memEmbedQuery"), paint: "var(--usage-family-5)" },
  };
}

const tokenKeys = ["input", "cacheRead", "cacheWrite", "output"] as const;
type TrendRow = MemoryUsageOverview["trend"][number];

const totalTokens = (row: Pick<MemoryUsageOverview["totals"], (typeof tokenKeys)[number]>) =>
  row.input + row.cacheRead + row.cacheWrite + row.output;

const dtf = (options: Intl.DateTimeFormatOptions) =>
  new Intl.DateTimeFormat("en-GB", { ...options, timeZone: "UTC" });
const shortDate = dtf({ month: "short", day: "numeric" });
const shortHour = dtf({ month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
const hourOnly = dtf({ hour: "2-digit", minute: "2-digit" });
const fmtCalls = (calls: number) => (calls >= 10_000 ? compact.format(calls) : count.format(calls));
const fmtCachePct = (cacheRead: number, prompt: number) =>
  prompt > 0 ? `${((cacheRead / prompt) * 100).toFixed(1)}%` : "—";

function MemoryTrendChart({
  data,
  since,
  until,
  granularity,
  spotlight,
  onSpot,
}: {
  data: MemoryUsageOverview;
  since: number;
  until: number;
  granularity: "day" | "hour";
  spotlight: MemoryUsageRole | null;
  onSpot: (role: MemoryUsageRole) => void;
}) {
  const tr = useUsageT();
  const rolesMeta = roleMeta(tr);
  const chartId = useId();
  const mobile = useMedia(PHONE);
  const wrapRef = useRef<HTMLDivElement>(null);
  const [measuredW, setMeasuredW] = useState(0);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const step = granularity === "hour" ? 3_600_000 : 86_400_000;
  const first = Math.floor(since / step) * step;
  const bucketCount = Math.ceil((until - first) / step);
  const valid = until > since && (granularity !== "hour" || bucketCount <= 169);

  useLayoutEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const measure = () => {
      const w = Math.round(el.clientWidth);
      if (w > 0) setMeasuredW((prev) => (prev === w ? prev : w));
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [valid]);

  const groupSize = Math.max(
    granularity === "hour" && bucketCount > 48 ? (mobile ? 6 : 4) : 1,
    granularity === "hour" && mobile && bucketCount > 12 ? 2 : 1,
    granularity === "day" && mobile && bucketCount > 45 ? 7 : 1,
    granularity === "day" ? Math.ceil(bucketCount / 90) : 1,
  );
  const rawCount = valid ? bucketCount : 0;
  const groups = new Map<number, TrendRow[]>();
  for (const row of data.trend) {
    const index = (Date.parse(row.day) - first) / step;
    if (!(index >= 0 && index < rawCount && Number.isInteger(index))) continue;
    const group = Math.floor(index / groupSize);
    const present = groups.get(group);
    if (present) present.push(row);
    else groups.set(group, [row]);
  }
  const displayRows = Array.from({ length: Math.ceil(rawCount / groupSize) }, (_, gi) => {
    const present = groups.get(gi);
    if (!present) return undefined;
    const roles = new Map<MemoryUsageRole, number>();
    for (const entry of present.flatMap((r) => r.roles))
      roles.set(entry.role, (roles.get(entry.role) ?? 0) + entry.tokens);
    return {
      day: present[0].day,
      input: present.reduce((sum, row) => sum + row.input, 0),
      cacheRead: present.reduce((sum, row) => sum + row.cacheRead, 0),
      cacheWrite: present.reduce((sum, row) => sum + row.cacheWrite, 0),
      output: present.reduce((sum, row) => sum + row.output, 0),
      roles: MEMORY_USAGE_ROLES.flatMap((role) => {
        const tokens = roles.get(role) ?? 0;
        return tokens > 0 ? [{ role, tokens }] : [];
      }),
    };
  });
  const presentRows = displayRows.flatMap((r) => (r ? [r] : []));
  const activeRoles = MEMORY_USAGE_ROLES.filter(
    (role) =>
      presentRows.some((r) => r.roles.some((e) => e.role === role && e.tokens > 0)) ||
      data.byRole.some((r) => r.role === role),
  );
  const spot = spotlight && activeRoles.includes(spotlight) ? spotlight : null;
  const drawRoles = spot
    ? [...activeRoles].sort((a, b) => Number(b === spot) - Number(a === spot))
    : activeRoles;
  const peak = Math.max(0, ...presentRows.map((r) => totalTokens(r)));

  const W = measuredW > 0 ? measuredW : mobile ? 364 : 1080;
  const H = mobile ? 190 : 210;
  const padL = mobile ? 40 : 52;
  const padR = 16;
  const padT = 14;
  const padB = 26;
  const plotW = Math.max(120, W - padL - padR);
  const plotH = H - padT - padB;
  const baseY = padT + plotH;

  const buckets = displayRows.map((row, index) => {
    const start = first + index * groupSize * step;
    const leftFrac = (Math.max(since, start) - since) / (until - since);
    const rightFrac =
      (Math.min(until, start + Math.min(groupSize, rawCount - index * groupSize) * step) - since) /
      (until - since);
    const left = padL + leftFrac * plotW;
    const right = padL + rightFrac * plotW;
    const width = right - left;
    const center = (left + right) / 2;
    const bar = Math.min(mobile ? 24 : 26, Math.max(mobile ? 4 : 6, width * 0.66), width * 0.88);
    const startLabel = (granularity === "hour" ? shortHour : shortDate).format(start);
    const end = Math.min(start + (groupSize - 1) * step, first + (bucketCount - 1) * step);
    const lastLabel = (granularity === "hour" ? shortHour : shortDate).format(end);
    const label =
      groupSize === 1
        ? (row?.day ?? startLabel)
        : [startLabel, lastLabel].filter((v, i, a) => i === 0 || v !== a[0]).join(" – ");
    const isShortHourly = granularity === "hour" && until - since <= 36 * 3_600_000;
    const xTick = isShortHourly ? hourOnly.format(start) : shortDate.format(start);
    let stacked = 0;
    const parts = row
      ? drawRoles.map((role) => {
          const value = row.roles.find((e) => e.role === role)?.tokens ?? 0;
          const yBot = peak ? baseY - (stacked / peak) * plotH : baseY;
          stacked += value;
          const yRawTop = peak ? baseY - (stacked / peak) * plotH : baseY;
          const height = value > 0 && peak > 0 ? Math.max(0.8, yBot - yRawTop) : 0;
          const yTop = height > 0 ? Math.max(padT, yBot - height) : yBot;
          return {
            role,
            label: rolesMeta[role].label,
            paint: rolesMeta[role].paint,
            value,
            yTop,
            height,
            bar,
          };
        })
      : [];
    return {
      iso: new Date(start).toISOString(),
      row,
      left,
      width,
      center,
      label,
      xTick,
      parts,
    };
  });

  const granLabel = tr(granularity === "hour" ? "chartHour" : "chartDay");
  const interval =
    groupSize === 1
      ? tr("utcGranularity", { granularity: granLabel })
      : granularity === "hour"
        ? tr("utcGroupHour", { hours: groupSize })
        : groupSize === 7
          ? tr("utcWeek")
          : tr("utcGroupDays", { days: groupSize });
  const totalPresent = presentRows.reduce((s, r) => s + totalTokens(r), 0);
  const spotTokens = spot
    ? presentRows.reduce(
        (sum, row) => sum + (row.roles.find((e) => e.role === spot)?.tokens ?? 0),
        0,
      )
    : 0;
  const descText = tr("chartDescription", {
    since: new Date(since).toISOString(),
    until: new Date(until).toISOString(),
    count: bucketCount,
    granularity: granLabel,
    detail: peak > 0 ? tr("memPeak", { count: count.format(peak) }) : tr("memNoPeak"),
  });

  const xTicks: { key: string; x: number; anchor: "start" | "middle" | "end"; text: string }[] = [];
  if (buckets.length > 0) {
    const isMultiDayHourly = granularity === "hour" && until - since > 36 * 3_600_000;
    if (isMultiDayHourly) {
      const dayStep = 86_400_000;
      const firstMid = Math.ceil(since / dayStep) * dayStep;
      let lastRight = -Infinity;
      for (let t = firstMid; t <= until; t += dayStep) {
        const frac = (t - since) / (until - since);
        const x = padL + frac * plotW;
        const text = shortDate.format(t);
        const estW = text.length * 6.2;
        const anchor: "start" | "middle" | "end" =
          x - estW / 2 < padL ? "start" : x + estW / 2 > W - padR ? "end" : "middle";
        const clampedX = anchor === "start" ? padL : anchor === "end" ? W - padR : x;
        const leftEdge =
          anchor === "start" ? clampedX : anchor === "end" ? clampedX - estW : clampedX - estW / 2;
        if (leftEdge < lastRight + 10) continue;
        lastRight = leftEdge + estW;
        xTicks.push({ key: `mid-${t}`, x: clampedX, anchor, text });
      }
    }
    if (xTicks.length === 0) {
      const midIdx = Math.floor(buckets.length / 2);
      const lastIdx = buckets.length - 1;
      let lastRight = -Infinity;
      const rightReserve = W - padR - 46;
      buckets.forEach((b, i) => {
        const want =
          i === 0 ||
          i === lastIdx ||
          i === midIdx ||
          (!mobile && buckets.length <= 24 && i % 4 === 0);
        if (!want) return;
        const anchor: "start" | "middle" | "end" =
          i === 0 ? "start" : i === lastIdx ? "end" : "middle";
        const x = i === 0 ? padL : i === lastIdx ? W - padR : b.center;
        const estW = b.xTick.length * 6.2;
        const leftEdge = anchor === "start" ? x : anchor === "end" ? x - estW : x - estW / 2;
        const rightEdge = leftEdge + estW;
        if (i !== lastIdx && i !== 0 && (leftEdge < lastRight + 8 || rightEdge > rightReserve))
          return;
        if (i === lastIdx && leftEdge < lastRight + 6 && xTicks.length > 1) xTicks.pop();
        lastRight = rightEdge;
        xTicks.push({ key: b.iso, x, anchor, text: b.xTick });
      });
    }
  }

  const hovered = hoverIdx !== null && hoverIdx < buckets.length ? buckets[hoverIdx] : null;
  const hoverTotal = hovered?.row ? totalTokens(hovered.row) : 0;
  const hoverLeft = hovered ? Math.min(Math.max(8, hovered.center - 98), Math.max(8, W - 208)) : 0;

  return (
    <figure className="usage-chart">
      <figcaption className="usage-chart-head">
        <div className="usage-chart-title">
          <h3>{tr("memTrend")}</h3>
          <span className="usage-chart-sub">{interval}</span>
          {spot && (
            <button
              type="button"
              className="usage-spot-chip"
              title={tr("memClear")}
              onClick={() => onSpot(spot)}
            >
              <span className="usage-legend-swatch" style={{ background: rolesMeta[spot].paint }} />
              <span className="clip">{`${rolesMeta[spot].label} · ${compact.format(spotTokens)} (${totalPresent > 0 ? ((spotTokens / totalPresent) * 100).toFixed(1) : "0.0"}%)`}</span>
              <Icon name="close" />
            </button>
          )}
        </div>
      </figcaption>
      <ul
        className="usage-legend"
        role="list"
        aria-label={tr("memLegend", { granularity: granLabel })}
      >
        {activeRoles.map((role) => {
          const active = spot === role;
          const meta = rolesMeta[role];
          return (
            <li key={role}>
              <button
                type="button"
                aria-pressed={active}
                className={`usage-legend-btn${active ? " active" : ""}${spot && !active ? " dimmed" : ""}`}
                onClick={() => onSpot(role)}
              >
                <i className="usage-legend-swatch" style={{ background: meta.paint }} />
                <span className="clip">{meta.label}</span>
                {active && <Icon name="close" />}
              </button>
            </li>
          );
        })}
      </ul>
      {valid ? (
        <div className="usage-chart-wrap" ref={wrapRef} onMouseLeave={() => setHoverIdx(null)}>
          <div className="usage-plot">
            <svg
              role="img"
              aria-label={tr("memChart", { granularity: granLabel })}
              aria-describedby={`${chartId}-desc`}
              width="100%"
              height={H}
              viewBox={`0 0 ${W} ${H}`}
            >
              <desc id={`${chartId}-desc`}>{descText}</desc>
              <g className="usage-grid" aria-hidden="true">
                {[0, 0.5, 1].map((t) => {
                  const y = baseY - plotH * t;
                  return (
                    <line
                      key={t}
                      className="usage-grid-line"
                      x1={padL}
                      y1={y}
                      x2={W - padR}
                      y2={y}
                    />
                  );
                })}
              </g>
              <g className="usage-token-axis" aria-hidden="true">
                {(peak > 0
                  ? [
                      [padT, compact.format(peak)],
                      [padT + plotH / 2, compact.format(peak / 2)],
                      [baseY, "0"],
                    ]
                  : [[baseY, "0"]]
                ).map(([y, lbl]) => (
                  <text
                    key={String(y)}
                    className="usage-axis-label"
                    x={padL - 6}
                    y={Number(y)}
                    dominantBaseline="central"
                    textAnchor="end"
                  >
                    {lbl}
                  </text>
                ))}
              </g>
              {buckets.map((bucket, idx) => {
                const nonZero = bucket.parts.filter((p) => p.value > 0 && peak > 0);
                const topSeg = nonZero.at(-1);
                const clipId = topSeg ? `${chartId}-bar-${idx}` : undefined;
                let clipD = "";
                if (topSeg) {
                  const r = Math.min(2, topSeg.bar / 2, Math.max(0, baseY - topSeg.yTop));
                  const x0 = bucket.center - topSeg.bar / 2;
                  const x1 = x0 + topSeg.bar;
                  const y0 = topSeg.yTop;
                  clipD = `M ${x0.toFixed(1)} ${baseY.toFixed(1)} L ${x0.toFixed(1)} ${(y0 + r).toFixed(1)} Q ${x0.toFixed(1)} ${y0.toFixed(1)} ${(x0 + r).toFixed(1)} ${y0.toFixed(1)} L ${(x1 - r).toFixed(1)} ${y0.toFixed(1)} Q ${x1.toFixed(1)} ${y0.toFixed(1)} ${x1.toFixed(1)} ${(y0 + r).toFixed(1)} L ${x1.toFixed(1)} ${baseY.toFixed(1)} Z`;
                }
                const bucketSummary = `${bucket.label} UTC — ${nonZero.length > 0 ? nonZero.map((p) => `${p.label}: ${count.format(p.value)}`).join(", ") : tr("noTokens")}`;
                return (
                  <g key={bucket.iso} className="usage-col">
                    <title>{bucketSummary}</title>
                    {clipId && clipD && (
                      <defs>
                        <clipPath id={clipId}>
                          <path d={clipD} />
                        </clipPath>
                      </defs>
                    )}
                    <g clipPath={clipId ? `url(#${clipId})` : undefined}>
                      {nonZero.map((p) => (
                        <rect
                          key={p.role}
                          x={bucket.center - p.bar / 2}
                          y={p.yTop}
                          width={p.bar}
                          height={p.height}
                          style={{ fill: p.paint }}
                          opacity={spot && p.role !== spot ? 0.22 : undefined}
                        />
                      ))}
                    </g>
                    <rect
                      className="usage-bucket-hit"
                      tabIndex={0}
                      aria-label={bucketSummary}
                      x={bucket.left}
                      y={padT}
                      width={bucket.width}
                      height={plotH}
                      onMouseEnter={() => setHoverIdx(idx)}
                      onMouseLeave={() => setHoverIdx((cur) => (cur === idx ? null : cur))}
                      onFocus={() => setHoverIdx(idx)}
                      onBlur={() => setHoverIdx((cur) => (cur === idx ? null : cur))}
                    />
                  </g>
                );
              })}
              <g className="usage-x-axis" aria-hidden="true">
                {xTicks.map((t) => (
                  <text
                    key={t.key}
                    className="usage-axis-label"
                    x={t.x}
                    y={H - 8}
                    textAnchor={t.anchor}
                  >
                    {t.text}
                  </text>
                ))}
              </g>
            </svg>
            {peak === 0 && <span className="usage-chart-empty">{tr("chartEmpty")}</span>}
          </div>
          {hovered && (
            <div className="usage-chart-tip" style={{ left: hoverLeft }} aria-hidden="true">
              <div className="usage-tip-head">
                <span>{hovered.label} (UTC)</span>
                <span>{hoverTotal > 0 ? compact.format(hoverTotal) : tr("noTokens")}</span>
              </div>
              {hovered.row &&
                hoverTotal > 0 &&
                hovered.parts
                  .filter((p) => p.value > 0)
                  .map((p) => (
                    <div className="usage-tip-row" key={p.role}>
                      <span>{p.label}</span>
                      <strong>{compact.format(p.value)}</strong>
                    </div>
                  ))}
            </div>
          )}
        </div>
      ) : (
        <p>{tr("chartInvalid")}</p>
      )}
    </figure>
  );
}

export function UsageMemoryView({
  data,
  since,
  until,
  granularity,
}: {
  data: MemoryUsageOverview;
  since: number;
  until: number;
  granularity: "day" | "hour";
}) {
  const tr = useUsageT();
  const rolesMeta = roleMeta(tr);
  const [spotlight, setSpotlight] = useState<MemoryUsageRole | null>(null);
  const { totals, byRole } = data;

  if (totals.calls === 0) {
    return (
      <section className="usage-memory-empty bp-empty" aria-label={tr("memUsage")}>
        <p role="status">{tr("memEmpty")}</p>
      </section>
    );
  }

  const prompt = totals.input + totals.cacheRead + totals.cacheWrite;
  const total = totalTokens(totals);
  const priced = (["reported", "channel-estimate", "api-equivalent"] as const).flatMap((kind) => {
    const amount = totals.costs[kind];
    if (amount === null || (kind === "reported" && amount <= 0)) return [];
    const label =
      kind === "reported"
        ? tr("reported")
        : kind === "channel-estimate"
          ? tr("channelShort")
          : tr("apiEquivShort");
    return [{ kind, label, amount }];
  });
  const toggleSpotlight = (role: MemoryUsageRole) =>
    setSpotlight((prev) => (prev === role ? null : role));

  const sub1 = tr("promptOutputCompact", {
    prompt: compact.format(prompt),
    output: compact.format(totals.output),
  });
  const sub2 = tr("cachePromptRatio", {
    read: compact.format(totals.cacheRead),
    prompt: compact.format(prompt),
  });
  const sub2Exact = tr("cachePromptRatio", {
    read: count.format(totals.cacheRead),
    prompt: count.format(prompt),
  });
  const sub3 = tr("pricedRatio", {
    priced: count.format(totals.calls - totals.unpriced),
    total: count.format(totals.calls),
  });

  return (
    <section className="usage-overview usage-memory tnum" aria-label={tr("memUsage")}>
      <div className="usage-kpis">
        <div className="usage-kpi">
          <div className="usage-kpi-label">
            <span>{tr("totalTokens")}</span>
            <span>{`${count.format(totals.calls)} ${tr(totals.calls === 1 ? "call" : "calls")}`}</span>
          </div>
          <div className="usage-kpi-val" title={count.format(total)}>
            <RollingText value={compact.format(total)} />
          </div>
          <div className="usage-kpi-sub">{sub1}</div>
          <div className="meter usage-mini-stack" aria-hidden="true">
            {total > 0 &&
              tokenKeys
                .filter((key) => key !== "cacheWrite" || totals.cacheWrite > 0)
                .map((key) => (
                  <span
                    key={key}
                    style={{
                      width: `${(totals[key] / total) * 100}%`,
                      background: `var(--usage-${key})`,
                    }}
                  />
                ))}
          </div>
        </div>
        <div className="usage-kpi">
          <div className="usage-kpi-label">
            <span>{tr("memShare")}</span>
          </div>
          <div className="usage-kpi-val">
            <RollingText value={share(totals.cacheRead, prompt)} />
          </div>
          <div className="usage-kpi-sub" title={sub2Exact}>
            {sub2}
          </div>
        </div>
        <div className="usage-kpi">
          <div className="usage-kpi-label">
            <span>{tr("memCost")}</span>
            <span>USD</span>
          </div>
          {priced.length === 1 ? (
            <div className="usage-kpi-val">
              <RollingText value={formatUsd(priced[0].amount)} />
            </div>
          ) : priced.length > 1 ? (
            <div className="usage-cost-rows">
              {priced.map(({ kind, label, amount }) => (
                <div className="usage-cost-row" key={kind}>
                  <span>{label}</span>
                  <strong>
                    <RollingText value={formatUsd(amount)} />
                  </strong>
                </div>
              ))}
            </div>
          ) : (
            <div className="usage-cost-amt">
              {totals.costs.reported === 0 ? "$0" : tr("memUnpriced")}
            </div>
          )}
          <div className="usage-kpi-sub">{sub3}</div>
        </div>
      </div>

      <MemoryTrendChart
        data={data}
        since={since}
        until={until}
        granularity={granularity}
        spotlight={spotlight}
        onSpot={toggleSpotlight}
      />

      <div className="usage-rank-pane usage-memory-pane">
        <div className="usage-rank-head">
          <h3>{tr("memRoles")}</h3>
          <span>{tr("memHint")}</span>
        </div>
        <div className="usage-mem-columns" aria-hidden="true">
          <span>{tr("memRole")}</span>
          <span>{tr("model")}</span>
          <span className="r">{tr("colCalls")}</span>
          <span className="r col-cache">{tr("colCache")}</span>
          <span className="r">{tr("colTokens")}</span>
          <span className="r">{tr("memCost")}</span>
        </div>
        <div className="usage-rank-rows" aria-label={tr("memRows")}>
          {byRole.map((row) => {
            const meta = rolesMeta[row.role];
            const rowPrompt = row.input + row.cacheRead + row.cacheWrite;
            const rowTotal = totalTokens(row);
            const active = spotlight === row.role;
            const partialCostTitle =
              row.usd !== null && row.unpricedCalls > 0
                ? tr("memPriced", {
                    priced: count.format(row.calls - row.unpricedCalls),
                    total: count.format(row.calls),
                  })
                : undefined;
            return (
              <button
                key={`${row.role}:${row.model ?? ""}:${row.channel ?? ""}`}
                type="button"
                className={`usage-mem-row${active ? " active" : ""}`}
                aria-pressed={active}
                onClick={() => toggleSpotlight(row.role)}
              >
                <span className="usage-rank-name">
                  <span className="usage-rank-dot" style={{ background: meta.paint }} />
                  <span className="usage-rank-name-text">{meta.label}</span>
                </span>
                <span className="usage-rank-name usage-mem-model">
                  <span
                    className="usage-rank-name-text"
                    title={
                      row.channel
                        ? `${row.model ?? tr("unknownModel")} (${row.channel})`
                        : (row.model ?? tr("unknownModel"))
                    }
                  >
                    {row.model ?? tr("unknownModel")}
                  </span>
                  {row.channel && <span className="usage-rank-tag">{row.channel}</span>}
                </span>
                <span className="usage-rank-num">{fmtCalls(row.calls)}</span>
                <span className="usage-rank-num col-cache">
                  {fmtCachePct(row.cacheRead, rowPrompt)}
                </span>
                <span className="usage-rank-tok" title={count.format(rowTotal)}>
                  {compact.format(rowTotal)}
                </span>
                <span
                  className={`usage-rank-num usage-mem-cost${row.usd === null ? " usage-mem-unpriced" : ""}`}
                  title={partialCostTitle}
                >
                  {row.usd !== null ? formatUsd(row.usd) : tr("memUnpriced")}
                </span>
              </button>
            );
          })}
        </div>
      </div>
    </section>
  );
}
