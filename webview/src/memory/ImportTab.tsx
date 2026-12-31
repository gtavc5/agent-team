import { useRef, useState } from "react";
import type {
  EmbedderRuntimeStatus,
  MemorySettings,
  ImportCommitResponse,
  ImportDryRunResponse,
  ImportFormat,
  MemoryJobSummary,
  MemoryTrack,
} from "../../../shared/memory";
import { cancelMemoryJob, commitMemoryImport, dryRunMemoryImport } from "./api";
import {
  ErrorBanner,
  Metric,
  PanelButton,
  SectionHeader,
  humanCategoryLabel,
  memoryCategories,
} from "./primitives";

const actionLabels = {
  create: "New",
  update: "Update",
  protected_skip: "Protected skip",
  unchanged: "Unchanged",
};

export interface ImportTabProps {
  settings: MemorySettings | null;
  embedder: EmbedderRuntimeStatus | null;
  activeJob: MemoryJobSummary | null;
  onCommitted: () => void;
}

export function ImportTab({ settings, embedder, activeJob, onCommitted }: ImportTabProps) {
  const fileRef = useRef<HTMLInputElement>(null);
  const [content, setContent] = useState("");
  const [fileName, setFileName] = useState<string | null>(null);
  const [format, setFormat] = useState<ImportFormat>("auto");
  const [defaultTrack, setDefaultTrack] = useState<MemoryTrack>("behavior");
  const [categories, setCategories] = useState<string[]>([]);
  const [alwaysOnCore, setAlwaysOnCore] = useState(false);

  const [busy, setBusy] = useState<"dry-run" | "commit" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<(ImportDryRunResponse & { reconcile: boolean }) | null>(
    null,
  );
  const [committed, setCommitted] = useState<ImportCommitResponse | null>(null);

  const previewSeqRef = useRef(0);
  function invalidatePreview() {
    previewSeqRef.current++;
    setPreview(null);
    setCommitted(null);
    setError(null);
  }

  const buildRequest = (reconcile = false) => {
    return {
      content,
      options: {
        format,
        defaultTrack,
        ...(categories.length ? { includeCategories: categories } : {}),
        ...(alwaysOnCore ? { alwaysOnCore: true } : {}),
        ...(reconcile ? { reconcileProjectGuesses: true } : {}),
      },
    };
  };

  const handleFilePick = async (file: File | undefined) => {
    if (!file) return;
    invalidatePreview();
    const seq = previewSeqRef.current;
    setContent("");
    setFileName(null);
    try {
      const text = await file.text();
      if (seq !== previewSeqRef.current) return;
      setContent(text);
      setFileName(file.name);
      if (file.name.endsWith(".jsonl")) setFormat("jsonl");
      else if (file.name.endsWith(".json")) setFormat("json");
      else if (file.name.endsWith(".md")) setFormat("markdown");
      else setFormat("auto");
    } catch {
      if (seq === previewSeqRef.current) setError("Could not read selected file.");
    }
  };

  const runDryRun = async (reconcile = false) => {
    if (!content.trim()) return;
    invalidatePreview();
    const seq = previewSeqRef.current;
    setBusy("dry-run");
    try {
      const res = await dryRunMemoryImport(buildRequest(reconcile));
      if (seq === previewSeqRef.current)
        setPreview({ ...res, reconcile: reconcile && !!res.projectGuessCount });
    } catch (err) {
      if (seq === previewSeqRef.current)
        setError(err instanceof Error ? err.message : "Preview failed.");
    } finally {
      setBusy(null);
    }
  };

  const runCommit = async () => {
    if (!content.trim()) return;
    const seq = previewSeqRef.current;
    setBusy("commit");
    setError(null);
    try {
      const res = await commitMemoryImport(buildRequest(preview?.reconcile));
      if (seq === previewSeqRef.current) {
        setPreview(null);
        setCommitted(res);
      }
      onCommitted();
    } catch (err) {
      if (seq === previewSeqRef.current)
        setError(err instanceof Error ? err.message : "Import failed.");
    } finally {
      setBusy(null);
    }
  };

  const report = committed ?? preview;
  const backfillActive =
    activeJob &&
    (activeJob.kind === "embed_backfill" || activeJob.kind === "embed_rebuild") &&
    activeJob.status === "running";

  return (
    <div className="mem-tab-stack">
      <section className="mem-surface">
        <SectionHeader title="Source" subtitle="JSONL, JSON or Markdown" />
        <div className="mem-file-row">
          <input
            ref={fileRef}
            type="file"
            accept=".jsonl,.json,.md,.txt"
            hidden
            onChange={(e) => void handleFilePick(e.target.files?.[0])}
          />
          <PanelButton onClick={() => fileRef.current?.click()}>Choose file…</PanelButton>
          {fileName && <span className="mem-muted">{fileName}</span>}
          {content && (
            <PanelButton
              className="btn-quiet"
              onClick={() => {
                setContent("");
                setFileName(null);
                invalidatePreview();
              }}
            >
              Clear
            </PanelButton>
          )}
        </div>

        <label className="mem-field">
          <span className="mem-field-label">Paste payload</span>
          <textarea
            className="mem-textarea mem-code-input"
            rows={6}
            value={content}
            onChange={(e) => {
              setContent(e.target.value);
              invalidatePreview();
              setFileName(null);
            }}
            placeholder="Paste your memories here…"
          />
        </label>
      </section>

      <section className="mem-surface">
        <SectionHeader title="Import options" />
        <div className="mem-form-row">
          <label className="mem-field">
            <span className="mem-field-label">Format</span>
            <select
              className="mem-select"
              value={format}
              onChange={(e) => {
                invalidatePreview();
                setFormat(e.target.value as ImportFormat);
              }}
            >
              <option value="auto">Auto-detect</option>
              <option value="jsonl">JSONL (one record per line)</option>
              <option value="json">JSON (array or export bundle)</option>
              <option value="markdown">Markdown sections</option>
            </select>
          </label>
          <label className="mem-field">
            <span className="mem-field-label">Default track</span>
            <select
              className="mem-select"
              value={defaultTrack}
              onChange={(e) => {
                invalidatePreview();
                setDefaultTrack(e.target.value as MemoryTrack);
              }}
            >
              <option value="behavior">Behavior</option>
              <option value="fact">Fact</option>
            </select>
          </label>
        </div>

        <div className="mem-field">
          <span className="mem-field-label">Categories (leave empty to include all)</span>
          <div className="mem-filter-strip" role="group" aria-label="Import categories">
            {memoryCategories.map((category) => {
              const selected = categories.includes(category);
              return (
                <button
                  key={category}
                  type="button"
                  className="mem-chip"
                  aria-pressed={selected}
                  onClick={() => {
                    invalidatePreview();
                    setCategories(
                      selected
                        ? categories.filter((item) => item !== category)
                        : [...categories, category],
                    );
                  }}
                >
                  {humanCategoryLabel(category)}
                </button>
              );
            })}
          </div>
        </div>

        {(settings?.embedderMode ?? embedder?.mode) === "openai-compatible" && (
          <p className="mem-footnote">
            Imports stay local. Start remote indexing in Settings → Vector Index.
          </p>
        )}
        <div className="mem-import-actions">
          <label className="mem-check">
            <input
              type="checkbox"
              checked={alwaysOnCore}
              onChange={(e) => {
                invalidatePreview();
                setAlwaysOnCore(e.target.checked);
              }}
            />
            <span>Mark imported cards as Always-on Core</span>
          </label>
          <div className="mem-detail-actions">
            <PanelButton
              disabled={!content.trim() || busy !== null}
              onClick={() => void runDryRun()}
            >
              {busy === "dry-run" ? "Previewing…" : "Dry-run preview"}
            </PanelButton>
            <button
              type="button"
              className="btn-primary mem-btn-sm"
              disabled={!content.trim() || busy !== null}
              onClick={() => void runCommit()}
            >
              {busy === "commit" ? "Importing…" : "Import cards"}
            </button>
          </div>
        </div>
      </section>

      {error && <ErrorBanner message={error} />}

      {backfillActive && activeJob && (
        <div className="mem-job-banner" role="status">
          <div className="mem-job-head">
            <span>
              Indexing embeddings ({activeJob.processed.toLocaleString()} /{" "}
              {activeJob.total.toLocaleString()})
            </span>
            <PanelButton onClick={() => void cancelMemoryJob(activeJob.id)}>Cancel</PanelButton>
          </div>
          <div className="mem-progress-track">
            <span
              className="mem-progress-fill"
              style={{
                width: `${activeJob.total > 0 ? Math.round((activeJob.processed / activeJob.total) * 100) : 0}%`,
              }}
            />
          </div>
        </div>
      )}

      {report && (
        <section className="mem-surface">
          <SectionHeader
            title={committed ? "Import Complete" : "Dry-Run Preview (no changes written)"}
            trailing={<span className="mem-pill">{report.detectedFormat.toUpperCase()}</span>}
          />

          <div className="mem-metrics">
            <Metric
              label={committed ? "Created" : "New cards"}
              value={(committed ? committed.created : report.newCount).toLocaleString()}
              sub={`${report.validRows.toLocaleString()} valid ${report.validRows === 1 ? "row" : "rows"}`}
            />
            <Metric
              label={committed ? "Updated" : "Will update"}
              value={(committed ? committed.updated : report.updateCount).toLocaleString()}
              sub={`${(committed ? committed.protectedSkipped : report.protectedSkipCount).toLocaleString()} protected skipped · ${(committed ? committed.unchanged : report.unchangedCount).toLocaleString()} unchanged`}
            />
            <Metric
              label="Tracks"
              value={`${report.countsByTrack.behavior.toLocaleString()} B / ${report.countsByTrack.fact.toLocaleString()} F`}
              sub="Behavior / Fact"
            />
            <Metric
              label="Lineage edges"
              value={report.lineageEdgeCount.toLocaleString()}
              sub={`${report.distinctSourceCount.toLocaleString()} distinct ${report.distinctSourceCount === 1 ? "source" : "sources"}`}
            />
          </div>

          {report.warnings.length > 0 && (
            <ul className="mem-warnings">
              {report.warnings.map((w) => (
                <li key={w}>{w}</li>
              ))}
            </ul>
          )}

          {preview?.projectGuessCount ? (
            <label className="mem-check">
              <input
                type="checkbox"
                checked={preview.reconcile}
                disabled={busy !== null}
                onChange={(event) => void runDryRun(event.target.checked)}
              />
              <span>
                Use the original archive to remove inferred project restrictions (
                {preview.projectGuessCount.toLocaleString()})
              </span>
            </label>
          ) : null}
          {report.invalidRows.length > 0 && (
            <div className="mem-detail-block">
              <span className="mem-field-label">Invalid rows ({report.invalidRows.length})</span>
              <ul className="mem-invalid-list">
                {report.invalidRows.slice(0, 8).map((inv) => (
                  <li key={`${inv.row}:${inv.reason}`} className="tnum">
                    Row {inv.row}: {inv.reason}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {report.sample.length > 0 && (
            <div className="mem-detail-block">
              <span className="mem-field-label">Sample records</span>
              <div className="mem-sample-list">
                {report.sample.slice(0, 6).map((item) => (
                  <div key={item.importRecordKey} className="mem-sample-row">
                    <div className="mem-card-row-top">
                      <span className="mem-card-title">{item.title}</span>
                      <span className="mem-pill">{actionLabels[item.action]}</span>
                      <span className="mem-pill">{humanCategoryLabel(item.category)}</span>
                    </div>
                    <p className="mem-card-snippet">{item.contentPreview}</p>
                  </div>
                ))}
              </div>
            </div>
          )}
        </section>
      )}
    </div>
  );
}
