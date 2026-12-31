import { useState } from "react";
import type {
  EmbedderMode,
  EmbedderRuntimeStatus,
  MemoryJobSummary,
  MemorySettings,
  MemorySettingsPatch,
  MemoryStats,
} from "../../../shared/memory";
import { ConfirmDialog } from "../workspace/ConfirmDialog";
import { ConnectionFields, ModelFields, useConnection, useModel } from "./ProviderFields";
import { Icon } from "../ui/Icon";
import "./LibraryTools.css";
import {
  triggerDownloadLocalModel,
  triggerRebuildEmbeddings,
  triggerUnloadEmbedder,
  updateMemorySettings,
} from "./api";
import { EmbeddingProgress, isJobActive } from "./jobs";
import { Disclosure, ErrorBanner, PanelButton, SectionHeader } from "./primitives";

export interface SettingsTabProps {
  ready: boolean;
  settings: MemorySettings;
  settingsModelId: string | null;
  embedder: EmbedderRuntimeStatus | null;
  stats: MemoryStats | null;
  embeddingJob: MemoryJobSummary | null;
  captureStatusEpoch: () => number;
  onUpdated: (
    next: { settings: MemorySettings; embedder: EmbedderRuntimeStatus },
    startedEpoch: number,
  ) => void;
  onEmbedderChanged: (status: EmbedderRuntimeStatus) => void;
  onEmbeddingJob: (job: MemoryJobSummary) => void;
}

