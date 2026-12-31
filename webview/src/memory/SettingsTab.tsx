import { useEffect, useState } from "react";
import type {
  EmbedderMode,
  EmbedderRuntimeStatus,
  MemoryJobSummary,
  MemorySettings,
  MemorySettingsPatch,
  MemoryStats,
} from "../../../shared/memory";
import { SegmentedControl } from "../ui/SegmentedControl";
import {
  cancelMemoryJob,
  triggerDownloadLocalModel,
  triggerRebuildEmbeddings,
  triggerUnloadEmbedder,
  updateMemorySettings,
} from "./api";
import { ErrorBanner, PanelButton, SectionHeader } from "./primitives";

export interface SettingsTabProps {
  settings: MemorySettings | null;
  settingsModelId: string | null;
  embedder: EmbedderRuntimeStatus | null;
  stats: MemoryStats | null;
  activeJob: MemoryJobSummary | null;
  captureStatusEpoch: () => number;
  onUpdated: (
    next: { settings: MemorySettings; embedder: EmbedderRuntimeStatus },
    startedEpoch: number,
  ) => void;
  onEmbedderChanged: (status: EmbedderRuntimeStatus) => void;
  onJobStarted: (job: MemoryJobSummary) => void;
}

export function SettingsTab({
  settings,
  settingsModelId,
  embedder,
  stats,
  activeJob,
  captureStatusEpoch,
  onUpdated,
  onEmbedderChanged,
  onJobStarted,
}: SettingsTabProps) {
  const [mode, setMode] = useState<EmbedderMode>(settings?.embedderMode ?? "local-onnx");
  const [localModelId, setLocalModelId] = useState(
    settings?.localOnnx.modelId ?? "Xenova/multilingual-e5-small",
  );
  const [hfBaseUrl, setHfBaseUrl] = useState(
    settings?.localOnnx.hfBaseUrl ?? "https://huggingface.co",
  );
  const [oaBaseUrl, setOaBaseUrl] = useState(settings?.openaiCompatible.baseUrl ?? "");
  const [oaModel, setOaModel] = useState(settings?.openaiCompatible.model ?? "");
  const [oaApiKey, setOaApiKey] = useState("");
  const [oaApiKeyEnv, setOaApiKeyEnv] = useState(
    settings?.openaiCompatible.apiKeyEnv ?? "YAAT_MEMORY_EMBED_API_KEY",
  );
  const [budgetChars, setBudgetChars] = useState(settings?.retrieval.budgetChars ?? 2400);
  const [maxCards, setMaxCards] = useState(settings?.retrieval.maxCards ?? 6);
  const [minScoreHybrid, setMinScoreHybrid] = useState(settings?.retrieval.minScoreHybrid ?? 0.3);
  const [minScoreFts, setMinScoreFts] = useState(settings?.retrieval.minScoreFts ?? 0.16);
  const [mmrLambda, setMmrLambda] = useState(settings?.retrieval.mmrLambda ?? 0.78);

  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!settings) return;
    setMode(settings.embedderMode);
    setLocalModelId(settings.localOnnx.modelId);
    setHfBaseUrl(settings.localOnnx.hfBaseUrl);
    setOaBaseUrl(settings.openaiCompatible.baseUrl);
    setOaModel(settings.openaiCompatible.model);
    setOaApiKey("");
    setOaApiKeyEnv(settings.openaiCompatible.apiKeyEnv);
    setBudgetChars(settings.retrieval.budgetChars);
    setMaxCards(settings.retrieval.maxCards);
    setMinScoreHybrid(settings.retrieval.minScoreHybrid);
    setMinScoreFts(settings.retrieval.minScoreFts);
    setMmrLambda(settings.retrieval.mmrLambda);
  }, [settings]);

  const handleSave = async () => {
    setError(null);
    const patch: MemorySettingsPatch = {};
    if (mode !== settings?.embedderMode) patch.embedderMode = mode;
    const local = { modelId: localModelId.trim(), hfBaseUrl: hfBaseUrl.trim() };
    if (
      local.modelId !== settings?.localOnnx.modelId ||
      local.hfBaseUrl !== settings?.localOnnx.hfBaseUrl
    )
      patch.localOnnx = local;
    const remote = {
      baseUrl: oaBaseUrl.trim(),
      model: oaModel.trim(),
      apiKeyEnv: oaApiKeyEnv.trim(),
    };
    if (
      remote.baseUrl !== settings?.openaiCompatible.baseUrl ||
      remote.model !== settings?.openaiCompatible.model ||
      remote.apiKeyEnv !== settings?.openaiCompatible.apiKeyEnv ||
      oaApiKey
    ) {
      patch.openaiCompatible = { ...remote, ...(oaApiKey ? { apiKey: oaApiKey } : {}) };
    }
    const retrieval = settings?.retrieval;
    if (
      budgetChars !== retrieval?.budgetChars ||
      maxCards !== retrieval.maxCards ||
      minScoreHybrid !== retrieval.minScoreHybrid ||
      minScoreFts !== retrieval.minScoreFts ||
      mmrLambda !== retrieval.mmrLambda
    ) {
      patch.retrieval = { budgetChars, maxCards, minScoreHybrid, minScoreFts, mmrLambda };
    }
    if (!Object.keys(patch).length) {
      setNotice("No settings changed.");
      return;
    }
    const startedEpoch = captureStatusEpoch();
    setBusy("save");
    setNotice(null);
    try {
      const next = await updateMemorySettings(patch);
      setOaApiKey("");
      onUpdated(next, startedEpoch);
      setNotice("Settings saved.");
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
    settings &&
    embedder &&
    settings.embedderMode === embedder.mode &&
    settingsModelId === embedder.activeModelId;
  const targetSynced =
    engineSynced &&
    mode === embedder.mode &&
    (mode !== "local-onnx" || localModelId.trim() === settings.localOnnx.modelId) &&
    (mode !== "openai-compatible" ||
      (oaBaseUrl.trim() === settings.openaiCompatible.baseUrl &&
        oaModel.trim() === settings.openaiCompatible.model));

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
      if (job) onJobStarted(job);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not start embedding job.");
    } finally {
      setBusy(null);
    }
  };

  const activeCards = stats?.activeCards ?? 0;
  const unindexed = Math.max(0, activeCards - (stats?.embeddedForActiveModel ?? 0));
  const target =
    settings?.embedderMode === "openai-compatible"
      ? `Remote endpoint (${settings.openaiCompatible.model || "unconfigured"} · ${settings.openaiCompatible.baseUrl || "no URL"})`
      : settings?.embedderMode === "local-onnx"
        ? `Local ONNX (${settings.localOnnx.modelId})`
        : "Offline text search only";
  const jobRunning =
    activeJob &&
    (activeJob.kind === "embed_rebuild" || activeJob.kind === "embed_backfill") &&
    activeJob.status === "running";

  return (
    <div className="mem-tab-stack">
      {error && <ErrorBanner message={error} />}
      {notice && (
        <div className="mem-status-note" role="status">
          {notice}
        </div>
      )}

      <section className="mem-surface">
        <SectionHeader title="Embedding Engine" />
        <SegmentedControl
          label="Embedding engine mode"
          value={mode}
          options={[
            { value: "local-onnx", label: "Local ONNX" },
            { value: "openai-compatible", label: "OpenAI-Compatible" },
            { value: "fts-only", label: "Offline Text" },
          ]}
          onChange={(next) => {
            setMode(next);
            if (next !== "openai-compatible") setOaApiKey("");
          }}
        />

        {mode === "local-onnx" && (
          <div className="mem-form">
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
            <div className="mem-embedder-status-row">
              <span className="mem-pill">
                {embedder?.modelLoaded
                  ? "Loaded in worker"
                  : embedder?.modelDownloaded
                    ? "Downloaded (on-demand)"
                    : "Not downloaded"}
              </span>
              <div className="mem-detail-actions">
                <PanelButton
                  disabled={busy !== null || Boolean(embedder?.downloading?.active)}
                  onClick={() => void handleDownload()}
                >
                  {embedder?.downloading?.active || busy === "download"
                    ? "Downloading…"
                    : embedder?.modelDownloaded
                      ? "Re-download"
                      : "Download model"}
                </PanelButton>
                {embedder?.modelLoaded && (
                  <PanelButton disabled={busy !== null} onClick={() => void handleUnload()}>
                    Unload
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
                    className="mem-progress-fill"
                    style={{ width: `${embedder.downloading.percent ?? 15}%` }}
                  />
                </div>
              </div>
            )}
          </div>
        )}

        {mode === "openai-compatible" && (
          <div className="mem-form">
            <label className="mem-field">
              <span className="mem-field-label">Endpoint Base URL</span>
              <input
                type="url"
                className="mem-input"
                value={oaBaseUrl}
                onChange={(e) => {
                  setOaBaseUrl(e.target.value);
                  setOaApiKey("");
                }}
                placeholder="https://api.example.com/v1"
              />
            </label>
            <label className="mem-field">
              <span className="mem-field-label">Model name</span>
              <input
                type="text"
                className="mem-input"
                value={oaModel}
                onChange={(e) => setOaModel(e.target.value)}
                placeholder="text-embedding-3-small or bge-m3"
              />
            </label>
            <div className="mem-form-row">
              <label className="mem-field">
                <span className="mem-field-label">API key (stored 0600, never shown)</span>
                <input
                  type="password"
                  className="mem-input"
                  value={oaApiKey}
                  onChange={(e) => setOaApiKey(e.target.value)}
                  placeholder={
                    settings?.openaiCompatible.hasApiKey
                      ? "Saved — leave blank to keep"
                      : "Optional bearer token"
                  }
                />
              </label>
              <label className="mem-field">
                <span className="mem-field-label">Fallback env variable</span>
                <input
                  type="text"
                  className="mem-input"
                  value={oaApiKeyEnv}
                  onChange={(e) => setOaApiKeyEnv(e.target.value)}
                />
              </label>
            </div>
          </div>
        )}

        {mode === "fts-only" && (
          <p className="mem-muted">
            Offline full-text search needs no model download or remote requests.
          </p>
        )}

        {embedder?.fallbackReason && <p className="mem-footnote">{embedder.fallbackReason}</p>}
      </section>

      <section className="mem-surface">
        <SectionHeader title="Vector Index" />
        <p className="mem-footnote mem-index-target">Target: {target}</p>
        {!targetSynced && (
          <p className="mem-footnote">
            {engineSynced
              ? "Save settings before indexing with the new target."
              : "Syncing active engine…"}
          </p>
        )}
        <div className="mem-index-row tnum">
          <span>
            {(stats?.embeddedForActiveModel ?? 0).toLocaleString()} /{" "}
            {(stats?.activeCards ?? 0).toLocaleString()} active cards indexed
          </span>
          {(stats?.staleEmbeddingsOtherModels ?? 0) > 0 && (
            <span className="mem-pill mem-pill-warn">
              {stats!.staleEmbeddingsOtherModels.toLocaleString()} from another model
            </span>
          )}
        </div>
        {settings?.embedderMode === "openai-compatible" && (
          <p className="mem-footnote">
            Backfill sends active cards with missing or outdated embeddings to this endpoint.
            Rebuild sends all active cards in the library.
          </p>
        )}
        <div className="mem-detail-actions">
          <PanelButton
            disabled={busy !== null || jobRunning || !embedder?.ready || !targetSynced}
            onClick={() => void handleRebuild("backfill")}
          >
            Backfill missing ({unindexed.toLocaleString()})
          </PanelButton>
          <PanelButton
            disabled={busy !== null || jobRunning || !embedder?.ready || !targetSynced}
            onClick={() => void handleRebuild("rebuild")}
          >
            Rebuild all embeddings ({activeCards.toLocaleString()})
          </PanelButton>
        </div>

        {jobRunning && activeJob && (
          <div className="mem-job-banner" role="status">
            <div className="mem-job-head tnum">
              <span>
                {activeJob.kind === "embed_rebuild" ? "Rebuilding" : "Backfilling"}{" "}
                {activeJob.processed.toLocaleString()} / {activeJob.total.toLocaleString()}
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
      </section>

      <section className="mem-surface">
        <SectionHeader title="Retrieval Defaults" />
        <div className="mem-form-row">
          <label className="mem-field">
            <span className="mem-field-label">Character budget</span>
            <input
              type="number"
              className="mem-input tnum"
              min={200}
              max={32000}
              step={200}
              value={budgetChars}
              onChange={(e) => setBudgetChars(Number(e.target.value) || 2400)}
            />
          </label>
          <label className="mem-field">
            <span className="mem-field-label">Max dynamic cards</span>
            <input
              type="number"
              className="mem-input tnum"
              min={1}
              max={30}
              value={maxCards}
              onChange={(e) => setMaxCards(Number(e.target.value) || 6)}
            />
          </label>
        </div>
        <div className="mem-form-row">
          <label className="mem-field">
            <span className="mem-field-label">Hybrid threshold</span>
            <input
              type="number"
              className="mem-input tnum"
              min={0}
              max={1}
              step={0.02}
              value={minScoreHybrid}
              onChange={(e) => setMinScoreHybrid(Number(e.target.value))}
            />
          </label>
          <label className="mem-field">
            <span className="mem-field-label">Text-only threshold</span>
            <input
              type="number"
              className="mem-input tnum"
              min={0}
              max={1}
              step={0.02}
              value={minScoreFts}
              onChange={(e) => setMinScoreFts(Number(e.target.value))}
            />
          </label>
          <label className="mem-field">
            <span className="mem-field-label">Diversity (MMR)</span>
            <input
              type="number"
              className="mem-input tnum"
              min={0}
              max={1}
              step={0.02}
              value={mmrLambda}
              onChange={(e) => setMmrLambda(Number(e.target.value))}
            />
          </label>
        </div>
      </section>

      <div className="mem-settings-footer">
        <button
          type="button"
          className="btn-primary mem-btn-sm"
          disabled={busy !== null}
          onClick={() => void handleSave()}
        >
          {busy === "save" ? "Saving…" : "Save settings"}
        </button>
      </div>
    </div>
  );
}
