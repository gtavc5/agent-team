import { useRef, useState } from "react";
import type {
  ChannelBDryRunResponse,
  MemoryChannelBSettings,
  MemoryJobSummary,
  MemoryStats,
  MemoryTarget,
  ChannelBSourceType,
  ChannelBScanRequest,
} from "../../../shared/memory";
import { Icon } from "../ui/Icon";
import {
  cancelMemoryJob,
  dryRunChannelB,
  fetchChannelBStatus,
  pauseChannelBJob,
  resumeChannelBJob,
  startChannelBRun,
} from "./api";
import {
  ErrorBanner,
  Metric,
  PanelButton,
  PanelIconButton,
  humanCategoryLabel,
} from "./primitives";
import { ConfirmDialog } from "../workspace/ConfirmDialog";
import {
  isJobActive,
  JobProgress,
  savedTarget,
  targetLabel,
  sameTarget,
  useMemoryJob,
} from "./jobs";
import "./ChannelBSection.css";

const sources: Record<ChannelBSourceType, string> = {
  yaat: "YAAT",
  pi_jsonl: "Pi JSONL",
  codex_rollout: "Codex",
  claude_code: "Claude Code",
  alma: "Alma",
  markdown: "Markdown",
};
function ScanSummary({ scan }: { scan: ChannelBDryRunResponse }) {
  return (
    <article className="mem-job-banner">
      <strong>Scan summary</strong>
      <div className="mem-chb-counts">
        <Metric label="Files scanned" value={scan.filesScanned} />
        <Metric label="Sessions found" value={scan.sessionsFound} />
        <Metric label="Noise filtered" value={scan.filteredNoiseCount} />
        <Metric label="Duplicate chunks" value={scan.duplicateChunks} />
        <Metric label="Eligible chunks" value={scan.eligibleChunks} />
        <Metric label="New chunks" value={scan.newChunks} />
        <Metric label="Offline card estimate" value={scan.estimatedCards} />
      </div>
      <div className="mem-detail-badges">
        {Object.entries(scan.filteredReasons).map(([reason, count]) => (
          <span key={reason} className="mem-pill">
            {humanCategoryLabel(reason)}: {count}
          </span>
        ))}
      </div>
      {scan.warnings.map((warning) => (
        <p className="mem-warnings" key={warning}>
          {warning}
        </p>
      ))}
      {scan.sample.map((item) => (
        <div
          className="mem-sample-row"
          key={`${item.sessionId}:${item.sourceRef}:${item.contentHash}`}
        >
          <div className="mem-detail-badges">
            <span className="mem-pill">
              <Icon name={item.duplicate ? "copy" : "plus"} />
              {item.duplicate ? "Duplicate" : "New"}
            </span>
            <span className="mem-muted">{item.sourceRef}</span>
          </div>
          <p className="mem-card-snippet">{item.previewText}</p>
        </div>
      ))}
    </article>
  );
}
export function ChannelBSection({
  onCompleted,
  ready = true,
  settings,
  embeddingJob = null,
  activeModelId = null,
  stats = null,
}: {
  onCompleted?: () => void;
  ready?: boolean;
  settings?: MemoryChannelBSettings;
  embeddingJob?: MemoryJobSummary | null;
  activeModelId?: string | null;
  stats?: MemoryStats | null;
}) {
  const { active, status, busy, command, error, previewLocally, cancelPreview, job, refresh } =
    useMemoryJob("channel_b", fetchChannelBStatus, ready, settings, onCompleted);
  const [sourceType, setSource] = useState<ChannelBSourceType>("yaat");
  const [path, setPath] = useState("");
  const [upload, setUpload] = useState<File>();
  const input = useRef<HTMLInputElement>(null);
  const [preview, setScan] = useState<{ result: ChannelBDryRunResponse; target: MemoryTarget }>();
  const [cap, setCap] = useState("");
  const [confirm, setConfirm] = useState<{
    target: MemoryTarget;
    count: number;
    resumeId?: string;
  }>();
  const target = status && savedTarget(status.settings.distiller);
  const remote = target?.mode === "openai-compatible";
  const scan = target && preview && sameTarget(preview.target, target) ? preview.result : undefined;
  const disabled = busy || !!active || !ready;
  const limit = cap ? Number(cap) : undefined;
  const invalid =
    disabled ||
    !target ||
    !(upload || path.trim()) ||
    (limit !== undefined && (!Number.isInteger(limit) || limit < 1));
  async function request(
    expectedTarget: MemoryTarget,
    count = limit,
  ): Promise<ChannelBScanRequest> {
    const source = upload
      ? { fileName: upload.name, content: await upload.text() }
      : { sourcePath: path.trim() };
    return { ...source, sourceType, expectedTarget, limit: count };
  }
  const paused = active?.status === "paused";
  const jobTarget = job?.detail.target as MemoryTarget | undefined;
  const warnings = job?.detail.warnings;
  const rawFailureCounts = job?.detail.failureCounts;
  const failureEntries =
    rawFailureCounts && typeof rawFailureCounts === "object" && !Array.isArray(rawFailureCounts)
      ? Object.entries(rawFailureCounts as Record<string, unknown>).filter(
          (entry): entry is [string, number] =>
            typeof entry[1] === "number" && Number.isFinite(entry[1]) && entry[1] > 0,
        )
      : [];
  const countedReasons = new Set(failureEntries.map(([reason]) => reason));
  const extraWarnings = Array.isArray(warnings)
    ? warnings.filter((w): w is string => typeof w === "string" && !countedReasons.has(w))
    : [];
  const legacyPartial = Boolean(
    job &&
    job.status === "failed" &&
    job.total > 0 &&
    job.processed === job.total &&
    job.failed > 0 &&
    job.failed < job.total &&
    job.error?.includes("successful chunks committed"),
  );
  const partial = Boolean(job && ((job.status === "completed" && job.failed > 0) || legacyPartial));
  const succeeded = job ? Math.max(0, job.processed - job.failed) : 0;
  const cardsCreated = Number(job?.detail.cardsCreated ?? 0);
  const showingIndex = !!activeModelId && cardsCreated > 0;
  const indexingJob =
    activeModelId && embeddingJob?.detail.modelId === activeModelId && isJobActive(embeddingJob)
      ? embeddingJob
      : null;
  const coverage = stats?.activeModelId === activeModelId ? stats : null;
  const indexingState =
    coverage?.pendingEmbeddings === 0
      ? "indexed"
      : indexingJob
        ? `indexing…${indexingJob.total > 0 ? ` (${indexingJob.processed.toLocaleString()}/${indexingJob.total.toLocaleString()})` : ""}`
        : coverage
          ? "index pending"
          : "checking index…";
  function distill(expectedTarget: MemoryTarget, count?: number) {
    setScan(undefined);
    command(async () => startChannelBRun(await request(expectedTarget, count)));
  }
  return (
    <section className="mem-surface mem-chb-root" aria-label="Transcript Distillation (Channel B)">
      <div className="mem-detail-actions">
        <Icon name="branch" />
        <span className="mem-sec-title">Transcript Distillation (Channel B)</span>
        <span className="mem-pill">
          <Icon name="lock" />
          Read-only source
        </span>
      </div>
      <p className="mem-footnote">
        Scan is local. Distill writes to your library as it goes. Stopping keeps completed chunks.
        For a YAAT database, use its server path, not a text upload.
      </p>
      {target && (
        <p className="mem-footnote">
          Saved distiller: {targetLabel(target)}. Change it in Settings.
        </p>
      )}
      <div className="mem-filter-strip">
        {(Object.keys(sources) as ChannelBSourceType[]).map((type) => (
          <button
            key={type}
            type="button"
            className="mem-chip"
            disabled={disabled}
            aria-pressed={sourceType === type}
            onClick={() => {
              setSource(type);
              setScan(undefined);
            }}
          >
            {sources[type]}
          </button>
        ))}
      </div>
      <div className="mem-file-row">
        <input
          className="mem-input"
          aria-label="Transcript folder or file path"
          disabled={disabled || !!upload}
          placeholder="Local folder or file path"
          value={upload?.name ?? path}
          onChange={(e) => {
            setPath(e.target.value);
            setScan(undefined);
          }}
        />
        <input
          hidden
          ref={input}
          type="file"
          aria-label="Transcript file"
          onChange={(e) => {
            const file = e.target.files?.[0];
            if (file) {
              setUpload(file);
              setPath("");
              setScan(undefined);
            }
            e.target.value = "";
          }}
        />
        <PanelButton disabled={disabled} onClick={() => input.current?.click()}>
          <Icon name="folder" />
          <span>Choose file…</span>
        </PanelButton>
        <PanelIconButton
          icon="close"
          label="Clear source"
          disabled={disabled || (!upload && !path)}
          onClick={() => {
            setUpload(undefined);
            setPath("");
            setScan(undefined);
          }}
        />
      </div>
      <label className="mem-field">
        Chunk limit (optional)
        <input
          className="mem-input"
          disabled={disabled}
          type="number"
          min={1}
          placeholder="All new chunks"
          value={cap}
          onChange={(e) => {
            setCap(e.target.value);
            setScan(undefined);
          }}
        />
      </label>
      {error && <ErrorBanner message={error} actionLabel="Refresh" onAction={refresh} />}
      {active ? (
        <JobProgress job={active}>
          {jobTarget && <span>{targetLabel(jobTarget)}</span>}
          <div className="mem-detail-badges">
            <span>Duplicates: {Number(active.detail.duplicateChunks ?? 0)}</span>
            <span>Noise filtered: {Number(active.detail.filteredNoiseCount ?? 0)}</span>
            <span>Cards created: {Number(active.detail.cardsCreated ?? 0)}</span>
          </div>
          <div className="mem-detail-actions">
            <PanelButton
              icon={paused ? "play" : "pause"}
              disabled={
                busy || (paused && (!target || (!!jobTarget && !sameTarget(jobTarget, target))))
              }
              onClick={() => {
                if (!paused) command(() => pauseChannelBJob(active.id));
                else if (remote && target)
                  setConfirm({
                    target,
                    count: active.total - active.processed,
                    resumeId: active.id,
                  });
                else command(() => resumeChannelBJob(active.id));
              }}
            >
              {paused ? "Resume" : "Pause"}
            </PanelButton>
            <PanelButton
              disabled={busy}
              icon="stop"
              onClick={() => command(() => cancelMemoryJob(active.id))}
            >
              Cancel
            </PanelButton>
          </div>
          {paused && target && jobTarget && !sameTarget(jobTarget, target) && (
            <p className="mem-warnings">
              Restore the original distiller in Settings before resuming.
            </p>
          )}
        </JobProgress>
      ) : (
        <div className="mem-detail-actions">
          {cancelPreview ? (
            <PanelButton icon="stop" onClick={cancelPreview}>
              Cancel scan
            </PanelButton>
          ) : (
            <PanelButton
              disabled={invalid}
              icon="eye"
              onClick={() => {
                if (!target) return;
                setScan(undefined);
                previewLocally(
                  async (signal) => dryRunChannelB(await request(target), signal),
                  (result) => setScan({ target, result }),
                );
              }}
            >
              Scan (Dry-run)
            </PanelButton>
          )}
          <PanelButton
            disabled={invalid || (remote && !scan?.newChunks)}
            icon="sparkles"
            onClick={() => {
              if (!target) return;
              if (remote && scan?.newChunks)
                setConfirm({ target, count: Math.min(limit ?? scan.newChunks, scan.newChunks) });
              else if (!remote) distill(target);
            }}
          >
            Distill
          </PanelButton>
        </div>
      )}
      {remote && !active && !scan && (
        <p className="mem-footnote">
          Scan first. Each new chunk can incur a paid request, even when no card is created.
        </p>
      )}
      {confirm && (
        <ConfirmDialog
          title="Send transcript chunks?"
          danger
          disabledReason={
            !ready ||
            !target ||
            !sameTarget(confirm.target, target) ||
            (confirm.resumeId ? active?.id !== confirm.resumeId || !paused : disabled || !scan)
              ? "Status changed. Cancel and check the saved distiller again."
              : undefined
          }
          body={`${confirm.resumeId && !confirm.count ? "Resume within the original chunk limit" : `Send up to ${confirm.count} chunks`} to ${targetLabel(confirm.target)}. Each chunk includes recent context. Comparing related cards and retrying can add paid requests. Cards are saved incrementally; cancellation or failure keeps partial results.`}
          confirmLabel={confirm.resumeId ? "Resume distillation" : "Send and distill"}
          onClose={() => setConfirm(undefined)}
          onConfirm={() => {
            const id = confirm.resumeId;
            if (id) command(() => resumeChannelBJob(id));
            else distill(confirm.target, confirm.count);
          }}
        />
      )}
      {job && !active && (
        <article className="mem-job-banner" role="status">
          <div className="mem-job-head">
            <strong className="mem-model-label">
              <Icon
                name={
                  partial
                    ? "alert"
                    : job.status === "completed"
                      ? "check"
                      : job.status === "failed"
                        ? "rejected"
                        : "stop"
                }
              />
              {partial ? "Completed with warnings" : humanCategoryLabel(job.status)}
            </strong>
            {partial ? (
              <span className="mem-pill mem-pill-warn tnum">
                {job.failed.toLocaleString()} failed
              </span>
            ) : (
              <span className="tnum mem-muted">
                {job.processed.toLocaleString()} / {job.total.toLocaleString()} processed
                {job.failed > 0 ? ` · ${job.failed.toLocaleString()} failed` : ""}
              </span>
            )}
          </div>
          {partial && (
            <span className="tnum">
              {succeeded.toLocaleString()} / {job.total.toLocaleString()} chunks committed
            </span>
          )}
          {jobTarget && <span className="mem-muted">{targetLabel(jobTarget)}</span>}
          {showingIndex && (
            <span className="mem-muted tnum">
              {cardsCreated.toLocaleString()} {cardsCreated === 1 ? "card" : "cards"} ·{" "}
              {indexingState}
            </span>
          )}
          <span className="tnum">
            {!showingIndex && `Cards created: ${cardsCreated.toLocaleString()} · `}
            Duplicates: {Number(job.detail.duplicateChunks ?? 0).toLocaleString()} · Noise filtered:{" "}
            {Number(job.detail.filteredNoiseCount ?? 0).toLocaleString()}
          </span>
          {job.error && !legacyPartial && <ErrorBanner message={job.error} />}
          {failureEntries.length > 0 && (
            <ul className="mem-warnings">
              {failureEntries.map(([reason, count]) => (
                <li key={reason} className="tnum">
                  {reason} ({count.toLocaleString()})
                </li>
              ))}
            </ul>
          )}
          {extraWarnings.map((w) => (
            <p key={w} className="mem-warnings">
              {w}
            </p>
          ))}
          {(partial || (job.status === "failed" && job.failed > 0 && job.processed > 0)) && (
            <p className="mem-footnote">
              Failed chunks were not watermarked. Run Scan (Dry-run), then Distill to skip
              already-handled chunks for this target and retry failed chunks (along with any new
              chunks).
            </p>
          )}
        </article>
      )}
      {scan && <ScanSummary scan={scan} />}
    </section>
  );
}
