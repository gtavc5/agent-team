import * as fs from "node:fs";
import * as path from "node:path";
import { Worker } from "node:worker_threads";
import type { EmbedderDownloadProgress, EmbedderRuntimeStatus } from "../../../shared/memory";
import {
  ensurePrivateDir,
  PRIVATE_FILE_MODE,
  restrictPrivateFile,
  yaatLayout,
} from "../storage/layout";
import {
  handleEmbedWorkerRequest,
  type EmbedWorkerRequest,
  type EmbedWorkerResponse,
} from "./embed-worker";
import {
  emitMemoryUsage,
  parseEmbeddingUsage,
  postMemoryBatch,
  type MemoryUsageContext,
  type MemoryUsageRecording,
  type MemoryUsageSink,
} from "./provider";
import type { QueryEmbedder } from "./retrieval";
import {
  loadStoredMemorySettings,
  resolveOpenAiApiKey,
  type StoredMemorySettings,
} from "./settings";

const WORKER_TIMEOUT_MS = 120_000;

export interface EmbedBatchResult {
  modelId: string;
  dimensions: number;
  vectors: Float32Array[];
}

interface EmbeddingFailure {
  error: string;
  status: number | null;
}

function modelIdentity(stored: StoredMemorySettings): string | null {
  if (stored.embedderMode === "fts-only") return null;
  if (stored.embedderMode === "local-onnx") return `local-onnx:${stored.localOnnx.modelId}`;
  const { baseUrl, model, dimensions } = stored.openaiCompatible;
  if (!baseUrl || !model) return null;
  return `openai:${dimensions === null ? "" : `${dimensions}:`}${baseUrl}:${model}`;
}

export interface MemoryEmbedderOptions {
  /** Override bundled worker path (useful for external YAAT_BUILD_OUT_DIR verification). */
  workerPath?: string;
  getStoredDimensions?: (modelId: string) => number | null;
  onStatusChange?: (status: EmbedderRuntimeStatus) => void;
  usageSink?: MemoryUsageSink;
}

function modelSlug(modelId: string): string {
  return modelId.replace(/[^a-zA-Z0-9._-]+/g, "_");
}

function l2Normalize(vec: Float32Array): Float32Array {
  let sumSq = 0;
  for (let i = 0; i < vec.length; i++) sumSq += vec[i] * vec[i];
  const norm = Math.sqrt(sumSq);
  if (norm > 1e-12) {
    const inv = 1 / norm;
    for (let i = 0; i < vec.length; i++) vec[i] *= inv;
  }
  return vec;
}

export class MemoryEmbedder implements QueryEmbedder {
  private readonly workerFile: string;
  private readonly getStoredDimensions?: MemoryEmbedderOptions["getStoredDimensions"];
  private readonly onStatusChange?: (status: EmbedderRuntimeStatus) => void;
  private readonly usageSink?: MemoryUsageSink;
  private worker: Worker | null = null;
  private workerQueue: Promise<void> | null = null;
  private nextReqId = 1;
  private pending = new Map<
    number,
    {
      resolve: (res: EmbedWorkerResponse) => void;
      reject: (err: Error) => void;
      timer: NodeJS.Timeout | undefined;
    }
  >();
  private idleTimer: NodeJS.Timeout | null = null;
  private loadedModelId: string | null = null;
  private loadedDimensions: number | null = null;
  private lastFallbackReason: string | null = null;
  private runtimeAvailableCache: boolean | null = null;
  private downloading: EmbedderDownloadProgress | null = null;
  private activeDownloadAbort: AbortController | null = null;

  constructor(
    readonly baseDir: string,
    options?: MemoryEmbedderOptions,
  ) {
    this.workerFile = options?.workerPath ?? path.join(__dirname, "memory-embed-worker.js");
    this.getStoredDimensions = options?.getStoredDimensions;
    this.onStatusChange = options?.onStatusChange;
    this.usageSink = options?.usageSink;
  }

  localModelDir(modelId?: string): string {
    const stored = loadStoredMemorySettings(this.baseDir);
    const id = modelId ?? stored.localOnnx.modelId;
    return path.join(yaatLayout(this.baseDir).memoryModelsDir, modelSlug(id));
  }

