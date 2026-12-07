import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";
import {
  type UsageGranularity,
  type UsageJourney,
  type UsageObservation,
  type UsageOverview as OverviewData,
  usageUnits,
} from "../../../shared/usage";
import { DialogFrame } from "../workspace/DialogFrame";
import { recordTelemetry } from "../ui/telemetry";
import { Icon } from "../ui/Icon";
import { useUsageT } from "../ui/i18n/usage";
import { UsageOverview, type TrendMode } from "./UsageOverview";
import { formatRecordTime, useUsageFormat, tokenParts } from "./format";
export { formatRecordTime } from "./format";
import "./UsageDashboard.css";

const sourceLabel: Record<UsageObservation["source"], string> = {
  acp: "ACP",
  pi: "Pi",
  codex: "Codex",
};
type RecordFilter = "workspace" | "session" | "turn";

function field(label: string, value: ReactNode) {
  return (
    <>
      <dt>{label}</dt>
      <dd>{value}</dd>
    </>
  );
}

function selectField<T extends string>(
  label: string,
  value: T,
  change: (value: T) => void,
  options: ReactNode,
  disabled?: boolean,
) {
  return (
    <label className="dialog-field">
      <span>{label}</span>
      <select
        value={value}
        disabled={disabled}
        onChange={(event) => change(event.target.value as T)}
      >
        {options}
      </select>
    </label>
  );
}

const option = (value: string, label = value) => (
  <option key={value} value={value}>
    {label}
  </option>
);

function JourneyRow({
  row,
  onFilter,
}: {
  row: UsageJourney["rows"][number];
  onFilter: (field: RecordFilter, value: string) => void;
}) {
  const tr = useUsageT();
  const { count, share, usd } = useUsageFormat();
  const date = row.timestamp === null ? null : new Date(row.timestamp);
  const iso = date?.toISOString();
  const filterButton = (field: RecordFilter, value: string, label = value) => (
    <button type="button" className="usage-filter-link" onClick={() => onFilter(field, value)}>
      {label}
    </button>
  );
  const event = "kind" in row;
  const title = event ? row.name : (row.model ?? tr("unknownModel"));
  return (
    <details className="usage-row">
      <summary tabIndex={0}>
        <span className="usage-row-name" title={title}>
          {title}
        </span>
        <span className="usage-row-type">
          <span>{sourceLabel[row.source]}</span>{" "}
          <span className="usage-row-kind">{tr(event ? row.kind : row.unit)}</span>
        </span>
        <span className="usage-row-time">
          {date ? <time dateTime={iso}>{formatRecordTime(date)}</time> : tr("unknownTime")}
        </span>
        <span className="usage-row-total">
          {!event &&
            tr("tokens", {
              count: count.format(row.input + row.cacheRead + row.cacheWrite + row.output),
            })}
        </span>
      </summary>
      <dl className="usage-details">
        {iso && field(tr("timestampUtc"), <time dateTime={iso}>{iso}</time>)}
        {field(tr("id"), row.id)}
        {(row.workspaceId || row.workspaceName) &&
          field(
            tr("workspace"),
            <>
              {row.workspaceName &&
                filterButton("workspace", row.workspaceId ?? row.workspaceName, row.workspaceName)}
              {row.workspaceId && filterButton("workspace", row.workspaceId)}
            </>,
          )}
        {field(tr("sessionId"), filterButton("session", row.sessionId))}
        {!event &&
          row.piSessionId &&
          field(tr("piSessionId"), filterButton("session", row.piSessionId))}
        {row.turnId !== undefined && field(tr("turn"), filterButton("turn", row.turnId))}
        {!event && (
          <>
            {field(tr("channel"), row.channel || tr("unknown"))}
            {tokenParts
              .filter((key) => key !== "cacheWrite" || row.cacheWrite > 0)
              .map((key) => (
                <Fragment key={key}>{field(tr(key), count.format(row[key]))}</Fragment>
              ))}
            {row.unit === "inference" &&
              field(
                tr("cacheReadShare"),
                share(row.cacheRead, row.input + row.cacheRead + row.cacheWrite),
              )}
            <dt>{tr("price")}</dt>
            <dd>
              {tr(row.price.kind)}
              {row.price.usd !== null && `: ${usd.format(row.price.usd)} USD`}
              {row.price.asOf && ` (${tr("priceAsOf", { date: row.price.asOf })})`}
            </dd>
            {!!row.toolCalls?.length && (
              <>
                <dt>{tr("linkedTools")}</dt>
                <dd>
                  <ul>
                    {row.toolCalls.map((tool) => (
                      <li key={tool.id}>
                        {tool.name} ({tool.id})
                      </li>
                    ))}
                  </ul>
                </dd>
              </>
            )}
          </>
        )}
      </dl>
    </details>
  );
}

