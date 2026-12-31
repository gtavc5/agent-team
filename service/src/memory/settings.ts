import * as fs from "node:fs";
import type {
  EmbedderMode,
  MemoryRetrievalSettings,
  MemorySettings,
  MemorySettingsPatch,
} from "../../../shared/memory";
import { writeAtomicJson } from "../storage/atomic-write";
import { ensurePrivateDir, restrictPrivateFile, yaatLayout } from "../storage/layout";

export const DEFAULT_LOCAL_ONNX_MODEL = "Xenova/multilingual-e5-small";
export const DEFAULT_HF_BASE_URL = "https://huggingface.co";
export const DEFAULT_API_KEY_ENV = "YAAT_MEMORY_EMBED_API_KEY";

export const DEFAULT_RETRIEVAL_SETTINGS: MemoryRetrievalSettings = {
  maxCards: 6,
  budgetChars: 2400,
  minScoreHybrid: 0.3,
  minScoreFts: 0.08,
  layout: "split",
  vectorWeight: 0.72,
  ftsWeight: 0.28,
  mmrLambda: 0.78,
  factRecencyMaxBoost: 0.06,
};

interface StoredMemorySettings {
  embedderMode: EmbedderMode;
  localOnnx: {
    modelId: string;
    hfBaseUrl: string;
    idleUnloadMs: number;
  };
  openaiCompatible: {
    baseUrl: string;
    model: string;
    apiKey: string;
    apiKeyEnv: string;
    dimensions: number | null;
  };
  retrieval: MemoryRetrievalSettings;
}

