import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import type {
  MemoryJobSummary,
  MemorySettingsPatch,
  MemorySleepSettings,
  SleepRunSummary,
  SleepConflictProposal,
} from "../../../shared/memory";
import { useServerClient } from "../state/serverContext";
import { Icon } from "../ui/Icon";
import {
  cancelMemoryJob,
  dryRunSleep,
  fetchSleepStatus,
  startSleepRun,
  resolveSleepConflict,
  undoSleepConflictResolution,
  undoSleepRun,
  updateMemorySettings,
} from "./api";
import { ErrorBanner, PanelButton, Metric, humanCategoryLabel } from "./primitives";
import "./SleepSection.css";

// Sleep and Channel B have independent jobs even when the panel is tracking an embedding job.
export function useMemoryJob<T extends { activeJob: MemoryJobSummary | null }>(
  kind: "sleep" | "channel_b",
  fetchStatus: (signal: AbortSignal) => Promise<T>,
  onCompleted?: () => void,
) {
  const client = useServerClient();
  const [status, setStatus] = useState<T>();
  const [job, setJob] = useState<MemoryJobSummary | null>(null);
  const [revision, setRevision] = useState(0);
  const [busy, setBusy] = useState(false);
  const [statusError, setStatusError] = useState("");
  const [error, setError] = useState("");
  const latest = useRef<MemoryJobSummary | null>(null);
  function refresh() {
    setRevision((v) => v + 1);
  }
  const receive = useCallback(
    (next: MemoryJobSummary) => {
      const prev = latest.current;
      if (
        prev &&
        (prev.id === next.id
          ? prev.updatedAt > next.updatedAt || prev.finishedAt != null
          : prev.startedAt > next.startedAt)
      )
        return;
      latest.current = next;
      setJob(next);
      if (next.status === "completed") onCompleted?.();
      if (kind === "sleep" && ["failed", "completed", "cancelled"].includes(next.status)) refresh();
    },
    [kind, onCompleted],
  );
  useEffect(() => {
    const controller = new AbortController();
    const before = latest.current;
    fetchStatus(controller.signal)
      .then((snapshot) => {
        if (controller.signal.aborted) return;
        setStatus(snapshot);
        setStatusError("");
        // Never replace progress received while the status request was in flight.
        if (
          latest.current === before &&
          (!before ||
            !snapshot.activeJob ||
            (before.id === snapshot.activeJob.id
              ? snapshot.activeJob.updatedAt >= before.updatedAt && before.finishedAt == null
              : snapshot.activeJob.startedAt >= before.startedAt))
        ) {
          if (snapshot.activeJob) latest.current = snapshot.activeJob;
          setJob(snapshot.activeJob);
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) setStatusError("Status unavailable.");
      });
    return () => controller.abort();
  }, [fetchStatus, revision]);
  useEffect(
    () =>
      client.subscribeMemoryEvents((event) => {
        if (event.kind === "job_progress" && event.job.kind === kind) receive(event.job);
        if (kind === "sleep" && event.kind === "cards_changed") refresh();
      }),
    [client, kind, receive],
  );
  async function perform(action: () => Promise<unknown>) {
    setBusy(true);
    setError("");
    try {
      await action();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Action failed.");
    } finally {
      setBusy(false);
    }
  }
  function command(action: () => Promise<{ job: MemoryJobSummary }>) {
    const before = latest.current;
    void perform(async () => {
      const result = await action();
      if (before === latest.current || result.job.updatedAt > (latest.current?.updatedAt ?? 0))
        receive(result.job);
    });
  }
  const active = job && ["pending", "running", "paused"].includes(job.status) ? job : null;
  return {
    status,
    active,
    busy,
    perform,
    command,
    refresh,
    error: error || statusError || job?.error,
  };
}

export function MemoryFold({ label, children }: { label: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        type="button"
        className="btn-quiet mem-disclosure mem-job-fold"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <Icon name="chevron" />
        <span>{label}</span>
      </button>
      {open && children}
    </>
  );
}

