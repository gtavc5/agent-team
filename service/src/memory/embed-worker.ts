import * as fs from "node:fs";
import { parentPort } from "node:worker_threads";
import { Tokenizer } from "@huggingface/tokenizers";

type OrtModule = typeof import("onnxruntime-node");
type OrtSession = import("onnxruntime-node").InferenceSession;

export type EmbedWorkerRequest =
  | { id: number; type: "status" }
  | {
      id: number;
      type: "load";
      modelId: string;
      onnxFile: string;
      tokenizerFile: string | null;
      tokenizerConfigFile: string | null;
      maxLength?: number;
    }
  | {
      id: number;
      type: "embed";
      modelId: string;
      onnxFile: string;
      tokenizerFile: string | null;
      tokenizerConfigFile: string | null;
      texts: string[];
      isQuery?: boolean;
      maxLength?: number;
    }
  | { id: number; type: "unload" };

export type EmbedWorkerResponse =
  | {
      id: number;
      ok: true;
      type: "status";
      runtimeAvailable: boolean;
      loaded: boolean;
      modelId: string | null;
      dimensions: number | null;
      error: string | null;
    }
  | { id: number; ok: true; type: "load"; modelId: string; dimensions: number | null }
  | {
      id: number;
      ok: true;
      type: "embed";
      modelId: string;
      dimensions: number;
      vectors: Float32Array[];
    }
  | { id: number; ok: true; type: "unload" }
  | { id: number; ok: false; error: string };

let ortCache: { loaded: true; mod: OrtModule } | { loaded: false; error: string } | null = null;

function loadOrt(): { loaded: true; mod: OrtModule } | { loaded: false; error: string } {
  if (ortCache) return ortCache;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require("onnxruntime-node") as OrtModule;
    ortCache = { loaded: true, mod };
    return ortCache;
  } catch (err) {
    ortCache = {
      loaded: false,
      error: err instanceof Error ? err.message : String(err),
    };
    return ortCache;
  }
}

interface LoadedModel {
  modelId: string;
  onnxFile: string;
  tokenizer: Tokenizer | null;
  session: OrtSession;
  dimensions: number | null;
  maxLength: number;
}

let active: LoadedModel | null = null;

