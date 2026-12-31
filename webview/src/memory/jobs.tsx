import { useCallback, useState, useEffect, useRef, type ReactNode } from "react";
import type {
  MemoryJobSummary,
  MemoryChannelBSettings,
  MemorySleepSettings,
  MemoryTarget,
} from "../../../shared/memory";
import { useServerClient } from "../state/serverContext";
import { Icon } from "../ui/Icon";
import { cancelMemoryJob } from "./api";
import { ErrorBanner, PanelButton, humanCategoryLabel } from "./primitives";

export function isJobActive(job: MemoryJobSummary) {
  return job.status === "running" || job.status === "pending" || job.status === "paused";
}

export function EmbeddingProgress({
  job,
  onEmbeddingJob,
}: {
  job: MemoryJobSummary;
  onEmbeddingJob: (job: MemoryJobSummary) => void;
}) {
  const [error, setError] = useState("");
  const [cancelling, setCancelling] = useState(false);
  const rebuild = job.kind === "embed_rebuild";
  if (!isJobActive(job))
    return (
      <div className="mem-job-banner" role="status">
        <span>
          {rebuild ? "Rebuild" : "Backfill"} {job.status} · {job.processed} / {job.total} processed
          · {job.failed} failed
        </span>
        {job.error && <ErrorBanner message={job.error} />}
      </div>
    );
  async function cancel() {
    setCancelling(true);
    setError("");
    try {
      onEmbeddingJob((await cancelMemoryJob(job.id)).job);
    } catch (err) {
      setError(String(err));
    } finally {
      setCancelling(false);
    }
  }
  return (
    <div className="mem-job-banner" role="status">
      <div className="mem-job-head tnum">
        <span>
          {rebuild ? "Rebuilding" : "Backfilling"} {job.processed.toLocaleString()} /{" "}
          {job.total.toLocaleString()}
        </span>
        <PanelButton icon="close" disabled={cancelling} onClick={() => void cancel()}>
          Cancel
        </PanelButton>
      </div>
      <div className="mem-progress-track">
        <span
          className="mem-progress-fill"
          style={{ width: `${job.total > 0 ? Math.round((job.processed / job.total) * 100) : 0}%` }}
        />
      </div>
      {error && <ErrorBanner message={error} />}
    </div>
  );
}

export function savedTarget({ mode, baseUrl, model }: MemoryTarget): MemoryTarget {
  return { mode, baseUrl, model };
}
export function targetLabel(target: MemoryTarget) {
  return target.mode === "offline"
    ? "Offline"
    : `${target.model || "No model"} · ${target.baseUrl || "No URL"}`;
}
export function sameTarget(a: MemoryTarget, b: MemoryTarget) {
  return a.mode === b.mode && a.model === b.model && a.baseUrl === b.baseUrl;
}

// Sleep and Channel B have independent jobs even when the panel is tracking an embedding job.
export function useMemoryJob<
  T extends { activeJob: MemoryJobSummary | null; recentJobs?: MemoryJobSummary[] },
>(
  kind: "sleep" | "channel_b",
  fetchStatus: (signal: AbortSignal) => Promise<T>,
  ready: boolean,
  settings: MemorySleepSettings | MemoryChannelBSettings | undefined,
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
          ? prev.updatedAt > next.updatedAt || !isJobActive(prev)
          : prev.startedAt > next.startedAt)
      )
        return;
      latest.current = next;
      setJob(next);
      if (
        next.status === "completed" ||
        (!isJobActive(next) && Number(next.detail.cardsCreated ?? 0) > 0)
      )
        onCompleted?.();
      if (kind === "sleep" && !isJobActive(next)) refresh();
    },
    [kind, onCompleted],
  );
  useEffect(() => {
    if (!ready) return;
    const controller = new AbortController();
    const before = latest.current;
    fetchStatus(controller.signal)
      .then((snapshot) => {
        if (controller.signal.aborted) return;
        setStatus(snapshot);
        setStatusError("");
        // Never replace progress received while the status request was in flight.
        const latestJob = snapshot.activeJob ?? snapshot.recentJobs?.[0] ?? null;
        if (
          latest.current === before &&
          (!before ||
            !latestJob ||
            (before.id === latestJob.id
              ? latestJob.updatedAt >= before.updatedAt &&
                (isJobActive(before) || !isJobActive(latestJob))
              : latestJob.startedAt >= before.startedAt))
        ) {
          latest.current = latestJob;
          setJob(latestJob);
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) setStatusError("Status unavailable.");
      });
    return () => controller.abort();
  }, [fetchStatus, revision, ready, settings]);
  useEffect(
    () =>
      client.subscribeMemoryEvents((event) => {
        if (event.kind === "job_progress" && event.job.kind === kind) receive(event.job);
        if (kind === "sleep" && event.kind === "cards_changed" && event.reason.startsWith("sleep"))
          refresh();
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
  const preview = useRef<AbortController | null>(null);
  useEffect(() => () => preview.current?.abort(), []);
  function previewLocally<Result>(
    request: (signal: AbortSignal) => Promise<Result>,
    display: (result: Result) => void,
  ) {
    const controller = new AbortController();
    preview.current = controller;
    void perform(async () => {
      try {
        const result = await request(controller.signal);
        if (!controller.signal.aborted) display(result);
      } catch (err) {
        if (!controller.signal.aborted) throw err;
      } finally {
        preview.current = null;
      }
    });
  }
  const active = job && isJobActive(job) ? job : null;
  return {
    status,
    active,
    job,
    previewLocally,
    cancelPreview: preview.current ? () => preview.current?.abort() : null,
    busy,
    perform,
    command,
    refresh,
    error: error || statusError,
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
      {open && <div className="mem-reveal">{children}</div>}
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
        <strong className="mem-model-label" role="status">
          <Icon name={job.status === "paused" ? "pause" : "clock"} />
          {stage}
          {job.detail.stage === "synthesizing" && " clusters"}
        </strong>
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
