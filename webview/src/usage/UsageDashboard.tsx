import { exitPanel } from "../ui/useExitMotion";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { type UsageOverviewResponse, usageVendors } from "../../../shared/usage";
import { Icon } from "../ui/Icon";
import { useUsageT } from "../ui/i18n/usage";
import { requestBoxCapture, useBoxCaptureAvailable } from "../ui/selectionOverlay";
import { SegmentedControl, type SegmentedOption } from "../ui/SegmentedControl";
import { useDialogKeys } from "../workspace/DialogFrame";
import { UsageOverview, type TrendMode, type WorkspaceRef } from "./UsageOverview";
import "./UsageDashboard.css";
type Preset = "24h" | "7d" | "30d" | "90d";
type Range = Preset | { since: number; until: number };
const DAY = 86_400_000;
const RANGES = (["24h", "7d", "30d", "90d", "Custom"] as const).map((v) => ({
  value: v,
  label: v,
}));
type Retained = { data: UsageOverviewResponse; granularity: "hour" | "day"; channelLabel: string };
const OVERVIEW_CACHE_LIMIT = 24;
const overviewCache = new Map<string, Retained>();
const cacheKey = (range: Range, channels: readonly string[]) =>
  JSON.stringify([range, [...channels].sort()]);
function putCachedOverview(key: string, value: Retained) {
  overviewCache.delete(key);
  overviewCache.set(key, value);
  if (overviewCache.size > OVERVIEW_CACHE_LIMIT) {
    const oldest = overviewCache.keys().next().value;
    if (oldest !== undefined) overviewCache.delete(oldest);
  }
}
export function clearUsageOverviewCache() {
  overviewCache.clear();
}
const COST_KINDS = ["reported", "channel-estimate", "api-equivalent"] as const;
const USAGE_SOURCES = new Set<string>(["acp", "pi", "codex"]);
const isPlainObject = (v: unknown): v is Record<string, unknown> => {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const proto: unknown = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};
const nonNeg = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;
const nonNegInt = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const validOtherSessions = (v: unknown) =>
  isPlainObject(v) && nonNegInt(v.count) && nonNeg(v.tokens);
const validUnattributed = (v: unknown) =>
  isPlainObject(v) &&
  nonNeg(v.tokens) &&
  nonNegInt(v.calls) &&
  isPlainObject(v.sources) &&
  Object.entries(v.sources).every(
    ([source, entry]) =>
      USAGE_SOURCES.has(source) &&
      isPlainObject(entry) &&
      nonNegInt(entry.calls) &&
      nonNeg(entry.tokens),
  );