export function JobProgress({ job, children }: { job: MemoryJobSummary; children?: ReactNode }) {
  const stage =
    job.status === "paused"
      ? "Paused"
      : humanCategoryLabel(typeof job.detail.stage === "string" ? job.detail.stage : job.status);
  return (
    <div className="mem-job-banner">
      <div className="mem-job-head">
        <strong>{stage}</strong>
        <span className="tnum">
          {job.processed} / {job.total}
        </span>
      </div>
      <progress
        aria-label={stage}
        value={job.total ? job.processed : undefined}
        max={job.total || 1}
      />
      {children}
    </div>
  );
}

type EndpointPatch = NonNullable<NonNullable<MemorySettingsPatch["sleep"]>["synthesizer"]>;
export function EndpointForm({
  endpoint,
  sleep,
  busy,
  onSave,
}: {
  endpoint: MemorySleepSettings["synthesizer"];
  sleep?: MemorySleepSettings;
  busy: boolean;
  onSave: (endpoint: EndpointPatch, limits: MemorySettingsPatch["sleep"]) => void;
}) {
  const keyInput = useRef<HTMLInputElement>(null);
  const [online, setOnline] = useState(endpoint.mode === "openai-compatible");
  return (
    <form
      className="mem-form"
      onSubmit={(e) => {
        e.preventDefault();
        const data = new FormData(e.currentTarget);
        function text(name: string) {
          const value = data.get(name);
          return typeof value === "string" ? value.trim() : "";
        }
        const apiKey = text("apiKey");
        onSave(
          online
            ? {
                mode: "openai-compatible",
                baseUrl: text("baseUrl"),
                model: text("model"),
                ...(apiKey ? { apiKey } : {}),
              }
            : { mode: "offline" },
          sleep
            ? {
                behaviorCosineThreshold: Number(data.get("threshold")),
                maxClusterSize: Number(data.get("size")),
              }
            : undefined,
        );
      }}
    >
      {sleep && (
        <div className="mem-form-row">
          <label className="mem-field">
            Cosine threshold
            <input
              className="mem-input"
              name="threshold"
              type="number"
              required
              min={0.5}
              max={0.99}
              step="any"
              defaultValue={sleep.behaviorCosineThreshold}
            />
          </label>
          <label className="mem-field">
            Max cluster size
            <input
              className="mem-input"
              name="size"
              type="number"
              required
              min={2}
              max={50}
              defaultValue={sleep.maxClusterSize}
            />
          </label>
        </div>
      )}
      <label className="mem-field">
        {sleep ? "Synthesizer" : "Distiller"}
        <select
          className="mem-select"
          value={online ? "openai-compatible" : "offline"}
          onChange={(e) => setOnline(e.target.value === "openai-compatible")}
        >
          <option value="offline">Offline</option>
          <option value="openai-compatible">
            {sleep ? "OpenAI-compatible" : "win4090 (OpenAI-compatible)"}
          </option>
        </select>
      </label>
      {online && (
        <>
          <label className="mem-field">
            Base URL
            <input
              className="mem-input"
              type="url"
              name="baseUrl"
              onChange={() => {
                if (keyInput.current) keyInput.current.value = "";
              }}
              required
              defaultValue={endpoint.baseUrl}
            />
          </label>
          <label className="mem-field">
            Model
            <input className="mem-input" name="model" required defaultValue={endpoint.model} />
          </label>
          <label className="mem-field">
            API key
            <input
              className="mem-input"
              type="password"
              ref={keyInput}
              autoComplete="new-password"
              name="apiKey"
              placeholder={endpoint.hasApiKey ? "Leave blank to keep configured key" : "Optional"}
            />
          </label>
        </>
      )}
      <button type="submit" className="panel-btn" disabled={busy}>
        Save settings
      </button>
    </form>
  );
}

