import * as fs from "node:fs";
import type {
  EmbedderMode,
  MemoryChannelBSettings,
  MemoryRetrievalSettings,
  MemorySettings,
  MemorySettingsPatch,
  MemorySleepSettings,
} from "../../../shared/memory";
import { writeAtomicJson } from "../storage/atomic-write";
import { ensurePrivateDir, restrictPrivateFile, yaatLayout } from "../storage/layout";

export const DEFAULT_LOCAL_ONNX_MODEL = "Xenova/multilingual-e5-small";
export const DEFAULT_HF_BASE_URL = "https://huggingface.co";
export const DEFAULT_API_KEY_ENV = "YAAT_MEMORY_EMBED_API_KEY";
export const DEFAULT_SLEEP_API_KEY_ENV = "YAAT_MEMORY_SLEEP_API_KEY";
export const DEFAULT_DISTILL_API_KEY_ENV = "YAAT_MEMORY_DISTILL_API_KEY";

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
  factRecencyHalfLifeDays: 365 * Math.LN2,
};

export const DEFAULT_SLEEP_SETTINGS: MemorySleepSettings = {
  enabled: false,
  cadenceHours: 24,
  behaviorCosineThreshold: 0.78,
  maxClusterSize: 20,
  synthesizer: {
    mode: "offline",
    baseUrl: "",
    model: "",
    hasApiKey: false,
    apiKeyEnv: DEFAULT_SLEEP_API_KEY_ENV,
  },
};

export const DEFAULT_CHANNEL_B_SETTINGS: MemoryChannelBSettings = {
  distiller: {
    mode: "offline",
    baseUrl: "",
    model: "",
    hasApiKey: false,
    apiKeyEnv: DEFAULT_DISTILL_API_KEY_ENV,
  },
};

export interface StoredMemorySettings {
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
  sleep: {
    enabled: boolean;
    cadenceHours: number;
    behaviorCosineThreshold: number;
    maxClusterSize: number;
    synthesizer: {
      mode: "offline" | "openai-compatible";
      baseUrl: string;
      model: string;
      apiKey: string;
      apiKeyEnv: string;
    };
  };
  channelB: {
    distiller: {
      mode: "offline" | "openai-compatible";
      baseUrl: string;
      model: string;
      apiKey: string;
      apiKeyEnv: string;
    };
  };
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
    sleep: {
      enabled: DEFAULT_SLEEP_SETTINGS.enabled,
      cadenceHours: DEFAULT_SLEEP_SETTINGS.cadenceHours,
      behaviorCosineThreshold: DEFAULT_SLEEP_SETTINGS.behaviorCosineThreshold,
      maxClusterSize: DEFAULT_SLEEP_SETTINGS.maxClusterSize,
      synthesizer: {
        mode: DEFAULT_SLEEP_SETTINGS.synthesizer.mode,
        baseUrl: "",
        model: "",
        apiKey: "",
        apiKeyEnv: DEFAULT_SLEEP_API_KEY_ENV,
      },
    },
    channelB: {
      distiller: {
        mode: DEFAULT_CHANNEL_B_SETTINGS.distiller.mode,
        baseUrl: "",
        model: "",
        apiKey: "",
        apiKeyEnv: DEFAULT_DISTILL_API_KEY_ENV,
      },
    },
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
  const sl =
    r.sleep && typeof r.sleep === "object" && !Array.isArray(r.sleep)
      ? (r.sleep as Record<string, unknown>)
      : {};
  const slSynth =
    sl.synthesizer && typeof sl.synthesizer === "object" && !Array.isArray(sl.synthesizer)
      ? (sl.synthesizer as Record<string, unknown>)
      : {};
  const cb =
    r.channelB && typeof r.channelB === "object" && !Array.isArray(r.channelB)
      ? (r.channelB as Record<string, unknown>)
      : {};
  const cbDist =
    cb.distiller && typeof cb.distiller === "object" && !Array.isArray(cb.distiller)
      ? (cb.distiller as Record<string, unknown>)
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
      factRecencyHalfLifeDays:
        typeof ret.factRecencyHalfLifeDays === "number" &&
        Number.isFinite(ret.factRecencyHalfLifeDays) &&
        ret.factRecencyHalfLifeDays > 0
          ? ret.factRecencyHalfLifeDays
          : def.retrieval.factRecencyHalfLifeDays,
      factRecencyMaxBoost: clamp(
        Number(ret.factRecencyMaxBoost),
        0,
        0.25,
        def.retrieval.factRecencyMaxBoost,
      ),
    },
    sleep: {
      enabled: typeof sl.enabled === "boolean" ? sl.enabled : def.sleep.enabled,
      cadenceHours: Math.round(clamp(Number(sl.cadenceHours), 1, 720, def.sleep.cadenceHours)),
      behaviorCosineThreshold: clamp(
        Number(sl.behaviorCosineThreshold),
        0.5,
        0.99,
        def.sleep.behaviorCosineThreshold,
      ),
      maxClusterSize: Math.round(clamp(Number(sl.maxClusterSize), 2, 50, def.sleep.maxClusterSize)),
      synthesizer: {
        mode: slSynth.mode === "openai-compatible" ? "openai-compatible" : "offline",
        baseUrl:
          typeof slSynth.baseUrl === "string" ? slSynth.baseUrl.trim().replace(/\/+$/, "") : "",
        model: typeof slSynth.model === "string" ? slSynth.model.trim() : "",
        apiKey: typeof slSynth.apiKey === "string" ? slSynth.apiKey : "",
        apiKeyEnv:
          typeof slSynth.apiKeyEnv === "string" && slSynth.apiKeyEnv.trim()
            ? slSynth.apiKeyEnv.trim()
            : def.sleep.synthesizer.apiKeyEnv,
      },
    },
    channelB: {
      distiller: {
        mode: cbDist.mode === "openai-compatible" ? "openai-compatible" : "offline",
        baseUrl:
          typeof cbDist.baseUrl === "string" ? cbDist.baseUrl.trim().replace(/\/+$/, "") : "",
        model: typeof cbDist.model === "string" ? cbDist.model.trim() : "",
        apiKey: typeof cbDist.apiKey === "string" ? cbDist.apiKey : "",
        apiKeyEnv:
          typeof cbDist.apiKeyEnv === "string" && cbDist.apiKeyEnv.trim()
            ? cbDist.apiKeyEnv.trim()
            : def.channelB.distiller.apiKeyEnv,
      },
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
  const sleepEnvKey = stored.sleep.synthesizer.apiKeyEnv
    ? process.env[stored.sleep.synthesizer.apiKeyEnv]
    : undefined;
  const distillEnvKey = stored.channelB.distiller.apiKeyEnv
    ? process.env[stored.channelB.distiller.apiKeyEnv]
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
    sleep: {
      enabled: stored.sleep.enabled,
      cadenceHours: stored.sleep.cadenceHours,
      behaviorCosineThreshold: stored.sleep.behaviorCosineThreshold,
      maxClusterSize: stored.sleep.maxClusterSize,
      synthesizer: {
        mode: stored.sleep.synthesizer.mode,
        baseUrl: stored.sleep.synthesizer.baseUrl,
        model: stored.sleep.synthesizer.model,
        hasApiKey: Boolean(stored.sleep.synthesizer.apiKey || sleepEnvKey?.trim()),
        apiKeyEnv: stored.sleep.synthesizer.apiKeyEnv,
      },
    },
    channelB: {
      distiller: {
        mode: stored.channelB.distiller.mode,
        baseUrl: stored.channelB.distiller.baseUrl,
        model: stored.channelB.distiller.model,
        hasApiKey: Boolean(stored.channelB.distiller.apiKey || distillEnvKey?.trim()),
        apiKeyEnv: stored.channelB.distiller.apiKeyEnv,
      },
    },
  };
}