function validateOverview(payload: unknown): UsageOverviewResponse {
  const d = payload as UsageOverviewResponse | null;
  const costOk = (v: unknown) => v === null || (typeof v === "number" && Number.isFinite(v));
  const bad =
    !isPlainObject(d) ||
    typeof d.sourcesPending !== "boolean" ||
    ![d.incompleteSources, d.since, d.until].every(nonNegInt) ||
    ![d.count, d.promptBearing, d.unpriced].every(nonNeg) ||
    ![d.input, d.cacheRead, d.cacheWrite, d.output].every(nonNeg) ||
    d.since >= d.until ||
    ![d.since, d.until].every((ms) => Number.isFinite(new Date(ms).getTime())) ||
    d.availableChannels?.every((c) => typeof c === "string") !== true ||
    [d.trend, d.ranking, d.sessionRanking].some((a) => !Array.isArray(a)) ||
    !validOtherSessions(d.otherSessions) ||
    !validUnattributed(d.unattributed) ||
    COST_KINDS.some((k) => !costOk(d.costs?.[k]));
  if (bad) throw new Error("Usage overview missing");
  return d;
}
type DashboardProps = {
  onClose: () => void;
  onSelectWorkspace?: (id: string) => void;
  workspaces?: readonly WorkspaceRef[];
};
export function UsageDashboard({ onClose, onSelectWorkspace, workspaces }: DashboardProps) {
  const tr = useUsageT();
  const page = useRef<HTMLDivElement>(null);
  useDialogKeys(page, { onEscape: onClose });
  const [mode, setMode] = useState<TrendMode>("types");
  const [st, setSt] = useState({
    range: "30d" as Range,
    vendor: "",
    channels: [] as string[],
    channelLabel: "",
    version: 0,
    refresh: false,
  });
  const [customOpen, setCustomOpen] = useState(false);
  const [fromDate, setFromDate] = useState(NaN);
  const [throughDate, setThroughDate] = useState(NaN);
  // Native date inputs expose UTC midnight; advance Through to make the date inclusive.
  const customUntil = throughDate + DAY;
  const canApply =
    fromDate >= 0 && fromDate <= throughDate && Number.isFinite(new Date(customUntil).getTime());
  const key = cacheKey(st.range, st.channels);
  const [shown, setShown] = useState<Retained | null>(() => overviewCache.get(key) ?? null);
  const [availableChannels, setAvailableChannels] = useState(
    () => shown?.data.availableChannels ?? [],
  );
  const apply = (patch: Partial<typeof st>) => {
    const nextRange = patch.range ?? st.range;
    const nextChannels = patch.channels ?? st.channels;
    if (!patch.refresh) {
      const cached = overviewCache.get(cacheKey(nextRange, nextChannels));
      if (cached) setShown({ ...cached, channelLabel: patch.channelLabel ?? st.channelLabel });
    }
    setSt((p) => ({ ...p, ...patch, refresh: patch.refresh ?? false, version: p.version + 1 }));
  };
  const [keys, setKeys] = useState({ ready: "", failed: "", pending: "" });
  const range = st.range;
  const hourly =
    typeof range === "string"
      ? range === "24h" || range === "7d"
      : range.until - range.since <= 7 * DAY;
  const granularity = hourly ? "hour" : "day";
  const params = new URLSearchParams(
    typeof range === "string"
      ? { range, granularity }
      : { since: String(range.since), until: String(range.until) },
  );
  if (st.channels.length === 1) params.set("channel", st.channels[0]);
  if (st.channels.length > 1) params.set("channels", [...st.channels].sort().join(","));
  if (st.refresh) params.set("refresh", "1");
  const url = `api/usage/overview?${params}`;
  useEffect(() => {
    const controller = new AbortController();
    setKeys((k) => ({ ...k, pending: url }));
    void (async () => {
      try {
        const response = await fetch(url, { signal: controller.signal, cache: "no-store" });
        if (response.status === 401 || response.status === 403) {
          overviewCache.clear();
          if (controller.signal.aborted) return;
          setShown(null);
          setAvailableChannels([]);
          setKeys((k) => ({ ...k, failed: url, pending: k.pending === url ? "" : k.pending }));
          return;
        }
        if (!response.ok) throw new Error("Usage request failed");
        const payload = validateOverview(await response.json());
        if (controller.signal.aborted) return;
        const next: Retained = { data: payload, granularity, channelLabel: st.channelLabel };
        putCachedOverview(key, next);
        setShown(next);
        setAvailableChannels(payload.availableChannels);
        setKeys((k) => ({ ...k, ready: url, failed: k.failed === url ? "" : k.failed }));
      } catch {
        if (controller.signal.aborted) return;
        setKeys((k) => ({ ...k, failed: url }));
      }
      setKeys((k) => (k.pending === url ? { ...k, pending: "" } : k));
    })();
    return () => controller.abort();
  }, [url, key, granularity, st.channelLabel, st.version]);
  const data = shown?.data ?? null;
  const fetching = keys.pending === url,
    isFailed = keys.failed === url;
  const refreshing = st.refresh && fetching;
  const loadState =
    data && !refreshing && (fetching ? tr("updatingUsage") : isFailed ? tr("updateFailed") : "");
  const vendors = usageVendors(availableChannels);
  const vendor = vendors.find(({ id }) => id === st.vendor);
  const channelOptions: SegmentedOption<string>[] = [
    { value: "", label: tr("allVendor"), title: tr("allChannels") },
    ...vendors.map(({ id, label }) => ({ value: id, label })),
  ];
  const selectVendor = (id: string) => {
    const next = vendors.find((candidate) => candidate.id === id);
    apply({
      vendor: id,
      channels: next?.channels.map((channel) => channel.id) ?? [],
      channelLabel: next?.label ?? "",
    });
  };
  const subchannels = vendor && vendor.channels.length > 1 && (
    <SegmentedControl
      className="usage-subchannels"
      label={tr("vendorChannels", { vendor: vendor.label })}
      values={st.channels}
      options={vendor.channels.map(({ id, label }) => ({ value: id, label }))}
      onChange={(id) => {
        const active = vendor.channels.filter((channel) => st.channels.includes(channel.id));
        const removing = active.some((channel) => channel.id === id);
        const next = vendor.channels.filter((channel) =>
          removing
            ? channel.id !== id && (active.length === 1 || st.channels.includes(channel.id))
            : channel.id === id || st.channels.includes(channel.id),
        );
        apply({
          channels: next.map((channel) => channel.id),
          channelLabel:
            next.length === vendor.channels.length
              ? vendor.label
              : `${vendor.label} · ${next.map((channel) => channel.label).join(" + ")}`,
        });
      }}
    />
  );
  const emptyText = fetching || !isFailed ? tr("loading") : tr("loadError");
  const canBoxCapture = useBoxCaptureAvailable();
  const partialTitle = tr("partialTitle", { count: data?.incompleteSources ?? 0 });
  const scanChip = (
    <span className="bp-chip warn" role="status">
      {tr("scanPendingChip")}
    </span>
  );
  return createPortal(
    <div
      ref={exitPanel}
      className="board-overlay"
      onClick={(e) => e.target === e.currentTarget && onClose()}
    >
      <div
        ref={page}
        className="board-page usage-page"
        role="dialog"
        aria-modal="true"
        aria-label={tr("usageTitle")}
      >
        <header className="bp-head usage-head">
          <span className="bp-name">{tr("usageTitle")}</span>
          {data && (data.sourcesPending || data.incompleteSources > 0) && (
            <span className="bp-statuses">
              {data.sourcesPending && scanChip}
              {data.incompleteSources > 0 && (
                <span className="bp-chip warn" title={partialTitle}>
                  {tr("partialChip", { count: data.incompleteSources })}
                </span>
              )}
            </span>
          )}
          <SegmentedControl
            className="usage-range"
            label={tr("rangeLabel")}
            value={customOpen || typeof range !== "string" ? "Custom" : range}
            options={RANGES}
            onChange={(next) => {
              setCustomOpen(next === "Custom");
              if (next !== "Custom") {
                setFromDate(NaN);
                setThroughDate(NaN);
                apply({ range: next });
              }
            }}
          />
          {customOpen && (
            <form
              className="usage-custom-range"
              aria-label="Custom UTC dates"
              onSubmit={(e) => {
                e.preventDefault();
                if (canApply) apply({ range: { since: fromDate, until: customUntil } });
              }}
            >
              <label>
                From
                <input
                  type="date"
                  min="1970-01-01"
                  onChange={(e) => setFromDate(e.currentTarget.valueAsNumber)}
                />
              </label>
              <label>
                Through
                <input
                  type="date"
                  min="1970-01-01"
                  onChange={(e) => setThroughDate(e.currentTarget.valueAsNumber)}
                />
              </label>
              <button className="btn-inline btn-quiet" type="submit" disabled={!canApply}>
                Apply
              </button>
            </form>
          )}
          <SegmentedControl
            className="usage-channel"
            label={tr("vendorLabel")}
            value={st.vendor}
            options={channelOptions}
            onChange={selectVendor}
          />
          <div className="usage-head-actions">
            <span className="usage-load-state" role="status" aria-live="polite" aria-atomic="true">
              {loadState}
            </span>
            <button
              type="button"
              className="side-panel-btn"
              aria-label={tr("refresh")}
              title={tr("refresh")}
              aria-busy={refreshing}
              onClick={() => apply({ refresh: true })}
            >
              <Icon name="refresh" className={refreshing ? "action-spinning" : undefined} />
            </button>
            {canBoxCapture && (
              <button
                type="button"
                className="side-panel-btn bp-box"
                data-box-capture-trigger=""
                aria-label={tr("boxSelectLabel")}
                title={tr("boxSelectTitle")}
                onClick={() => requestBoxCapture()}
              >
                <Icon name="box" />
              </button>
            )}
            <button
              type="button"
              className="side-panel-btn bp-close"
              aria-label={tr("close")}
              title={tr("close")}
              data-dialog-focus
              onClick={onClose}
            >
              <Icon name="close" />
            </button>
          </div>
        </header>
        <div className="usage-scroll" aria-busy={fetching || (keys.ready !== url && !isFailed)}>
          {!data && (
            <div className="bp-empty">
              <p role="status">{emptyText}</p>
            </div>
          )}
          {data && shown && (
            <UsageOverview
              data={data}
              since={data.since}
              granularity={shown.granularity}
              until={data.until}
              channelLabel={shown.channelLabel || (st.vendor ? tr("allChannels") : "")}
              modelFilter={subchannels}
              mode={mode}
              setMode={setMode}
              workspaces={workspaces}
              onSessionSelect={(row) => onSelectWorkspace?.(row.workspaceId)}
            />
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}