  localModelFiles(modelId?: string): {
    dir: string;
    onnxFile: string | null;
    tokenizerFile: string | null;
    tokenizerConfigFile: string | null;
  } {
    const dir = this.localModelDir(modelId);
    const candidates = [
      path.join(dir, "onnx", "model_quantized.onnx"),
      path.join(dir, "model_quantized.onnx"),
      path.join(dir, "onnx", "model.onnx"),
      path.join(dir, "model.onnx"),
    ];
    const onnxFile = candidates.find((file) => fs.existsSync(file)) ?? null;
    const tokPath = path.join(dir, "tokenizer.json");
    const cfgPath = path.join(dir, "tokenizer_config.json");
    return {
      dir,
      onnxFile,
      tokenizerFile: fs.existsSync(tokPath) ? tokPath : null,
      tokenizerConfigFile: fs.existsSync(cfgPath) ? cfgPath : null,
    };
  }

  getActiveModelId(): string | null {
    return modelIdentity(loadStoredMemorySettings(this.baseDir));
  }

  getFallbackReason(): string | null {
    return this.lastFallbackReason;
  }

  private emitStatus(): void {
    if (!this.onStatusChange) return;
    this.onStatusChange(this.getStatusSync());
  }

  getStatusSync(): EmbedderRuntimeStatus {
    const stored = loadStoredMemorySettings(this.baseDir);
    const activeModelId = modelIdentity(stored);
    if (stored.embedderMode === "fts-only") {
      return {
        mode: "fts-only",
        activeModelId: null,
        ready: false,
        runtimeAvailable: true,
        modelDownloaded: false,
        modelLoaded: false,
        dimensions: null,
        downloading: null,
        fallbackReason: null,
      };
    }

    if (stored.embedderMode === "local-onnx") {
      const files = this.localModelFiles(stored.localOnnx.modelId);
      const modelDownloaded = files.onnxFile !== null;
      const runtimeAvailable = this.runtimeAvailableCache ?? true;
      const ready = runtimeAvailable && modelDownloaded;
      const fallbackReason =
        this.lastFallbackReason ??
        (!runtimeAvailable
          ? "Local ONNX runtime binary is unavailable on this platform; using offline text search."
          : !modelDownloaded
            ? "Local embedding model is not downloaded yet; using offline text search until downloaded."
            : null);
      return {
        mode: "local-onnx",
        activeModelId,
        ready,
        runtimeAvailable,
        modelDownloaded,
        modelLoaded: this.loadedModelId === activeModelId,
        dimensions: this.loadedModelId === activeModelId ? this.loadedDimensions : null,
        downloading: this.downloading,
        fallbackReason,
      };
    }

    const configured = Boolean(stored.openaiCompatible.baseUrl && stored.openaiCompatible.model);
    return {
      mode: "openai-compatible",
      activeModelId,
      ready: configured,
      runtimeAvailable: true,
      modelDownloaded: configured,
      modelLoaded: configured,
      dimensions: stored.openaiCompatible.dimensions ?? this.loadedDimensions,
      downloading: null,
      fallbackReason:
        this.lastFallbackReason ??
        (!configured
          ? "OpenAI-compatible embedding endpoint URL and model are not configured; using offline text search."
          : null),
    };
  }

  async checkStatus(): Promise<EmbedderRuntimeStatus> {
    const stored = loadStoredMemorySettings(this.baseDir);
    if (stored.embedderMode === "local-onnx") {
      const res = await this.enqueueWorker(() =>
        this.sendWorker({ id: this.nextReqId++, type: "status" }),
      );
      if (res.ok && res.type === "status") {
        this.runtimeAvailableCache = res.runtimeAvailable;
        if (!res.runtimeAvailable) {
          this.lastFallbackReason = `Local ONNX runtime unavailable: ${res.error ?? "missing native binary"}`;
        } else if (this.lastFallbackReason?.startsWith("Local ONNX runtime unavailable")) {
          this.lastFallbackReason = null;
        }
      }
    }
    return this.getStatusSync();
  }

  private ensureWorker(): Worker {
    if (this.worker) return this.worker;
    const worker = new Worker(this.workerFile);
    worker.on("message", (msg: EmbedWorkerResponse) => {
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      clearTimeout(entry.timer);
      entry.resolve(msg);
    });
    worker.on("error", (err) => {
      const error = err instanceof Error ? err : new Error(String(err));
      for (const [, entry] of this.pending) {
        clearTimeout(entry.timer);
        entry.reject(error);
      }
      this.pending.clear();
      this.worker = null;
      this.loadedModelId = null;
    });
    worker.on("exit", () => {
      for (const [, entry] of this.pending) {
        clearTimeout(entry.timer);
        entry.reject(new Error("Memory embedder worker exited"));
      }
      this.pending.clear();
      this.worker = null;
      this.loadedModelId = null;
    });
    this.worker = worker;
    return worker;
  }

