import { isDeepStrictEqual } from "node:util";
import type {
  EmbedderMode,
  EmbedderRuntimeStatus,
  ImportCommitResponse,
  ImportDryRunResponse,
  ImportRequest,
  MemoryCard,
  MemoryCardCreate,
  MemoryCardDetail,
  MemoryCardPatch,
  MemoryExportQuery,
  MemoryJobSummary,
  MemorySettings,
  MemoryRetrievalSettings,
  MemorySettingsPatch,
  MemoryStats,
  MemoryWsEvent,
  RetrievalSandboxRequest,
  RetrievalSandboxResponse,
} from "../../../shared/memory";
import type { AppConfig } from "../config/config";
import { ChannelBManager, type ChannelBDistiller } from "./channel-b";
import { MemoryEmbedder, type MemoryEmbedderOptions } from "./embedder";
import { MemoryExtractor } from "./extract";
import { commitImport, dryRunImport } from "./importer";
import { cardContentHash, cardIndexText } from "./render";
import { searchMemories } from "./retrieval";
import { loadMemorySettings, loadStoredMemorySettings, saveMemorySettings } from "./settings";
import { SessionRecall, type RecallOptions } from "./recall";
import { SleepManager, type SleepSynthesizer } from "./sleep";
import { MemoryStore, type ListCardsQuery } from "./store";

export type MemoryServiceOptions = MemoryEmbedderOptions &
  RecallOptions & {
    config?: AppConfig["memory"];
    sleepSynthesizer?: SleepSynthesizer;
    channelBDistiller?: ChannelBDistiller;
  };

const EMBED_BATCH_SIZE = 32;

interface CardSnapshot {
  version: number;
  contentHash: string;
}

export class MemoryService {
  private readonly overrides: Partial<MemoryRetrievalSettings> = {};
  readonly store: MemoryStore;
  readonly recall: SessionRecall;
  readonly sleep: SleepManager;
  readonly channelB: ChannelBManager;
  private readonly extractor: MemoryExtractor;
  readonly capture: MemoryExtractor["capture"];
  readonly embedder: MemoryEmbedder;
  private readonly onEvent?: (event: MemoryWsEvent) => void;
  private readonly queuedBackfillEntries = new Map<
    string,
    CardSnapshot & { mode: EmbedderMode; modelId: string }
  >();
  private activeEmbedJob: {
    id: string;
    mode: EmbedderMode;
    modelId: string;
    finalizeCancel: () => MemoryJobSummary | null;
    promise: Promise<void>;
  } | null = null;

  constructor(
    readonly baseDir: string,
    options?: MemoryServiceOptions,
  ) {
    const config = options?.config;
    if (config?.max_cards !== undefined) this.overrides.maxCards = config.max_cards;
    if (config?.budget_chars !== undefined) this.overrides.budgetChars = config.budget_chars;
    if (config?.min_score !== undefined) {
      this.overrides.minScoreHybrid = config.min_score;
      this.overrides.minScoreFts = config.min_score;
    }
    if (config?.mmr_lambda !== undefined) this.overrides.mmrLambda = config.mmr_lambda;
    if (config?.fact_recency_half_life_days !== undefined)
      this.overrides.factRecencyHalfLifeDays = config.fact_recency_half_life_days;
    this.onEvent = options?.onEvent;
    this.store = new MemoryStore(baseDir);
    this.extractor = new MemoryExtractor(this.store, () =>
      this.emit({ kind: "cards_changed", reason: "extract" }),
    );
    this.capture = this.extractor.capture;
    this.embedder = new MemoryEmbedder(baseDir, {
      workerPath: options?.workerPath,
      onStatusChange: (status) => {
        options?.onStatusChange?.(status);
        this.emit({ kind: "embedder_status", status });
      },
    });
    this.recall = new SessionRecall(this, options ?? {});
    this.sleep = new SleepManager(this.store, {
      baseDir,
      getActiveModelId: () => this.embedder.getActiveModelId(),
      onEvent: (event) => this.emit(event),
      synthesizer: options?.sleepSynthesizer,
    });
    this.channelB = new ChannelBManager(this.store, {
      baseDir,
      onEvent: (event) => this.emit(event),
      distiller: options?.channelBDistiller,
    });
  }

  private emit(event: MemoryWsEvent): void {
    this.onEvent?.(event);
  }

  get retrieval(): MemoryRetrievalSettings {
    return loadMemorySettings(this.baseDir, this.overrides).retrieval;
  }

