import { useRef, useState } from "react";
import type {
  ChannelBDryRunResponse,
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
  updateMemorySettings,
} from "./api";
import { ErrorBanner, Metric, PanelButton, humanCategoryLabel } from "./primitives";
import { EndpointForm, JobProgress, MemoryFold, useMemoryJob } from "./SleepSection";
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
        <Metric label="New chunks" value={scan.newChunks} />
        <Metric label="Estimated cards" value={scan.estimatedCards} />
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
            <span className="mem-pill">{item.duplicate ? "Duplicate" : "New"}</span>
            <span className="mem-muted">{item.sourceRef}</span>
          </div>
          <p className="mem-card-snippet">{item.previewText}</p>
        </div>
      ))}
    </article>
  );
}
export function ChannelBSection({ onCompleted }: { onCompleted?: () => void }) {
  const { active, status, busy, command, error, perform, refresh } = useMemoryJob(
    "channel_b",
    fetchChannelBStatus,
    onCompleted,
  );
  const [sourceType, setSource] = useState<ChannelBSourceType>("yaat");
  const [path, setPath] = useState("");
  const [upload, setUpload] = useState<File>();
  const input = useRef<HTMLInputElement>(null);
  const [scan, setScan] = useState<ChannelBDryRunResponse>();
  const [saved, setSaved] = useState(0);
  const disabled = busy || !!active;
  const invalid = disabled || !(upload || path.trim());
  async function request(): Promise<ChannelBScanRequest> {
    return upload
      ? { sourceType, fileName: upload.name, content: await upload.text() }
      : { sourceType, sourcePath: path.trim() };
  }
  const paused = active?.status === "paused";
  return (
    <section className="mem-surface mem-chb-root" aria-label="Transcript Distillation (Channel B)">
      <div className="mem-detail-actions">
        <Icon name="branch" />
        <span className="mem-sec-title">Transcript Distillation (Channel B)</span>
        <span className="mem-pill">Read-only</span>
      </div>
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
        <PanelButton
          disabled={disabled || (!upload && !path)}
          onClick={() => {
            setUpload(undefined);
            setPath("");
            setScan(undefined);
          }}
        >
          Clear
        </PanelButton>
      </div>
      {error && (
        <ErrorBanner
          message={error}
          actionLabel={!status ? "Retry" : undefined}
          onAction={refresh}
        />
      )}
      {active ? (
        <JobProgress job={active}>
          <div className="mem-detail-badges">
            <span>Duplicates: {Number(active.detail.duplicateChunks ?? 0)}</span>
            <span>Noise filtered: {Number(active.detail.filteredNoiseCount ?? 0)}</span>
          </div>
          <div className="mem-detail-actions">
            <PanelButton
              disabled={busy}
              onClick={() =>
                command(() => (paused ? resumeChannelBJob(active.id) : pauseChannelBJob(active.id)))
              }
            >
              <Icon name={paused ? "play" : "pause"} />
              <span>{paused ? "Resume" : "Pause"}</span>
            </PanelButton>
            <PanelButton disabled={busy} onClick={() => command(() => cancelMemoryJob(active.id))}>
              <Icon name="stop" />
              <span>Cancel</span>
            </PanelButton>
          </div>
        </JobProgress>
      ) : (
        <div className="mem-detail-actions">
          <PanelButton
            disabled={invalid}
            onClick={() => void perform(async () => setScan(await dryRunChannelB(await request())))}
          >
            <Icon name="eye" />
            <span>Scan (Dry-run)</span>
          </PanelButton>
          <PanelButton
            disabled={invalid}
            onClick={() => {
              setScan(undefined);
              command(async () => startChannelBRun(await request()));
            }}
          >
            <Icon name="sparkles" />
            <span>Distill</span>
          </PanelButton>
        </div>
      )}
      {scan && <ScanSummary scan={scan} />}
      {status && (
        <MemoryFold label="Distiller endpoint">
          <EndpointForm
            key={`${saved}:${JSON.stringify(status.settings.distiller)}`}
            endpoint={status.settings.distiller}
            busy={disabled}
            onSave={(distiller) =>
              void perform(async () => {
                await updateMemorySettings({ channelB: { distiller } });
                setSaved((n) => n + 1);
                refresh();
              })
            }
          />
          {saved > 0 && (
            <span className="mem-muted" role="status">
              Settings saved
            </span>
          )}
        </MemoryFold>
      )}
    </section>
  );
}