function Version({ label, title, content }: { label: string; title: string; content: string }) {
  return (
    <div className="mem-detail-block">
      <span className="mem-muted">{label}</span>
      <strong>{title}</strong>
      <p>{content}</p>
    </div>
  );
}
function Counts({ run }: { run: SleepRunSummary }) {
  return (
    <div className="mem-sleep-counts">
      <Metric label="Fact updates" value={run.factsSuperseded} />
      <Metric label="Behavior merges" value={run.behaviorCardsCreated} />
      <Metric label="Protected conflicts" value={run.conflictsQueued} />
    </div>
  );
}
function Diffs({ run }: { run: SleepRunSummary }) {
  return (
    <>
      {run.factDiffs.map((diff) => (
        <article className="mem-hit-card" key={diff.supersededId}>
          <div className="mem-sleep-pair">
            <Version
              label="Superseded"
              title={diff.supersededTitle}
              content={diff.supersededContent}
            />
            <Version label="Active winner" title={diff.winnerTitle} content={diff.winnerContent} />
          </div>
          <span className="mem-muted">{diff.reason}</span>
        </article>
      ))}
      {run.behaviorMerges.map((merge) => (
        <article
          className="mem-hit-card"
          key={merge.synthesizedId || merge.sourceCardIds.join(":")}
        >
          <Version
            label={`Behavior merge · ${merge.sourceCardIds.length} sources`}
            title={merge.title}
            content={merge.content}
          />
          {merge.scopeCondition && <span className="mem-muted">{merge.scopeCondition}</span>}
        </article>
      ))}
    </>
  );
}
function Conflict({ proposal }: { proposal: SleepConflictProposal }) {
  const protectedCards =
    proposal.protectedCards && proposal.protectedCards.length > 0
      ? proposal.protectedCards
      : [
          {
            id: proposal.protectedCardId,
            title: proposal.protectedCardTitle,
            content: proposal.protectedCardContent,
            version: proposal.protectedCardVersion,
          },
        ];
  return (
    <>
      <div className="mem-sleep-pair">
        <div className="mem-detail-block">
          {protectedCards.map((card, idx) => (
            <Version
              key={card.id}
              label={
                protectedCards.length > 1
                  ? `Current (Protected ${idx + 1}/${protectedCards.length})`
                  : "Current (Protected)"
              }
              title={card.title}
              content={card.content}
            />
          ))}
        </div>
        <Version
          label="Proposed"
          title={proposal.proposedTitle}
          content={proposal.proposedContent}
        />
      </div>
      {proposal.proposedScopeCondition && <span>{proposal.proposedScopeCondition}</span>}
      <span className="mem-muted">{proposal.reason}</span>
    </>
  );
}