export function SettingsTab({
  ready,
  settings,
  settingsModelId,
  embedder,
  stats,
  embeddingJob,
  captureStatusEpoch,
  onUpdated,
  onEmbedderChanged,
  onEmbeddingJob,
}: SettingsTabProps) {
  const [engine, setMode] = useState<EmbedderMode>();
  const [modelId, setLocalModelId] = useState<string>();
  const [mirror, setHfBaseUrl] = useState<string>();
  const [width, setWidth] = useState<string>();
  const [confirm, setConfirm] = useState<{
    mode: "backfill" | "rebuild";
    modelId: string | null;
    count: number;
  }>();
  const mode = engine ?? settings.embedderMode;
  const localModelId = modelId ?? settings.localOnnx.modelId;
  const hfBaseUrl = mirror ?? settings.localOnnx.hfBaseUrl;
  const dimensions = width ?? String(settings.openaiCompatible.dimensions ?? "");
  const shared = useConnection(settings.shared);
  const embedding = useModel(settings.openaiCompatible);
  const extract = useModel(settings.extract);
  const sleep = useModel(settings.sleep.synthesizer);
  const channel = useModel(settings.channelB.distiller);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // The server also announces our own save over WS, yielding a fresh snapshot.
  const [saved, setSaved] = useState<string>();
  const patch: MemorySettingsPatch = {};
  if (mode !== settings.embedderMode) patch.embedderMode = mode;
  if (mode === "local-onnx") {
    const local: MemorySettingsPatch["localOnnx"] = {};
    if (localModelId.trim() !== settings.localOnnx.modelId) local.modelId = localModelId.trim();
    if (hfBaseUrl.trim() !== settings.localOnnx.hfBaseUrl) local.hfBaseUrl = hfBaseUrl.trim();
    if (Object.keys(local).length) patch.localOnnx = local;
  }
  if (Object.keys(shared.patch).length) patch.shared = shared.patch;
  const remote = mode === "openai-compatible";
  const size = dimensions ? Number(dimensions) : null;
  if (remote) {
    if (Object.keys(embedding.patch).length) patch.openaiCompatible = embedding.patch;
    if (size !== settings.openaiCompatible.dimensions)
      patch.openaiCompatible = { ...patch.openaiCompatible, dimensions: size };
  }
  if (Object.keys(extract.patch).length) patch.extract = extract.patch;
  if (Object.keys(sleep.patch).length) patch.sleep = { synthesizer: sleep.patch };
  if (Object.keys(channel.patch).length) patch.channelB = { distiller: channel.patch };
  const invalid =
    shared.invalid ||
    extract.invalid ||
    sleep.invalid ||
    channel.invalid ||
    (remote && (embedding.invalid || (size !== null && (!Number.isInteger(size) || size < 1))));
  const handleSave = async () => {
    setError(null);
    if (!Object.keys(patch).length) {
      setNotice("No settings changed.");
      return;
    }
    const startedEpoch = captureStatusEpoch();
    setBusy("save");
    setNotice(null);
    try {
      const next = await updateMemorySettings(patch);
      shared.reset();
      embedding.reset();
      extract.reset();
      sleep.reset();
      channel.reset();
      setMode(undefined);
      setLocalModelId(undefined);
      setHfBaseUrl(undefined);
      setWidth(undefined);
      onUpdated(next, startedEpoch);
      setSaved(JSON.stringify(next.settings));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save settings.");
    } finally {
      setBusy(null);
    }
  };

  const handleDownload = async () => {
    setBusy("download");
    setError(null);
    setNotice(null);
    try {
      const status = await triggerDownloadLocalModel();
      onEmbedderChanged(status);
      setNotice("Local ONNX model downloaded and ready.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Download failed.");
    } finally {
      setBusy(null);
    }
  };

  const handleUnload = async () => {
    setBusy("unload");
    setError(null);
    try {
      const status = await triggerUnloadEmbedder();
      onEmbedderChanged(status);
      setNotice("Local ONNX worker unloaded from memory.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not unload worker.");
    } finally {
      setBusy(null);
    }
  };

  const engineSynced =
    embedder &&
    settings.embedderMode === embedder.mode &&
    settingsModelId === embedder.activeModelId;
  const targetSynced =
    ready &&
    engineSynced &&
    !patch.embedderMode &&
    !patch.localOnnx &&
    !patch.openaiCompatible &&
    !(remote && (embedding.invalid || (!embedding.custom && (patch.shared || shared.invalid))));

  const handleRebuild = async (rebuildMode: "rebuild" | "backfill") => {
    if (!targetSynced) return;
    setBusy(rebuildMode);
    setError(null);
    setNotice(null);
    try {
      const { job } = await triggerRebuildEmbeddings(rebuildMode, {
        expectedMode: settings.embedderMode,
        expectedModelId: embedder.activeModelId,
      });
      if (job) onEmbeddingJob(job);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not start embedding job.");
    } finally {
      setBusy(null);
    }
  };

  const activeCards = stats?.activeCards ?? 0;
  const unindexed = stats?.pendingEmbeddings ?? 0;
  const target =
    settings.embedderMode === "openai-compatible"
      ? `Remote endpoint (${settings.openaiCompatible.model || "unconfigured"} · ${settings.openaiCompatible.baseUrl || "no URL"})`
      : settings.embedderMode === "local-onnx"
        ? `Local ONNX (${settings.localOnnx.modelId})`
        : "Offline text search only";
  const jobRunning = !!embeddingJob && isJobActive(embeddingJob);
  const canIndex = !!(
    targetSynced &&
    stats &&
    !busy &&
    !jobRunning &&
    embedder.ready &&
    mode !== "fts-only"
  );
  function index(operation: "backfill" | "rebuild") {
    if (!remote) return void handleRebuild(operation);
    setConfirm({
      mode: operation,
      modelId: settingsModelId,
      count: operation === "backfill" ? unindexed : activeCards,
    });
  }

  return (
    <div className="mem-tab-stack mem-tool">
      <fieldset
        className="mem-settings mem-tab-stack"
        disabled={busy !== null}
        onChange={() => {
          setSaved(undefined);
          setNotice(null);
          setError(null);
        }}
      >
        <section className="mem-surface">
          <SectionHeader title="Shared connection" icon="globe" />
          <p className="mem-footnote">
            OpenAI-compatible. Each role below is enabled separately. A change here affects all
            roles using this connection.
          </p>
          <ConnectionFields name="Shared" connection={shared} />
        </section>
        <section className="mem-surface">
          <SectionHeader icon="sparkles" title="Embedding Engine" />
          <div className="mem-engines" role="group" aria-label="Embedding engine mode">
            {(
              [
                ["fts-only", "search", "Text only", "Keyword search"],
                ["local-onnx", "shield", "Local E5", "On-device search"],
                ["openai-compatible", "globe", "Remote Endpoint", "OpenAI-compatible"],
              ] as const
            ).map(([value, icon, title, description]) => (
              <button
                key={value}
                type="button"
                aria-pressed={mode === value}
                aria-label={title}
                title={description}
                disabled={busy !== null}
                onClick={() => {
                  setMode(value === settings.embedderMode ? undefined : value);
                  if (value !== "openai-compatible") embedding.endpoint.resetKey();
                  setSaved(undefined);
                  setNotice(null);
                }}
              >
                <Icon name={icon} />
                <span>{title}</span>
                <small>{description}</small>
                {mode === value && <Icon name="check" className="mem-engine-check" />}
              </button>
            ))}
          </div>

          {mode === "local-onnx" && (
            <div className="mem-form">
              <Disclosure label="Local model options" icon="sliders">
                <label className="mem-field">
                  <span className="mem-field-label">Multilingual ONNX model</span>
                  <input
                    type="text"
                    className="mem-input"
                    value={localModelId}
                    onChange={(e) => setLocalModelId(e.target.value)}
                  />
                </label>
                <label className="mem-field">
                  <span className="mem-field-label">Download mirror URL</span>
                  <input
                    type="url"
                    className="mem-input"
                    value={hfBaseUrl}
                    onChange={(e) => setHfBaseUrl(e.target.value)}
                  />
                </label>
              </Disclosure>
              <div className="mem-embedder-status-row">
                <span className="mem-pill">
                  <Icon
                    name={
                      embedder?.modelLoaded
                        ? "bolt"
                        : embedder?.modelDownloaded
                          ? "check"
                          : "download"
                    }
                  />
                  {embedder?.modelLoaded
                    ? "Loaded in worker"
                    : embedder?.modelDownloaded
                      ? "Downloaded (on-demand)"
                      : "Not downloaded"}
                </span>
                <div className="mem-detail-actions">
                  <PanelButton
                    icon="download"
                    disabled={
                      !targetSynced ||
                      hfBaseUrl.trim() !== settings.localOnnx.hfBaseUrl ||
                      busy !== null ||
                      Boolean(embedder?.downloading?.active)
                    }
                    onClick={() => void handleDownload()}
                  >
                    {embedder?.downloading?.active || busy === "download"
                      ? "Downloading…"
                      : embedder?.modelDownloaded
                        ? "Re-download"
                        : "Download model"}
                  </PanelButton>
                  {embedder?.modelLoaded && (
                    <PanelButton
                      icon="stop"
                      disabled={busy !== null || !!jobRunning}
                      onClick={() => void handleUnload()}
                    >
                      {busy === "unload" ? "Unloading…" : "Unload"}
                    </PanelButton>
                  )}
                </div>
              </div>
              {embedder?.downloading?.active && (
                <div className="mem-job-banner" role="status">
                  <div className="mem-job-head tnum">
                    <span>{embedder.downloading.file ?? "Downloading…"}</span>
                    <span>
                      {embedder.downloading.percent !== null
                        ? `${embedder.downloading.percent}%`
                        : `${Math.round(embedder.downloading.downloadedBytes / 1024)} KB`}
                    </span>
                  </div>
                  <div className="mem-progress-track">
                    <span
                      className={
                        embedder.downloading.percent === null
                          ? "mem-progress-fill mem-pending"
                          : "mem-progress-fill"
                      }
                      style={
                        embedder.downloading.percent === null
                          ? undefined
                          : { width: `${embedder.downloading.percent}%` }
                      }
                    />
                  </div>
                </div>
              )}
            </div>
          )}

          {remote && (
            <>
              <p className="mem-footnote">
                Remote recall sends user query text, including recent turns, and sandbox searches to
                the embedding provider. Indexing also sends card text.
              </p>
              <ModelFields name="Embedding" role={embedding} />
              <label className="mem-field">
                Dimensions (optional)
                <input
                  type="number"
                  min={1}
                  step={1}
                  className="mem-input"
                  value={dimensions}
                  onChange={(e) => setWidth(e.target.value)}
                  placeholder="Model default"
                />
              </label>
            </>
          )}

          {mode === "fts-only" && (
            <p className="mem-muted">
              Offline full-text search needs no model download or remote requests.
            </p>
          )}

          {busy && busy !== "save" && !embedder?.downloading?.active && !jobRunning && (
            <div className="mem-progress-track" aria-hidden="true">
              <span className="mem-progress-fill mem-pending" />
            </div>
          )}
          {targetSynced && embedder.fallbackReason && (
            <p className="mem-footnote">{embedder.fallbackReason}</p>
          )}
        </section>
        <section className="mem-surface">
          <SectionHeader title="Chat models" icon="sliders" />
          <ModelFields
            name="Extract"
            role={extract}
            description="Sends recent delivered user messages, proposed saves and related cards to extract and compare memories. Calls can incur charges even when recall is off."
          />
          {settings.extract.source === "environment" && (
            <p className="mem-footnote">
              Extract is configured by the environment. Saving an Extract choice overrides it.
            </p>
          )}
          {settings.extract.lastError && (
            <ErrorBanner
              message={`Extract${settings.extract.lastErrorAt ? ` · ${new Date(settings.extract.lastErrorAt).toLocaleString()}` : ""}: ${settings.extract.lastError}`}
            />
          )}
          <ModelFields
            name="Sleep"
            role={sleep}
            description="Sends groups of Behavior cards for synthesis. Scheduled runs can incur charges and archive sources automatically."
          />
          <ModelFields
            name="Channel B"
            role={channel}
            description="Sends transcript excerpts and related cards when you confirm distillation in Import."
          />
        </section>
        {error && <ErrorBanner message={error} />}
        {!error && (notice || (saved && saved === JSON.stringify(settings))) && (
          <div className="mem-status-note" role="status">
            {notice ?? "Settings saved."}
          </div>
        )}
        {invalid && (
          <p className="mem-warnings">Check dimensions and connection keys before saving.</p>
        )}
        <div className="mem-detail-actions">
          <button
            type="button"
            className="btn-primary mem-btn-sm"
            disabled={!ready || invalid || busy !== null}
            onClick={() => void handleSave()}
          >
            <Icon name="check" />
            {busy === "save" ? "Saving…" : "Save settings"}
          </button>
        </div>
      </fieldset>

      {(settings.embedderMode !== "fts-only" || embeddingJob) && (
        <section className="mem-surface">
          <SectionHeader icon="diagram" title="Vector Index" />
          <p className="mem-footnote mem-index-target">Target: {target}</p>
          {!targetSynced && (
            <p className="mem-footnote">
              {ready && engineSynced
                ? "Save settings before indexing with the new target."
                : "Syncing active engine…"}
            </p>
          )}
          {settings.embedderMode !== "fts-only" && (
            <>
              <div className="mem-index-row tnum">
                <span>
                  {(stats?.embeddedForActiveModel ?? 0).toLocaleString()} /{" "}
                  {(stats?.activeCards ?? 0).toLocaleString()} active cards indexed
                </span>
                {(stats?.staleEmbeddingsOtherModels ?? 0) > 0 && (
                  <span className="mem-pill mem-pill-warn">
                    <Icon name="alert" />
                    {stats!.staleEmbeddingsOtherModels.toLocaleString()} from another model
                  </span>
                )}
              </div>
              {settings.embedderMode === "openai-compatible" && (
                <p className="mem-footnote">
                  Backfill sends active cards with missing or outdated embeddings to this endpoint.
                  Rebuild sends all active cards in the library.
                </p>
              )}
              <div className="mem-detail-actions">
                <PanelButton disabled={!canIndex} icon="plus" onClick={() => index("backfill")}>
                  Backfill missing ({unindexed.toLocaleString()})
                </PanelButton>
                <PanelButton disabled={!canIndex} icon="refresh" onClick={() => index("rebuild")}>
                  Rebuild all embeddings ({activeCards.toLocaleString()})
                </PanelButton>
              </div>
            </>
          )}
          {confirm && (
            <ConfirmDialog
              title="Send cards for indexing?"
              danger
              disabledReason={
                !canIndex ||
                !remote ||
                settingsModelId !== confirm.modelId ||
                confirm.count !== (confirm.mode === "backfill" ? unindexed : activeCards)
                  ? "Index or target changed. Cancel and check the saved target again."
                  : undefined
              }
              body={`${target}. Send ${confirm.mode === "backfill" ? `${confirm.count} missing or outdated` : `all ${confirm.count}`} active cards. Provider charges may apply.`}
              confirmLabel="Send cards"
              onClose={() => setConfirm(undefined)}
              onConfirm={() => void handleRebuild(confirm.mode)}
            />
          )}
          {embeddingJob && (
            <EmbeddingProgress
              key={embeddingJob.id}
              job={embeddingJob}
              onEmbeddingJob={onEmbeddingJob}
            />
          )}
        </section>
      )}

      <p className="mem-footnote tnum">
        <Icon name="sliders" /> Up to {settings.retrieval.maxCards} cards per turn,{" "}
        {settings.retrieval.budgetChars.toLocaleString()} characters. Adjust in{" "}
        <code>config.toml</code> and restart YAAT.
      </p>
    </div>
  );
}