  getSettings(): { settings: MemorySettings; embedder: EmbedderRuntimeStatus } {
    return {
      settings: loadMemorySettings(this.baseDir, this.overrides),
      embedder: this.embedder.getStatusSync(),
    };
  }

  async getSettingsWithProbe(): Promise<{
    settings: MemorySettings;
    embedder: EmbedderRuntimeStatus;
  }> {
    return {
      settings: loadMemorySettings(this.baseDir, this.overrides),
      embedder: await this.embedder.checkStatus(),
    };
  }

  async updateSettings(patch: MemorySettingsPatch): Promise<{
    settings: MemorySettings;
    embedder: EmbedderRuntimeStatus;
  }> {
    const prevStored = loadStoredMemorySettings(this.baseDir);
    const settings = saveMemorySettings(this.baseDir, patch);
    // Only explicit PATCH fields supersede the startup config until restart.
    for (const key of Object.keys(patch.retrieval ?? {}) as (keyof MemoryRetrievalSettings)[])
      delete this.overrides[key];
    Object.assign(settings.retrieval, this.overrides);
    const nextStored = loadStoredMemorySettings(this.baseDir);
    const engineChanged =
      prevStored.embedderMode !== nextStored.embedderMode ||
      prevStored.localOnnx.modelId !== nextStored.localOnnx.modelId ||
      prevStored.localOnnx.hfBaseUrl !== nextStored.localOnnx.hfBaseUrl ||
      !isDeepStrictEqual(prevStored.openaiCompatible, nextStored.openaiCompatible);
    if (engineChanged) {
      this.queuedBackfillEntries.clear();
      const active = this.activeEmbedJob;
      active?.finalizeCancel();
      await this.embedder.unload();
      await active?.promise.catch(() => undefined);
    }
    this.sleep.refreshSchedule();
    return { settings, embedder: this.embedder.getStatusSync() };
  }

  getStats(): MemoryStats {
    return this.store.getStats(this.embedder.getActiveModelId());
  }

  listCards(query: ListCardsQuery = {}): { cards: MemoryCard[]; total: number } {
    return this.store.listCards(query, this.embedder.getActiveModelId());
  }

  getCardDetail(id: string): MemoryCardDetail | null {
    return this.store.getCardDetail(id, this.embedder.getActiveModelId());
  }

  createCard(input: MemoryCardCreate): MemoryCard {
    const card = this.store.createCard(input, this.embedder.getActiveModelId());
    this.emit({ kind: "cards_changed", reason: "create" });
    return card;
  }

  patchCard(id: string, patch: MemoryCardPatch): MemoryCard | null {
    const card = this.store.patchCard(id, patch, this.embedder.getActiveModelId());
    if (card) {
      this.queuedBackfillEntries.delete(id);
      this.emit({ kind: "cards_changed", reason: "patch" });
    }
    return card;
  }

  deleteCard(id: string, hard = false): boolean {
    const ok = this.store.deleteCard(id, hard);
    if (ok) {
      this.queuedBackfillEntries.delete(id);
      this.emit({ kind: "cards_changed", reason: hard ? "delete" : "archive" });
    }
    return ok;
  }

  restoreCard(id: string): MemoryCard | null {
    const card = this.store.restoreCard(id, this.embedder.getActiveModelId());
    if (card) {
      this.emit({ kind: "cards_changed", reason: "restore" });
    }
    return card;
  }

  exportCardsJsonl(filter: MemoryExportQuery = {}): string {
    return this.store.exportCardsJsonl(filter);
  }

  dryRunImport(req: ImportRequest): ImportDryRunResponse {
    return dryRunImport(this.store, req);
  }

  commitImport(req: ImportRequest): ImportCommitResponse {
    const { affectedIds, ...result } = commitImport(this.store, req);

    const embedStatus = this.embedder.getStatusSync();
    const trigger = req.options?.triggerEmbeddingBackfill;
    const shouldBackfill =
      embedStatus.mode === "openai-compatible"
        ? trigger === true
        : embedStatus.mode === "local-onnx" && trigger !== false;
    if (!shouldBackfill) {
      for (const id of affectedIds) this.queuedBackfillEntries.delete(id);
    }
    if (shouldBackfill && embedStatus.ready && affectedIds.length > 0) {
      const backfill = this.startEmbeddingJob("backfill", { cardIds: affectedIds });
      if (backfill) {
        result.backfillJobId = backfill.id;
      }
    }
    this.emit({ kind: "cards_changed", reason: "import" });
    return result;
  }

  async searchSandbox(req: RetrievalSandboxRequest): Promise<RetrievalSandboxResponse> {
    return searchMemories(this.store, this.embedder, this.retrieval, req);
  }