export function SleepSection() {
  const { status, active, busy, error, perform, command, refresh } = useMemoryJob(
    "sleep",
    fetchSleepStatus,
  );
  const [preview, setPreview] = useState<SleepRunSummary>();
  const [saved, setSaved] = useState(0);
  function change(action: () => Promise<unknown>) {
    void perform(async () => {
      await action();
      setPreview(undefined);
      refresh();
    });
  }
  if (!status)
    return (
      <section className="mem-surface mem-sleep-root">
        <span className="mem-sec-title">Background Consolidation (Sleep)</span>
        {error && <ErrorBanner message={error} actionLabel="Retry" onAction={refresh} />}
      </section>
    );
  const { settings, pendingConflicts, resolvedConflicts, history } = status;
  const cadences = [12, 24, 72, 168];
  return (
    <section className="mem-surface mem-sleep-root" aria-label="Sleep Consolidation">
      <div className="mem-sec-head">
        <div className="mem-detail-actions">
          <Icon name="moon" />
          <span className="mem-sec-title">Sleep Consolidation</span>
          <span className="mem-pill">
            {active ? "Running" : settings.enabled ? "Scheduled" : "Idle"}
          </span>
        </div>
        <div className="mem-detail-actions">
          <PanelButton
            disabled={busy || !!active}
            onClick={() => void perform(async () => setPreview(await dryRunSleep()))}
          >
            <Icon name="eye" />
            <span>Dry-run</span>
          </PanelButton>
          {active ? (
            <PanelButton disabled={busy} onClick={() => command(() => cancelMemoryJob(active.id))}>
              <Icon name="stop" />
              <span>Cancel</span>
            </PanelButton>
          ) : (
            <PanelButton
              disabled={busy}
              onClick={() => {
                setPreview(undefined);
                command(startSleepRun);
              }}
            >
              <Icon name="play" />
              <span>Run now</span>
            </PanelButton>
          )}
        </div>
      </div>
      {error && <ErrorBanner message={error} />}
      {active && <JobProgress job={active} />}
      <div className="mem-detail-actions">
        <label className="mem-check">
          <input
            type="checkbox"
            role="switch"
            checked={settings.enabled}
            disabled={busy}
            onChange={(e) =>
              change(() => updateMemorySettings({ sleep: { enabled: e.target.checked } }))
            }
          />
          Auto schedule
        </label>
        <select
          className="mem-select"
          aria-label="Schedule cadence"
          disabled={busy}
          value={settings.cadenceHours}
          onChange={(e) =>
            change(() => updateMemorySettings({ sleep: { cadenceHours: Number(e.target.value) } }))
          }
        >
          {[...new Set([...cadences, settings.cadenceHours])].map((h) => (
            <option key={h} value={h}>
              {h}h
            </option>
          ))}
        </select>
        {status.nextScheduledAt != null && (
          <span className="mem-muted">
            Next: {new Date(status.nextScheduledAt).toLocaleString()}
          </span>
        )}
      </div>
      {preview && (
        <article className="mem-job-banner">
          <div className="mem-job-head">
            <strong>Dry-run preview</strong>
            <span className="mem-pill">Zero writes</span>
          </div>
          <Counts run={preview} />
          <Diffs run={preview} />
        </article>
      )}
      {pendingConflicts.length > 0 && (
        <>
          <div className="mem-detail-actions">
            <Icon name="alert" />
            <strong>Protected-card conflicts</strong>
          </div>
          {pendingConflicts.map((p) => (
            <article key={p.id} className="mem-job-banner mem-sleep-conflict">
              <Conflict proposal={p} />
              <div className="mem-detail-actions">
                {(
                  [
                    ["accept", "Accept"],
                    ["keep_both", "Keep both"],
                    ["reject", "Reject"],
                  ] as const
                ).map(([action, label]) => (
                  <PanelButton
                    key={action}
                    disabled={busy}
                    onClick={() => change(() => resolveSleepConflict(p.id, action))}
                  >
                    {label}
                  </PanelButton>
                ))}
              </div>
            </article>
          ))}
        </>
      )}
      {resolvedConflicts.length > 0 && (
        <MemoryFold label="Recently resolved">
          {resolvedConflicts.map((p) => (
            <article key={p.id} className="mem-job-banner">
              <Conflict proposal={p} />
              <div className="mem-job-head">
                {humanCategoryLabel(p.status)}
                {p.canUndoResolution && (
                  <PanelButton
                    disabled={busy}
                    onClick={() => change(() => undoSleepConflictResolution(p.id))}
                  >
                    <Icon name="undo" />
                    <span>Undo</span>
                  </PanelButton>
                )}
              </div>
            </article>
          ))}
        </MemoryFold>
      )}
      {history.length > 0 && (
        <>
          <div className="mem-detail-actions">
            <Icon name="clock" />
            <strong>Run history</strong>
          </div>
          {history.map((run) => (
            <article key={run.jobId} className="mem-job-banner">
              <div className="mem-job-head">
                <strong>{run.undoneAt != null ? "Undone" : humanCategoryLabel(run.status)}</strong>
                <span className="mem-muted">{new Date(run.startedAt).toLocaleString()}</span>
                {run.canUndo && (
                  <PanelButton
                    disabled={busy}
                    onClick={() => change(() => undoSleepRun(run.jobId))}
                  >
                    <Icon name="undo" />
                    <span>Undo</span>
                  </PanelButton>
                )}
              </div>
              <Counts run={run} />
              {run.error && <ErrorBanner message={run.error} />}
              {(run.factDiffs.length > 0 || run.behaviorMerges.length > 0) && (
                <MemoryFold label="Fact diffs and behavior merges">
                  <Diffs run={run} />
                </MemoryFold>
              )}
            </article>
          ))}
        </>
      )}
      <MemoryFold label="Advanced">
        <EndpointForm
          key={`${saved}:${JSON.stringify(settings.synthesizer)}`}
          sleep={settings}
          endpoint={settings.synthesizer}
          busy={busy}
          onSave={(synthesizer, limits) =>
            change(async () => {
              await updateMemorySettings({ sleep: { ...limits, synthesizer } });
              setSaved((n) => n + 1);
            })
          }
        />
        {saved > 0 && (
          <span className="mem-muted" role="status">
            Settings saved
          </span>
        )}
      </MemoryFold>
    </section>
  );
}