const textFields = {
  model: "model",
  channel: "channel",
  workspace: "workspace",
  session: "session",
} as const;
type TextField = keyof typeof textFields;
const textKeys = Object.keys(textFields) as TextField[];
const containsKey = {
  model: "modelContains",
  channel: "channelContains",
  workspace: "workspaceContains",
  session: "sessionContains",
} as const;
const filterLabels = { ...textFields, source: "source", turn: "turn" } as const;
type FilterField = keyof typeof filterLabels;
const filterKeys = Object.keys(filterLabels) as FilterField[];
const emptyDraft = { model: "", channel: "", workspace: "", session: "" };
const emptyFilters = { ...emptyDraft, source: "", turn: "" };
const ranges = {
  "24h": "24h",
  "7d": "7d",
  "30d": "30d",
  "90d": "90d",
};
const units = { inference: "inference", turn: "turn", session: "session" } as const;
const defaultUnit = "inference";
type ReportingUnit = UsageObservation["unit"];
type Range = keyof typeof ranges;
type WorkspaceOption = { id: string; name: string };
type View = "overview" | "journey";
type UsageSourceStatus = {
  incompleteSources: number;
  sourcesPending: boolean;
  since: number;
  until: number;
};
type UsageData = UsageSourceStatus & {
  unit: UsageObservation["unit"];
  granularity: UsageGranularity;
  filters: typeof emptyFilters;
} & ({ view: "overview"; payload: OverviewData } | { view: "journey"; payload: UsageJourney });
type UsageLoad =
  { version: number; status: "error" } | { version: number; status: "ready"; data: UsageData };

function workspaceLabel({ id, name }: WorkspaceOption) {
  return name === id ? id : `${name} (${id.slice(0, 8)})`;
}