  private enqueueWorker<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.workerQueue ? this.workerQueue.then(operation) : operation();
    const finish = () => {
      if (this.workerQueue === tail) this.workerQueue = null;
    };
    const tail = result.then(finish, finish);
    this.workerQueue = tail;
    return result;
  }

  private sendWorker(req: EmbedWorkerRequest): Promise<EmbedWorkerResponse> {
    if (!this.worker && !fs.existsSync(this.workerFile)) {
      // Development / unit tests running directly on TypeScript without a built bundle.
      return handleEmbedWorkerRequest(req);
    }
    return new Promise((resolve, reject) => {
      const worker = this.ensureWorker();
      // Only an unload acknowledgement proves even a timed-out inference has drained.
      const timer =
        req.type === "unload"
          ? undefined
          : setTimeout(() => {
              this.pending.delete(req.id);
              reject(new Error("Memory embedder worker timed out"));
            }, WORKER_TIMEOUT_MS);
      this.pending.set(req.id, { resolve, reject, timer });
      worker.postMessage(req);
    });
  }

  private bumpIdleTimer(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    const stored = loadStoredMemorySettings(this.baseDir);
    if (stored.embedderMode !== "local-onnx" || stored.localOnnx.idleUnloadMs <= 0) return;
    this.idleTimer = setTimeout(() => {
      void this.unload().catch(() =>
        console.warn("[memory] Could not finish idle embedder unload"),
      );
    }, stored.localOnnx.idleUnloadMs);
    this.idleTimer.unref?.();
  }

  async unload(notify = true): Promise<void> {
    await this.enqueueWorker(async () => {
      if (this.idleTimer) {
        clearTimeout(this.idleTimer);
        this.idleTimer = null;
      }
      const worker = this.worker;
      const req = { id: this.nextReqId++, type: "unload" } as const;
      const result = worker ? await this.sendWorker(req) : await handleEmbedWorkerRequest(req);
      if (!result.ok) throw new Error(result.error);
      if (result.type !== "unload") throw new Error("Unexpected memory worker response");
      if (worker) await worker.terminate().catch(() => undefined);
      this.worker = null;
      this.loadedModelId = null;
      this.loadedDimensions = null;
      this.lastFallbackReason = null;
      if (notify) this.emitStatus();
    });
  }

  cancelDownload(): void {
    this.activeDownloadAbort?.abort();
  }

  async downloadLocalModel(signal?: AbortSignal): Promise<EmbedderRuntimeStatus> {
    const stored = loadStoredMemorySettings(this.baseDir);
    const modelId = stored.localOnnx.modelId;
    const baseUrl = stored.localOnnx.hfBaseUrl.replace(/\/+$/, "");
    const layout = yaatLayout(this.baseDir);
    const dir = this.localModelDir(modelId);
    ensurePrivateDir(dir, layout.root);
    ensurePrivateDir(path.join(dir, "onnx"), layout.root);

    const abort = new AbortController();
    this.activeDownloadAbort = abort;
    if (signal) {
      if (signal.aborted) abort.abort();
      else signal.addEventListener("abort", () => abort.abort(), { once: true });
    }

    const downloadFile = async (remoteRel: string, localRel: string, required: boolean) => {
      const target = path.join(dir, localRel);
      const part = `${target}.part`;
      const url = `${baseUrl}/${modelId}/resolve/main/${remoteRel}`;
      const res = await fetch(url, { signal: abort.signal, redirect: "follow" });
      if (!res.ok) {
        if (!required && res.status === 404) return false;
        throw new Error(`HTTP ${res.status} fetching ${remoteRel}`);
      }
      const totalHeader = res.headers.get("content-length");
      const totalBytes = totalHeader ? Number(totalHeader) : null;
      let downloadedBytes = 0;

      this.downloading = {
        active: true,
        file: remoteRel,
        downloadedBytes: 0,
        totalBytes: totalBytes && Number.isFinite(totalBytes) ? totalBytes : null,
        percent: totalBytes ? 0 : null,
      };
      this.emitStatus();

      const fd = fs.openSync(part, "w", PRIVATE_FILE_MODE);
      try {
        const reader = res.body?.getReader();
        if (!reader) {
          const buf = Buffer.from(await res.arrayBuffer());
          fs.writeSync(fd, buf);
          downloadedBytes = buf.byteLength;
        } else {
          let lastEmit = 0;
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value?.byteLength) {
              fs.writeSync(fd, value);
              downloadedBytes += value.byteLength;
              const now = Date.now();
              if (now - lastEmit >= 150) {
                lastEmit = now;
                this.downloading = {
                  active: true,
                  file: remoteRel,
                  downloadedBytes,
                  totalBytes: totalBytes && Number.isFinite(totalBytes) ? totalBytes : null,
                  percent:
                    totalBytes && totalBytes > 0
                      ? Math.min(100, Math.round((downloadedBytes / totalBytes) * 100))
                      : null,
                };
                this.emitStatus();
              }
            }
          }
        }
      } catch (err) {
        fs.closeSync(fd);
        fs.rmSync(part, { force: true });
        throw err;
      }
      fs.closeSync(fd);
      restrictPrivateFile(part, layout.root);
      fs.renameSync(part, target);
      this.downloading = {
        active: true,
        file: remoteRel,
        downloadedBytes,
        totalBytes: totalBytes && Number.isFinite(totalBytes) ? totalBytes : downloadedBytes,
        percent: 100,
      };
      this.emitStatus();
      return true;
    };

    try {
      await downloadFile("tokenizer.json", "tokenizer.json", true);
      await downloadFile("tokenizer_config.json", "tokenizer_config.json", false);
      const gotQuantized = await downloadFile(
        "onnx/model_quantized.onnx",
        path.join("onnx", "model_quantized.onnx"),
        false,
      );
      if (!gotQuantized) {
        await downloadFile("onnx/model.onnx", path.join("onnx", "model.onnx"), true);
      }
      this.lastFallbackReason = null;
    } catch (err) {
      this.lastFallbackReason = `Download failed: ${err instanceof Error ? err.message : String(err)}`;
      throw err;
    } finally {
      this.downloading = null;
      this.activeDownloadAbort = null;
      this.emitStatus();
    }
    return this.getStatusSync();
  }

  async embedTexts(
    texts: readonly string[],
    options?: {
      isQuery?: boolean;
      signal?: AbortSignal;
      usage?: MemoryUsageRecording;
      usageContext?: Partial<MemoryUsageContext>;
    },
  ): Promise<EmbedBatchResult | EmbeddingFailure | null> {
    if (options?.signal?.aborted || !texts.length) return null;
    const stored = loadStoredMemorySettings(this.baseDir);
    const activeModelId = modelIdentity(stored);
    if (!activeModelId || stored.embedderMode === "fts-only") {
      this.lastFallbackReason = null;
      return null;
    }

    if (stored.embedderMode === "local-onnx") {
      const files = this.localModelFiles(stored.localOnnx.modelId);
      const { onnxFile } = files;
      if (!onnxFile) {
        this.lastFallbackReason =
          "Local embedding model is not downloaded yet; using offline text search.";
        return null;
      }
      return this.enqueueWorker(async () => {
        if (options?.signal?.aborted) return null;
        const res = await this.sendWorker({
          id: this.nextReqId++,
          type: "embed",
          modelId: activeModelId,
          onnxFile,
          tokenizerFile: files.tokenizerFile,
          tokenizerConfigFile: files.tokenizerConfigFile,
          texts: [...texts],
          isQuery: options?.isQuery ?? false,
        });
        if (!res.ok) {
          if (options?.signal?.aborted) return null;
          this.lastFallbackReason = res.error;
          this.emitStatus();
          return null;
        }
        if (res.type !== "embed") return null;
        // Record native load state and idle cleanup even when the caller cancelled mid-inference.
        this.runtimeAvailableCache = true;
        this.loadedModelId = activeModelId;
        this.loadedDimensions = res.dimensions;
        this.lastFallbackReason = null;
        this.bumpIdleTimer();
        this.emitStatus();
        if (options?.signal?.aborted) return null;
        return {
          modelId: activeModelId,
          dimensions: res.dimensions,
          vectors: res.vectors,
        };
      });
    }

    // OpenAI-compatible HTTP endpoint (on-demand; degrades cleanly to FTS5 if unreachable).
    const endpoint = `${stored.openaiCompatible.baseUrl}/embeddings`;
    const apiKey = resolveOpenAiApiKey(stored);
    const body: Record<string, unknown> = {
      model: stored.openaiCompatible.model,
      input: texts,
    };
    if (stored.openaiCompatible.dimensions) {
      body.dimensions = stored.openaiCompatible.dimensions;
    }

    const deadline = AbortSignal.timeout(30_000);
    const signal = options?.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
    let failure = "request failed";
    let status: number | null = null;
    try {
      // Interactive recall queries fail fast instead of burning retry backoffs.
      const response = await postMemoryBatch(
        endpoint,
        apiKey,
        body,
        signal,
        options?.isQuery ? 0 : 2,
      );
      if (!response.ok) {
        status = response.status;
        failure = `HTTP ${status}`;
        throw new Error(failure);
      }
      failure = "invalid embeddings response";
      const payload = (await response.json()) as {
        model?: unknown;
        usage?: unknown;
        data?: Array<{ index?: number; embedding?: number[] }>;
      };
      // Record usage before vector validation because malformed embedding payloads are still paid calls.
      const usageRecording: MemoryUsageRecording | undefined =
        options?.usage ??
        (this.usageSink
          ? {
              sink: this.usageSink,
              context: {
                role: options?.isQuery ? "embed_query" : "embed_index",
                ...options?.usageContext,
              },
            }
          : undefined);
      const counts = usageRecording ? parseEmbeddingUsage(payload?.usage) : null;
      if (counts) {
        emitMemoryUsage(usageRecording, {
          baseUrl: stored.openaiCompatible.baseUrl,
          model:
            stored.openaiCompatible.model ||
            (typeof payload?.model === "string" ? payload.model : null),
          ...counts,
        });
      }
      signal.throwIfAborted();
      const data = payload.data;
      if (!Array.isArray(data) || data.length !== texts.length) throw new Error(failure);
      // Unindexed compatible responses may be ordered. Mixed, missing or
      // duplicate indices in an indexed response cannot identify a card.
      if (data.some((item) => item.index !== undefined)) {
        data.sort((a, b) => Number(a.index) - Number(b.index));
        if (data.some((item, index) => item.index !== index)) throw new Error(failure);
      }
      const knownDimensions =
        stored.openaiCompatible.dimensions ??
        (this.loadedModelId === activeModelId ? this.loadedDimensions : null) ??
        this.getStoredDimensions?.(activeModelId);
      const dimensions = knownDimensions ?? data[0].embedding?.length;
      if (!dimensions) throw new Error(failure);
      const vectors = data.map(({ embedding }) => {
        if (!Array.isArray(embedding)) throw new Error(failure);
        if (embedding.length !== dimensions) {
          if (knownDimensions && stored.openaiCompatible.dimensions === null)
            failure =
              "default embedding width changed; set dimensions explicitly and rebuild the index";
          throw new Error(failure);
        }
        if (!embedding.every((n) => Number.isFinite(n) && Number.isFinite(Math.fround(n))))
          throw new Error(failure);
        const vector = Float32Array.from(embedding);
        if (!vector.some((n) => n !== 0)) throw new Error(failure);
        return l2Normalize(vector);
      });
      if (this.getActiveModelId() !== activeModelId) return null;
      this.loadedModelId = activeModelId;
      this.loadedDimensions = dimensions;
      this.lastFallbackReason = null;
      this.emitStatus();
      return { modelId: activeModelId, dimensions, vectors };
    } catch {
      if (options?.signal?.aborted) return null;
      // Provider payloads and even fetch/JSON errors can echo authorization headers.
      const error = `Embedding request failed (${failure}); using offline text search.`;
      this.lastFallbackReason = error;
      this.emitStatus();
      return { error, status };
    }
  }

  async embedQuery(
    text: string,
    signal?: AbortSignal,
    usage?: MemoryUsageRecording,
  ): Promise<{ modelId: string; vector: Float32Array } | null> {
    const res = await this.embedTexts([text], { isQuery: true, signal, usage });
    if (!res || "error" in res || !res.vectors.length) return null;
    return { modelId: res.modelId, vector: res.vectors[0] };
  }

  async close(): Promise<void> {
    this.cancelDownload();
    await this.unload(false);
  }
}