function clamp(n: number, min: number, max: number, fallback: number): number {
  if (typeof n !== "number" || !Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function isEmbedderMode(value: unknown): value is EmbedderMode {
  return value === "local-onnx" || value === "openai-compatible" || value === "fts-only";
}

function defaultStored(): StoredMemorySettings {
  return {
    embedderMode: "local-onnx",
    localOnnx: {
      modelId: DEFAULT_LOCAL_ONNX_MODEL,
      hfBaseUrl: process.env.HF_ENDPOINT?.trim() || DEFAULT_HF_BASE_URL,
      idleUnloadMs: 10 * 60 * 1000,
    },
    openaiCompatible: {
      baseUrl: "",
      model: "",
      apiKey: "",
      apiKeyEnv: DEFAULT_API_KEY_ENV,
      dimensions: null,
    },
    retrieval: { ...DEFAULT_RETRIEVAL_SETTINGS },
  };
}

function normalizeStored(raw: unknown): StoredMemorySettings {
  const def = defaultStored();
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return def;
  const r = raw as Record<string, unknown>;
  const lo =
    r.localOnnx && typeof r.localOnnx === "object" && !Array.isArray(r.localOnnx)
      ? (r.localOnnx as Record<string, unknown>)
      : {};
  const oa =
    r.openaiCompatible &&
    typeof r.openaiCompatible === "object" &&
    !Array.isArray(r.openaiCompatible)
      ? (r.openaiCompatible as Record<string, unknown>)
      : {};
  const ret =
    r.retrieval && typeof r.retrieval === "object" && !Array.isArray(r.retrieval)
      ? (r.retrieval as Record<string, unknown>)
      : {};

  const dims =
    typeof oa.dimensions === "number" && Number.isInteger(oa.dimensions) && oa.dimensions > 0
      ? oa.dimensions
      : null;

  return {
    embedderMode: isEmbedderMode(r.embedderMode) ? r.embedderMode : def.embedderMode,
    localOnnx: {
      modelId:
        typeof lo.modelId === "string" && lo.modelId.trim()
          ? lo.modelId.trim()
          : def.localOnnx.modelId,
      hfBaseUrl:
        typeof lo.hfBaseUrl === "string" && lo.hfBaseUrl.trim()
          ? lo.hfBaseUrl.trim().replace(/\/+$/, "")
          : def.localOnnx.hfBaseUrl,
      idleUnloadMs: Math.round(
        clamp(Number(lo.idleUnloadMs), 30_000, 24 * 60 * 60 * 1000, def.localOnnx.idleUnloadMs),
      ),
    },
    openaiCompatible: {
      baseUrl: typeof oa.baseUrl === "string" ? oa.baseUrl.trim().replace(/\/+$/, "") : "",
      model: typeof oa.model === "string" ? oa.model.trim() : "",
      apiKey: typeof oa.apiKey === "string" ? oa.apiKey : "",
      apiKeyEnv:
        typeof oa.apiKeyEnv === "string" && oa.apiKeyEnv.trim()
          ? oa.apiKeyEnv.trim()
          : def.openaiCompatible.apiKeyEnv,
      dimensions: dims,
    },
    retrieval: {
      layout:
        ret.layout === "off" || ret.layout === "prefix" || ret.layout === "tail"
          ? ret.layout
          : "split",
      maxCards: Math.round(clamp(Number(ret.maxCards), 1, 30, def.retrieval.maxCards)),
      budgetChars: Math.round(
        clamp(Number(ret.budgetChars), 200, 32_000, def.retrieval.budgetChars),
      ),
      minScoreHybrid: clamp(Number(ret.minScoreHybrid), 0, 1, def.retrieval.minScoreHybrid),
      minScoreFts: clamp(Number(ret.minScoreFts), 0, 1, def.retrieval.minScoreFts),
      vectorWeight: clamp(Number(ret.vectorWeight), 0, 1, def.retrieval.vectorWeight),
      ftsWeight: clamp(Number(ret.ftsWeight), 0, 1, def.retrieval.ftsWeight),
      mmrLambda: clamp(Number(ret.mmrLambda), 0, 1, def.retrieval.mmrLambda),
      factRecencyMaxBoost: clamp(
        Number(ret.factRecencyMaxBoost),
        0,
        0.25,
        def.retrieval.factRecencyMaxBoost,
      ),
    },
  };
}

export function loadStoredMemorySettings(baseDir: string): StoredMemorySettings {
  const layout = yaatLayout(baseDir);
  try {
    if (!fs.existsSync(layout.memorySettingsFile)) return defaultStored();
    const text = fs.readFileSync(layout.memorySettingsFile, "utf8");
    return normalizeStored(JSON.parse(text));
  } catch {
    return defaultStored();
  }
}

export function toPublicMemorySettings(stored: StoredMemorySettings): MemorySettings {
  const envKey = stored.openaiCompatible.apiKeyEnv
    ? process.env[stored.openaiCompatible.apiKeyEnv]
    : undefined;
  return {
    embedderMode: stored.embedderMode,
    localOnnx: { ...stored.localOnnx },
    openaiCompatible: {
      baseUrl: stored.openaiCompatible.baseUrl,
      model: stored.openaiCompatible.model,
      hasApiKey: Boolean(stored.openaiCompatible.apiKey || envKey?.trim()),
      apiKeyEnv: stored.openaiCompatible.apiKeyEnv,
      dimensions: stored.openaiCompatible.dimensions,
    },
    retrieval: { ...stored.retrieval },
  };
}

export function resolveOpenAiApiKey(stored: StoredMemorySettings): string | null {
  if (stored.openaiCompatible.apiKey.trim()) return stored.openaiCompatible.apiKey.trim();
  const envName = stored.openaiCompatible.apiKeyEnv.trim();
  if (!envName) return null;
  const fromEnv = process.env[envName]?.trim();
  return fromEnv || null;
}

export function loadMemorySettings(baseDir: string): MemorySettings {
  return toPublicMemorySettings(loadStoredMemorySettings(baseDir));
}

export function saveMemorySettings(baseDir: string, patch: MemorySettingsPatch): MemorySettings {
  const current = loadStoredMemorySettings(baseDir);
  const merged = normalizeStored({
    embedderMode: patch.embedderMode ?? current.embedderMode,
    localOnnx: {
      ...current.localOnnx,
      ...(patch.localOnnx ?? {}),
    },
    openaiCompatible: {
      ...current.openaiCompatible,
      ...(patch.openaiCompatible ?? {}),
      apiKey:
        patch.openaiCompatible?.apiKey !== undefined
          ? patch.openaiCompatible.apiKey
          : current.openaiCompatible.apiKey,
    },
    retrieval: {
      ...current.retrieval,
      ...(patch.retrieval ?? {}),
    },
  });

  const layout = yaatLayout(baseDir);
  ensurePrivateDir(layout.stateDir, layout.root);
  writeAtomicJson(layout.memorySettingsFile, merged);
  restrictPrivateFile(layout.memorySettingsFile, layout.root);
  return toPublicMemorySettings(merged);
}