export function UsageDashboard({
  onClose,
  workspaces = [],
}: {
  onClose: () => void;
  workspaces?: readonly WorkspaceOption[];
}) {
  const tr = useUsageT();
  const { count } = useUsageFormat();
  const body = useRef<HTMLDivElement>(null);
  const recordsTab = useRef<HTMLButtonElement>(null);
  const [mode, setMode] = useState<TrendMode>("types");
  const [view, setView] = useState<View>("overview");
  const chooseView = (next: View) => {
    if (view === next) return;
    if (next === "journey") recordTelemetry("usage.records");
    setView(next);
  };
  const [range, setRange] = useState<Range>("30d");
  const [unit, setUnit] = useState<ReportingUnit>(defaultUnit);
  const [availableUnits, setAvailableUnits] = useState<ReportingUnit[]>([]);
  const [granularity, setGranularity] = useState<UsageGranularity>("day");
  const [filters, setFilters] = useState(emptyFilters);
  // Stage free-text substring inputs separately so typing does not fire a ledger query per keystroke.
  const [draft, setDraft] = useState(emptyDraft);
  const [drilldown, setDrilldown] = useState<WorkspaceOption | null>(null);
  const [knownModels, setKnownModels] = useState<string[]>([]);
  const [request, setRequest] = useState<{
    version: number;
    refresh: boolean;
    page: number;
    until?: number;
  }>({
    version: 0,
    refresh: false,
    page: 1,
  });
  const [jump, setJump] = useState("1");
  const [load, setLoad] = useState<UsageLoad>();
  const [retained, setRetained] = useState<Extract<UsageLoad, { status: "ready" }>>();
  const { version } = request;

  // Pin `until` when paging or drilling into a session so live incoming turns do not shift page offsets.
  const navigate = (page = 1, until?: number, refresh = false) => {
    setRequest((previous) => ({ version: previous.version + 1, refresh, page, until }));
    setJump(String(page));
  };

  const changeFilter = (field: FilterField, value: string) => {
    setFilters((previous) => ({ ...previous, [field]: value }));
    if (field in textFields) setDraft((previous) => ({ ...previous, [field]: value }));
    navigate(1, drilldown ? request.until : undefined);
  };

  const shortRange = range === "24h" || range === "7d";
  const params = new URLSearchParams({ range, unit, granularity });
  for (const field of filterKeys) if (filters[field]) params.set(field, filters[field]);
  if (view === "journey") {
    params.set("page", String(request.page));
    if (drilldown) params.set("workspaceId", drilldown.id);
  }
  if (request.until !== undefined) params.set("until", String(request.until));
  if (request.refresh) params.set("refresh", "1");
  const url = `api/usage/${view}?${params}`;

  useEffect(() => {
    const controller = new AbortController();
    async function fetchUsage() {
      try {
        const response = await fetch(url, { signal: controller.signal, cache: "no-store" });
        if (!response.ok) throw new Error("Usage request failed");
        const payload = (await response.json()) as Partial<
          OverviewData & UsageJourney & UsageSourceStatus
        > | null;
        if (controller.signal.aborted) return;
        if (!payload) throw new Error("Usage response missing");
        const { incompleteSources, since, until, availableUnits: foundUnits } = payload;
        if (
          incompleteSources === undefined ||
          !Number.isSafeInteger(incompleteSources) ||
          incompleteSources < 0 ||
          since === undefined ||
          !Number.isSafeInteger(since) ||
          until === undefined ||
          !Number.isSafeInteger(until) ||
          since >= until
        )
          throw new Error("Usage source status or window missing");
        if (!Array.isArray(foundUnits) || foundUnits.some((value) => !usageUnits.includes(value)))
          throw new Error("Usage reporting units missing");
        const status = {
          incompleteSources,
          sourcesPending: payload.sourcesPending === true,
          since,
          until,
        };
        let data: UsageData;
        if (view === "overview") {
          if (
            !Array.isArray(payload.trend) ||
            !Array.isArray(payload.ranking) ||
            !Array.isArray(payload.sessionRanking) ||
            !payload.costs ||
            typeof payload.count !== "number" ||
            typeof payload.promptBearing !== "number"
          )
            throw new Error("Usage overview missing");
          const models = payload.ranking.flatMap(({ model }) => (model ? [model] : []));
          setKnownModels((previous) => [...new Set([...previous, ...models])]);
          data = { view, payload: payload as OverviewData, unit, granularity, filters, ...status };
        } else {
          const { total, page, pageSize } = payload;
          if (
            !Array.isArray(payload.rows) ||
            total === undefined ||
            !Number.isSafeInteger(total) ||
            total < 0 ||
            page === undefined ||
            !Number.isSafeInteger(page) ||
            page < 1 ||
            pageSize === undefined ||
            !Number.isSafeInteger(pageSize) ||
            pageSize < 1
          )
            throw new Error("Records page missing");
          data = { view, payload: payload as UsageJourney, unit, granularity, filters, ...status };
          setJump(String(page));
        }
        setAvailableUnits(foundUnits);
        // A ledger with only a non-default unit should open on the available records.
        if (unit === defaultUnit && foundUnits.length === 1 && foundUnits[0] !== unit) {
          setUnit(foundUnits[0]);
          setRequest((previous) => ({
            ...previous,
            version: previous.version + 1,
            refresh: false,
            until,
          }));
          return;
        }
        const ready = { version, status: "ready" as const, data };
        setRetained(ready);
        setLoad(ready);
      } catch {
        if (!controller.signal.aborted) setLoad({ version, status: "error" });
      }
    }
    void fetchUsage();
    return () => controller.abort();
  }, [url, version, view, filters, granularity, unit]);

  const current = load?.version === version ? load : undefined;
  const previous = retained?.data.view === view ? retained : undefined;
  const displayed = current?.status === "ready" ? current : previous;
  const data = displayed?.data ?? null;
  const journey = data?.view === "journey" ? data.payload : null;

  const activeFilters = filterKeys.filter((field) => filters[field]);
  const activeCount = activeFilters.length + Number(drilldown !== null);
  const lastPage = journey ? Math.max(1, Math.ceil(journey.total / journey.pageSize)) : 1;
  // Block page jumps while a filter change is in flight so `lastPage` cannot be evaluated against stale totals.
  const canPaginate = current?.status === "ready";

  const goToPage = (page: number) => {
    if (
      canPaginate &&
      journey &&
      data &&
      Number.isSafeInteger(page) &&
      page >= 1 &&
      page <= lastPage &&
      page !== journey.page
    )
      navigate(page, request.until ?? data.until);
  };

  const pageButton = (
    icon: "first" | "previous" | "next" | "last",
    label: string,
    title: string,
    target: number,
    blocked: boolean,
  ) => (
    <button
      type="button"
      className="btn-secondary usage-page-button"
      aria-label={label}
      title={title}
      disabled={!canPaginate || !journey || blocked}
      onClick={() => goToPage(target)}
    >
      <Icon name={icon} />
    </button>
  );

  const page = journey?.page ?? request.page;
  const selectedWorkspace = workspaces.find(({ id }) => id === filters.workspace);
  const loadState = data
    ? !current
      ? tr("updatingUsage")
      : current.status === "error"
        ? tr("updateFailed")
        : ""
    : "";

  return (
    <DialogFrame
      title={tr("dashboard")}
      className="usage-dialog"
      onClose={onClose}
      titleAside={
        <span
          className={`usage-load-state${data && current?.status === "error" ? " usage-warning" : ""}`}
          role="status"
          aria-live="polite"
          aria-atomic="true"
        >
          {loadState}
        </span>
      }
    >
      <div className="usage-toolbar">
        <div className="bp-views usage-views" role="group" aria-label={tr("views")}>
          {(
            [
              ["overview", tr("overview")],
              ["journey", tr("journey")],
            ] as const
          ).map(([value, label]) => (
            <button
              key={value}
              type="button"
              ref={value === "journey" ? recordsTab : undefined}
              aria-pressed={view === value}
              onClick={() => {
                if (view !== value) {
                  chooseView(value);
                  setDrilldown(null);
                  const pinned =
                    request.until ?? (current?.status === "ready" ? data?.until : undefined);
                  if (drilldown && body.current) body.current.scrollTop = 0;
                  navigate(1, drilldown ? pinned : undefined);
                }
              }}
            >
              {label}
            </button>
          ))}
        </div>
        <div className="usage-quick-filters">
          {selectField(
            tr("window"),
            range,
            (next) => {
              setRange(next);
              setGranularity(next === "24h" ? "hour" : "day");
              navigate();
            },
            Object.keys(ranges).map((value) => option(value, tr(value as Range))),
          )}
          {selectField(
            tr("granularity"),
            granularity,
            (next) => {
              setGranularity(next);
              navigate();
            },
            <>
              {option("day", tr("day"))}
              {shortRange && option("hour", tr("hour"))}
            </>,
            !shortRange,
          )}
          {(unit !== defaultUnit || availableUnits.length > 1) &&
            selectField(
              tr("reportingUnit"),
              unit,
              (next) => {
                setUnit(next);
                navigate(1, request.until);
              },
              usageUnits
                .filter((value) => value === unit || availableUnits.includes(value))
                .map((value) => option(value, tr(units[value]))),
            )}
        </div>
      </div>
      <div ref={body} className="dialog-body usage-body" aria-busy={!current}>
        <details className="usage-filters">
          <summary tabIndex={0}>
            {activeCount > 0 ? tr("filtersWithCount", { count: activeCount }) : tr("filters")}
          </summary>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              const applied = {
                model: draft.model.trim(),
                channel: draft.channel.trim(),
                workspace: draft.workspace.trim(),
                session: draft.session.trim(),
              };
              setDraft(applied);
              setFilters((previous) => ({ ...previous, ...applied }));
              navigate(1, drilldown ? request.until : undefined);
            }}
          >
            <div className="usage-filter-grid">
              {selectField(
                tr("source"),
                filters.source,
                (value) => changeFilter("source", value),
                <>
                  {option("", tr("allSources"))}
                  {Object.entries(sourceLabel).map(([value, label]) => option(value, label))}
                </>,
              )}
              {selectField(
                tr("workspace"),
                filters.workspace,
                (value) => changeFilter("workspace", value),
                <>
                  {option("", tr("allWorkspaces"))}
                  {!selectedWorkspace &&
                    filters.workspace &&
                    option(filters.workspace, tr("textFilter", { value: filters.workspace }))}
                  {workspaces.map((workspace) => option(workspace.id, workspaceLabel(workspace)))}
                </>,
              )}
              {selectField(
                tr("model"),
                filters.model,
                (value) => changeFilter("model", value),
                <>
                  {option("", tr("allModels"))}
                  {filters.model &&
                    !knownModels.includes(filters.model) &&
                    option(filters.model, tr("textFilter", { value: filters.model }))}
                  {knownModels.map((model) => option(model))}
                </>,
              )}
              {textKeys.map((field) => (
                <label className="dialog-field" key={field}>
                  <span>
                    {field === "session" ? tr("sessionContains") : tr(containsKey[field])}
                  </span>
                  <input
                    maxLength={256}
                    value={draft[field]}
                    onChange={(event) =>
                      setDraft((previous) => ({ ...previous, [field]: event.target.value }))
                    }
                  />
                </label>
              ))}
            </div>
            <div className="usage-controls">
              <button type="submit" className="btn-secondary">
                {textKeys.some((field) => draft[field] !== filters[field])
                  ? tr("applyChanges")
                  : tr("applyFilters")}
              </button>
              <button
                type="button"
                className="btn-secondary"
                onClick={() => {
                  setDraft(emptyDraft);
                  setFilters(emptyFilters);
                  setDrilldown(null);
                  navigate(1, drilldown ? request.until : undefined);
                }}
              >
                {tr("clearFilters")}
              </button>
            </div>
          </form>
        </details>
        {activeCount > 0 && (
          <ul className="bp-chips usage-chips" aria-label={tr("activeFilters")}>
            {drilldown && (
              <li>
                <button
                  type="button"
                  className="bp-chip"
                  aria-pressed={true}
                  aria-label={tr("removePanelSessionFilter", { value: workspaceLabel(drilldown) })}
                  onClick={() => {
                    setDrilldown(null);
                    navigate(1, request.until);
                  }}
                >
                  {tr("panelSession", { value: workspaceLabel(drilldown) })}{" "}
                  <span aria-hidden="true">×</span>
                </button>
              </li>
            )}
            {activeFilters.map((field) => {
              const value =
                field === "workspace" && selectedWorkspace
                  ? workspaceLabel(selectedWorkspace)
                  : field === "source"
                    ? sourceLabel[filters.source as UsageObservation["source"]]
                    : filters[field];
              return (
                <li key={field}>
                  <button
                    type="button"
                    className="bp-chip"
                    aria-pressed={true}
                    aria-label={tr("removeFilter", {
                      field: tr(filterLabels[field]).toLowerCase(),
                      value,
                    })}
                    onClick={() => changeFilter(field, "")}
                  >
                    {tr("labeledValue", { field: tr(filterLabels[field]), value })}{" "}
                    <span aria-hidden="true">×</span>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
        {!current && !data && (
          <p className="usage-notice" role="status">
            {tr("loading")}
          </p>
        )}
        {current?.status === "error" && !data && (
          <p className="usage-notice" role="status">
            {tr("loadError")}
          </p>
        )}
        {data?.view === "journey" && data.sourcesPending && (
          <p className="usage-notice usage-warning" role="status">
            {tr("scanPending")}
          </p>
        )}
        {data?.view === "journey" && data.incompleteSources > 0 && (
          <p className="usage-notice usage-warning">
            {tr(data.incompleteSources === 1 ? "sourceIncomplete" : "sourcesIncomplete", {
              count: count.format(data.incompleteSources),
            })}
          </p>
        )}
        {data?.view === "overview" && (
          <UsageOverview
            mode={mode}
            setMode={setMode}
            data={data.payload}
            incompleteSources={data.incompleteSources}
            sourcesPending={data.sourcesPending}
            since={data.since}
            until={data.until}
            granularity={data.granularity}
            unit={data.unit}
            model={data.filters.model}
            onModelChange={(model: string) => changeFilter("model", model)}
            canOpenSession={current?.status === "ready"}
            onSessionSelect={({ workspaceId, workspaceName }) => {
              if (body.current) body.current.scrollTop = 0;
              recordsTab.current?.focus({ preventScroll: true });
              setDrilldown({ id: workspaceId, name: workspaceName || workspaceId });
              chooseView("journey");
              navigate(1, data.until);
            }}
          />
        )}
        {journey && data && (
          <section aria-label={tr("journey")}>
            <p className="usage-journey-note">
              {tr("recordsOrderLocal")}
              {(data.filters.model || data.filters.channel) && ` ${tr("eventsExcluded")}`}
            </p>
            {!journey.rows.length ? (
              <p className="usage-notice" role="status">
                {tr("noMatchingRecords")}
              </p>
            ) : (
              <ol
                className="usage-journey"
                aria-label={tr("recordsList")}
                role="list"
                key={displayed?.version}
              >
                {journey.rows.map((row) => (
                  <li key={JSON.stringify(["kind" in row, row.source, row.sessionId, row.id])}>
                    <JourneyRow row={row} onFilter={changeFilter} />
                  </li>
                ))}
              </ol>
            )}
          </section>
        )}
      </div>
      <div className="dialog-actions usage-actions">
        {view === "journey" && (
          <form
            className="usage-controls usage-pages"
            aria-label={tr("recordPages")}
            onSubmit={(event) => {
              event.preventDefault();
              goToPage(Number(jump));
            }}
          >
            <span aria-live="polite">
              {journey
                ? tr("pageSummary", {
                    page: journey.page,
                    pages: lastPage,
                    count: count.format(journey.total),
                  })
                : tr("pageStatus", { page: request.page })}
            </span>
            {pageButton("first", tr("first"), tr("firstPage"), 1, page <= 1)}
            {pageButton("previous", tr("previous"), tr("previousPage"), page - 1, page <= 1)}
            <input
              aria-label={tr("pageNumber")}
              type="number"
              min={1}
              max={lastPage}
              value={jump}
              disabled={!canPaginate || !journey}
              required
              onChange={(event) => setJump(event.target.value)}
            />
            <button type="submit" className="btn-secondary" disabled={!canPaginate || !journey}>
              {tr("jump")}
            </button>
            {pageButton("next", tr("next"), tr("nextPage"), page + 1, page >= lastPage)}
            {pageButton("last", tr("last"), tr("lastPage"), lastPage, page >= lastPage)}
          </form>
        )}
        <button
          type="button"
          className="btn-secondary"
          onClick={() => navigate(1, undefined, true)}
        >
          {tr("refresh")}
        </button>
        <button type="button" className="btn-secondary" onClick={onClose}>
          {tr("close")}
        </button>
      </div>
    </DialogFrame>
  );
}