export function resolveOpenAiApiKey(stored: StoredMemorySettings): string | null {
  if (stored.openaiCompatible.apiKey.trim()) return stored.openaiCompatible.apiKey.trim();
  const envName = stored.openaiCompatible.apiKeyEnv.trim();
  if (!envName) return null;
  const fromEnv = process.env[envName]?.trim();
  return fromEnv || null;
}

export function resolveSleepSynthesizerApiKey(stored: StoredMemorySettings): string | null {
  if (stored.sleep.synthesizer.apiKey.trim()) return stored.sleep.synthesizer.apiKey.trim();
  const envName = stored.sleep.synthesizer.apiKeyEnv.trim();
  if (!envName) return null;
  const fromEnv = process.env[envName]?.trim();
  return fromEnv || null;
}

export function resolveChannelBDistillerApiKey(stored: StoredMemorySettings): string | null {
  if (stored.channelB.distiller.apiKey.trim()) return stored.channelB.distiller.apiKey.trim();
  const envName = stored.channelB.distiller.apiKeyEnv.trim();
  if (!envName) return null;
  const fromEnv = process.env[envName]?.trim();
  return fromEnv || null;
}

export function loadMemorySettings(
  baseDir: string,
  overrides?: Partial<MemoryRetrievalSettings>,
): MemorySettings {
  const stored = loadStoredMemorySettings(baseDir);
  if (overrides) Object.assign(stored.retrieval, overrides);
  return toPublicMemorySettings(stored);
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
    sleep: {
      ...current.sleep,
      ...(patch.sleep ?? {}),
      synthesizer: {
        ...current.sleep.synthesizer,
        ...(patch.sleep?.synthesizer ?? {}),
        apiKey:
          patch.sleep?.synthesizer?.apiKey !== undefined
            ? patch.sleep.synthesizer.apiKey
            : current.sleep.synthesizer.apiKey,
      },
    },
    channelB: {
      ...current.channelB,
      distiller: {
        ...current.channelB.distiller,
        ...(patch.channelB?.distiller ?? {}),
        apiKey:
          patch.channelB?.distiller?.apiKey !== undefined
            ? patch.channelB.distiller.apiKey
            : current.channelB.distiller.apiKey,
      },
    },
  });

  const layout = yaatLayout(baseDir);
  ensurePrivateDir(layout.stateDir, layout.root);
  writeAtomicJson(layout.memorySettingsFile, merged);
  restrictPrivateFile(layout.memorySettingsFile, layout.root);
  return toPublicMemorySettings(merged);
}