  async downloadLocalModel(): Promise<EmbedderRuntimeStatus> {
    return this.embedder.downloadLocalModel();
  }

  async unloadEmbedder(): Promise<EmbedderRuntimeStatus> {
    await this.embedder.unload();
    return this.embedder.getStatusSync();
  }

  listJobs(limit = 20): MemoryJobSummary[] {
    return this.store.listJobs(limit);
  }

  getJob(id: string): MemoryJobSummary | null {
    return this.store.getJob(id);
  }

  startEmbeddingJob(
    mode: "backfill" | "rebuild",
    options?: {
      cardIds?: readonly string[];
      expectedSnapshots?: ReadonlyMap<string, CardSnapshot>;
      expectedMode?: EmbedderMode;
      expectedModelId?: string | null;
    },
  ): MemoryJobSummary | null {
    const status = this.embedder.getStatusSync();
    const { activeModelId } = status;
    if (
      (options?.expectedMode !== undefined && options.expectedMode !== status.mode) ||
      (options?.expectedModelId !== undefined && options.expectedModelId !== activeModelId)
    ) {
      throw new RangeError(
        "Embedding target changed on the server; refresh settings and try again.",
      );
    }
    if (!activeModelId) {
      throw new RangeError("Embedding engine is set to offline text search only.");
    }
    if (!status.ready) {
      throw new RangeError(status.fallbackReason ?? "Embedding engine is not ready.");
    }

    let snapshots = options?.expectedSnapshots;
    if (mode === "backfill" && options?.cardIds) {
      if (!snapshots) {
        const current = new Map<string, CardSnapshot>();
        for (const id of options.cardIds) {
          const card = this.store.getCard(id);
          if (card?.status === "active")
            current.set(id, { version: card.version, contentHash: cardContentHash(card) });
        }
        snapshots = current;
      }
      if (
        this.activeEmbedJob?.mode === status.mode &&
        this.activeEmbedJob.modelId === activeModelId
      ) {
        const running = this.store.getJob(this.activeEmbedJob.id);
        if (running?.status === "running") {
          for (const [id, snapshot] of snapshots) {
            this.queuedBackfillEntries.set(id, {
              ...snapshot,
              mode: status.mode,
              modelId: activeModelId,
            });
          }
          return running;
        }
      }
    }

    this.queuedBackfillEntries.clear();
    this.activeEmbedJob?.finalizeCancel();

    if (mode === "rebuild" && options?.cardIds === undefined) {
      // Never mix vectors from multiple models.
      this.store.deleteEmbeddingsExceptModel(null);
    } else {
      this.store.deleteEmbeddingsExceptModel(activeModelId);
    }

    const candidates = this.store.getActiveCardsForEmbedding(activeModelId, mode, options?.cardIds);
    const workItems = candidates
      .map((c) => ({
        ...c,
        hash: cardContentHash(c),
        text: cardIndexText(c),
      }))
      .filter((c) => {
        const snap = snapshots?.get(c.id);
        if (snapshots && (snap?.version !== c.version || snap.contentHash !== c.hash)) return false;
        return mode === "rebuild" || c.existingHash !== c.hash;
      });

    const job = this.store.createJob(
      mode === "rebuild" ? "embed_rebuild" : "embed_backfill",
      workItems.length,
      { modelId: activeModelId, mode },
    );
    if (workItems.length === 0) {
      this.emit({ kind: "job_progress", job });
      const done = this.store.updateJob(job.id, { status: "completed", processed: 0 })!;
      this.emit({ kind: "job_progress", job: done });
      return done;
    }

    const abort = new AbortController();
    let processed = 0;
    let skipped = 0;
    let failed = 0;
    let finalized = false;
    const finalizeCancel = () => {
      if (finalized) return this.store.getJob(job.id);
      const cancelled = this.store.updateJob(job.id, { status: "cancelled", processed, failed })!;
      finalized = true;
      this.emit({ kind: "job_progress", job: cancelled });
      abort.abort();
      return cancelled;
    };
    const promise = Promise.resolve().then(async () => {
      try {
        for (let i = 0; i < workItems.length; i += EMBED_BATCH_SIZE) {
          if (finalized) return;
          const target = this.embedder.getStatusSync();
          if (target.mode !== status.mode || target.activeModelId !== activeModelId) {
            finalizeCancel();
            return;
          }
          const chunk = workItems.slice(i, i + EMBED_BATCH_SIZE);
          const batch = chunk.filter((item) => {
            if (!snapshots) return true;
            const current = this.store.getCard(item.id);
            return (
              current?.status === "active" &&
              current.version === item.version &&
              cardContentHash(current) === item.hash
            );
          });
          const skippedInChunk = chunk.length - batch.length;
          if (skippedInChunk > 0) {
            skipped += skippedInChunk;
            processed += skippedInChunk;
          }
          if (!batch.length) {
            if (skippedInChunk > 0) {
              const progress = this.store.updateJob(job.id, {
                processed,
                failed,
                detail: { modelId: activeModelId, mode, skipped },
              })!;
              this.emit({ kind: "job_progress", job: progress });
            }
            continue;
          }
          const embedded = await this.embedder.embedTexts(
            batch.map((b) => b.text),
            { isQuery: false, signal: abort.signal },
          );
          if (finalized) return;
          if (!embedded || embedded.modelId !== activeModelId) {
            failed += batch.length;
            const errJob = this.store.updateJob(job.id, {
              status: "failed",
              processed,
              failed,
              error: this.embedder.getFallbackReason() ?? "Embedding batch failed",
            })!;
            finalized = true;
            this.emit({ kind: "job_progress", job: errJob });
            return;
          }

          this.store.upsertEmbeddingsBatch(
            batch.map((item, idx) => ({
              memoryId: item.id,
              modelId: activeModelId,
              dimensions: embedded.dimensions,
              vector: embedded.vectors[idx],
              contentHash: item.hash,
            })),
          );
          processed += batch.length;
          const progress = this.store.updateJob(job.id, {
            processed,
            failed,
            ...(skipped > 0 ? { detail: { modelId: activeModelId, mode, skipped } } : {}),
          })!;
          this.emit({ kind: "job_progress", job: progress });
        }

        if (finalized) return;
        const done = this.store.updateJob(job.id, {
          status: "completed",
          processed,
          failed,
          ...(skipped > 0 ? { detail: { modelId: activeModelId, mode, skipped } } : {}),
        })!;
        finalized = true;
        this.emit({ kind: "job_progress", job: done });
        this.emit({ kind: "cards_changed", reason: "embeddings_updated" });
      } catch (err) {
        if (finalized) return;
        const ended = this.store.updateJob(job.id, {
          status: "failed",
          processed,
          failed,
          error: err instanceof Error ? err.message : String(err),
        })!;
        finalized = true;
        this.emit({ kind: "job_progress", job: ended });
      } finally {
        if (this.activeEmbedJob?.id === job.id) {
          this.activeEmbedJob = null;
          if (this.queuedBackfillEntries.size > 0) {
            const target = this.embedder.getStatusSync();
            const expectedSnapshots = new Map<string, CardSnapshot>();
            for (const [id, entry] of this.queuedBackfillEntries) {
              if (entry.mode === target.mode && entry.modelId === target.activeModelId)
                expectedSnapshots.set(id, entry);
            }
            this.queuedBackfillEntries.clear();
            if (expectedSnapshots.size && this.store.getJob(job.id)?.status === "completed") {
              this.startEmbeddingJob("backfill", {
                cardIds: [...expectedSnapshots.keys()],
                expectedSnapshots,
              });
            }
          }
        }
      }
    });

    this.activeEmbedJob = {
      id: job.id,
      mode: status.mode,
      modelId: activeModelId,
      finalizeCancel,
      promise,
    };
    this.emit({ kind: "job_progress", job });
    return job;
  }

  cancelJob(jobId: string): MemoryJobSummary | null {
    if (this.activeEmbedJob?.id === jobId) {
      this.queuedBackfillEntries.clear();
      return this.activeEmbedJob.finalizeCancel();
    }
    const existing = this.store.getJob(jobId);
    if (!existing) return null;
    if (existing.kind === "sleep") {
      return this.sleep.cancelRun(jobId);
    }
    if (existing.kind === "channel_b") {
      return this.channelB.cancelJob(jobId);
    }
    if (existing.status === "running" || existing.status === "pending") {
      const updated = this.store.updateJob(jobId, { status: "cancelled" });
      if (updated) this.emit({ kind: "job_progress", job: updated });
      return updated;
    }
    return existing;
  }

  async waitForActiveEmbedJob(): Promise<void> {
    while (this.activeEmbedJob) await this.activeEmbedJob.promise;
  }

  async close(): Promise<void> {
    await this.sleep.close();
    await this.channelB.close();
    await this.extractor.close();
    this.queuedBackfillEntries.clear();
    if (this.activeEmbedJob) {
      this.activeEmbedJob.finalizeCancel();
      await this.activeEmbedJob.promise.catch(() => undefined);
    }
    await this.embedder.close();
    this.store.close();
  }
}