async function unloadModel(): Promise<void> {
  if (!active) return;
  const session = active.session;
  active = null;
  try {
    await session.release();
  } catch {
    // Ignore release errors on shutdown.
  }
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

function fallbackEncode(
  text: string,
  maxLength: number,
): { ids: number[]; attentionMask: number[]; tokenTypeIds: number[] } {
  const bytes = Buffer.from(text, "utf8");
  const len = Math.max(1, Math.min(maxLength, bytes.length));
  const ids = new Array<number>(len);
  const attentionMask = new Array<number>(len);
  const tokenTypeIds = new Array<number>(len);
  for (let i = 0; i < len; i++) {
    ids[i] = i < bytes.length ? bytes[i] + 1 : 0;
    attentionMask[i] = 1;
    tokenTypeIds[i] = 0;
  }
  return { ids, attentionMask, tokenTypeIds };
}

function applyModelPrefix(modelId: string, text: string, isQuery: boolean): string {
  const lower = modelId.toLowerCase();
  if (lower.includes("e5-")) {
    return `${isQuery ? "query: " : "passage: "}${text}`;
  }
  return text;
}

async function ensureLoaded(req: {
  modelId: string;
  onnxFile: string;
  tokenizerFile: string | null;
  tokenizerConfigFile: string | null;
  maxLength?: number;
}): Promise<LoadedModel> {
  if (active && active.modelId === req.modelId && active.onnxFile === req.onnxFile) {
    return active;
  }
  await unloadModel();
  const ort = loadOrt();
  if (!ort.loaded) {
    throw new Error(`onnxruntime-node unavailable: ${ort.error}`);
  }
  if (!fs.existsSync(req.onnxFile)) {
    throw new Error(`ONNX model file not found: ${req.onnxFile}`);
  }

  let tokenizer: Tokenizer | null = null;
  if (req.tokenizerFile && fs.existsSync(req.tokenizerFile)) {
    const tokJson = JSON.parse(fs.readFileSync(req.tokenizerFile, "utf8")) as Record<
      string,
      unknown
    >;
    const tokCfg =
      req.tokenizerConfigFile && fs.existsSync(req.tokenizerConfigFile)
        ? (JSON.parse(fs.readFileSync(req.tokenizerConfigFile, "utf8")) as Record<string, unknown>)
        : {};
    tokenizer = new Tokenizer(tokJson, tokCfg);
  }

  const session = await ort.mod.InferenceSession.create(req.onnxFile, {
    executionProviders: ["cpu"],
    graphOptimizationLevel: "all",
    intraOpNumThreads: 2,
    interOpNumThreads: 1,
  });

  active = {
    modelId: req.modelId,
    onnxFile: req.onnxFile,
    tokenizer,
    session,
    dimensions: null,
    maxLength: req.maxLength ?? 512,
  };
  return active;
}

async function runEmbed(
  model: LoadedModel,
  texts: readonly string[],
  isQuery: boolean,
): Promise<{ dimensions: number; vectors: Float32Array[] }> {
  const ort = loadOrt();
  if (!ort.loaded) throw new Error(`onnxruntime-node unavailable: ${ort.error}`);
  if (!texts.length) return { dimensions: model.dimensions ?? 0, vectors: [] };

  const encoded = texts.map((raw) => {
    const text = applyModelPrefix(model.modelId, raw, isQuery);
    if (model.tokenizer) {
      const enc = model.tokenizer.encode(text, {
        add_special_tokens: true,
        truncation: true,
        max_length: model.maxLength,
        return_token_type_ids: true,
      });
      return {
        ids: enc.ids,
        attentionMask: enc.attention_mask,
        tokenTypeIds: enc.token_type_ids ?? new Array<number>(enc.ids.length).fill(0),
      };
    }
    return fallbackEncode(text, model.maxLength);
  });

  const batchSize = encoded.length;
  const maxSeq = Math.max(1, ...encoded.map((e) => e.ids.length));

  const inputIdsData = new BigInt64Array(batchSize * maxSeq);
  const attentionData = new BigInt64Array(batchSize * maxSeq);
  const tokenTypeData = new BigInt64Array(batchSize * maxSeq);

  for (let b = 0; b < batchSize; b++) {
    const item = encoded[b];
    const rowOff = b * maxSeq;
    for (let s = 0; s < item.ids.length; s++) {
      inputIdsData[rowOff + s] = BigInt(item.ids[s]);
      attentionData[rowOff + s] = BigInt(item.attentionMask[s] ?? 1);
      tokenTypeData[rowOff + s] = BigInt(item.tokenTypeIds[s] ?? 0);
    }
  }

  const feeds: Record<string, import("onnxruntime-node").Tensor> = {};
  const inputNames = model.session.inputNames;
  const rawMeta: unknown = (model.session as unknown as { inputMetadata?: unknown }).inputMetadata;
  const expectedTypeOf = (name: string): string | undefined => {
    if (!rawMeta || typeof rawMeta !== "object") return undefined;
    if (Array.isArray(rawMeta)) {
      for (const entry of rawMeta as ReadonlyArray<unknown>) {
        if (entry && typeof entry === "object" && "name" in entry && entry.name === name) {
          const t = "type" in entry ? entry.type : undefined;
          return typeof t === "string" ? t : undefined;
        }
      }
      return undefined;
    }
    const entry = (rawMeta as Record<string, unknown>)[name];
    if (entry && typeof entry === "object" && "type" in entry) {
      return typeof entry.type === "string" ? entry.type : undefined;
    }
    return undefined;
  };

  for (const name of inputNames) {
    const expectedType = expectedTypeOf(name);
    if (name === "input_ids" || inputNames.length === 1) {
      if (expectedType === "float32" || expectedType === "tensor(float)") {
        const floatData = new Float32Array(batchSize * maxSeq);
        for (let i = 0; i < inputIdsData.length; i++) floatData[i] = Number(inputIdsData[i]);
        feeds[name] = new ort.mod.Tensor("float32", floatData, [batchSize, maxSeq]);
      } else {
        feeds[name] = new ort.mod.Tensor("int64", inputIdsData, [batchSize, maxSeq]);
      }
    } else if (name === "attention_mask") {
      feeds[name] = new ort.mod.Tensor("int64", attentionData, [batchSize, maxSeq]);
    } else if (name === "token_type_ids") {
      feeds[name] = new ort.mod.Tensor("int64", tokenTypeData, [batchSize, maxSeq]);
    }
  }

  const outputs = await model.session.run(feeds);
  const outName =
    model.session.outputNames.find((n) => n === "sentence_embedding") ??
    model.session.outputNames.find((n) => n === "last_hidden_state") ??
    model.session.outputNames[0];
  const outTensor = outputs[outName];
  if (!outTensor) throw new Error("ONNX model returned no output tensor");

  const dims = outTensor.dims;
  if (dims[0] !== batchSize) throw new Error("ONNX output batch does not match the input count");
  const raw = outTensor.data as Float32Array;
  const vectors: Float32Array[] = [];
  let hiddenDim = 0;

  if (dims.length === 3) {
    const seqLen = Number(dims[1]);
    hiddenDim = Number(dims[2]);
    for (let b = 0; b < batchSize; b++) {
      const pooled = new Float32Array(hiddenDim);
      let weightSum = 0;
      const maskOff = b * maxSeq;
      for (let s = 0; s < seqLen; s++) {
        const w = s < maxSeq ? Number(attentionData[maskOff + s]) : 0;
        if (w <= 0) continue;
        weightSum += w;
        const base = (b * seqLen + s) * hiddenDim;
        for (let d = 0; d < hiddenDim; d++) {
          pooled[d] += raw[base + d] * w;
        }
      }
      if (weightSum > 0) {
        const inv = 1 / weightSum;
        for (let d = 0; d < hiddenDim; d++) pooled[d] *= inv;
      }
      vectors.push(l2Normalize(pooled));
    }
  } else if (dims.length === 2) {
    hiddenDim = Number(dims[1]);
    for (let b = 0; b < batchSize; b++) {
      const vec = new Float32Array(hiddenDim);
      const base = b * hiddenDim;
      for (let d = 0; d < hiddenDim; d++) vec[d] = raw[base + d];
      vectors.push(l2Normalize(vec));
    }
  } else {
    throw new Error(`Unsupported ONNX output rank: [${dims.join(", ")}]`);
  }

  if (vectors.some((v) => !v.every(Number.isFinite) || !v.some((n) => n !== 0)))
    throw new Error("ONNX returned an invalid embedding");
  model.dimensions = hiddenDim;
  return { dimensions: hiddenDim, vectors };
}

let modelQueue: Promise<void> = Promise.resolve();

export function handleEmbedWorkerRequest(req: EmbedWorkerRequest): Promise<EmbedWorkerResponse> {
  // The inline fallback shares the same native session across all callers.
  const result = modelQueue.then(() => runRequest(req));
  modelQueue = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

async function runRequest(req: EmbedWorkerRequest): Promise<EmbedWorkerResponse> {
  try {
    if (req.type === "status") {
      const ort = loadOrt();
      return {
        id: req.id,
        ok: true,
        type: "status",
        runtimeAvailable: ort.loaded,
        loaded: active !== null,
        modelId: active?.modelId ?? null,
        dimensions: active?.dimensions ?? null,
        error: ort.loaded ? null : ort.error,
      };
    }
    if (req.type === "unload") {
      await unloadModel();
      return { id: req.id, ok: true, type: "unload" };
    }
    if (req.type === "load") {
      const loaded = await ensureLoaded(req);
      return {
        id: req.id,
        ok: true,
        type: "load",
        modelId: loaded.modelId,
        dimensions: loaded.dimensions,
      };
    }
    const loaded = await ensureLoaded(req);
    const { dimensions, vectors } = await runEmbed(loaded, req.texts, Boolean(req.isQuery));
    return {
      id: req.id,
      ok: true,
      type: "embed",
      modelId: loaded.modelId,
      dimensions,
      vectors,
    };
  } catch (err) {
    return {
      id: req.id,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

if (parentPort) {
  const port = parentPort;
  let requestQueue: Promise<void> = Promise.resolve();
  port.on("message", (msg: EmbedWorkerRequest) => {
    requestQueue = requestQueue.then(async () => {
      port.postMessage(await handleEmbedWorkerRequest(msg));
    });
  });
}
