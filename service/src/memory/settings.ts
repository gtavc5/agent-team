import { z } from "zod";
import type {
  MemoryConnectionPatch,
  MemoryConnectionSettings,
  MemoryModelSettings,
  MemoryRetrievalSettings,
  MemoryRolePatch,
  MemorySettings,
  MemorySettingsPatch,
  MemoryTarget,
} from "../../../shared/memory";
import { readJson, writeAtomicJson } from "../storage/atomic-write";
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

type Connection = Required<MemoryConnectionPatch>;
type Model = Connection & Pick<MemoryModelSettings, "connection" | "model">;
type Role = Model & Pick<MemoryTarget, "mode">;

export interface StoredMemorySettings {
  embedderMode: MemorySettings["embedderMode"];
  localOnnx: MemorySettings["localOnnx"];
  shared: Connection;
  openaiCompatible: Model & { dimensions: number | null };
  retrieval: MemoryRetrievalSettings;
  sleep: Omit<MemorySettings["sleep"], "synthesizer"> & { synthesizer: Role };
  channelB: { distiller: Role };
  extract: Role & { source: "settings" | "environment" | "default" };
}

// The same wire fields are accepted on disk. Validate before merging: a broken file
// must never turn into defaults and then be overwritten by an unrelated PATCH.
const connectionSchema = z
  .strictObject({
    baseUrl: z.string(),
    apiKey: z.string(),
    apiKeyEnv: z.string(),
  })
  .partial();
const modelSchema = connectionSchema.extend({
  connection: z.enum(["shared", "custom"]).optional(),
  model: z.string().optional(),
});
const roleSchema = modelSchema.extend({
  mode: z.enum(["offline", "openai-compatible"]).optional(),
});
function bounded(min: number, max: number, integer = false) {
  return z
    .number()
    .transform((value) => Math.min(max, Math.max(min, integer ? Math.round(value) : value)));
}
const settingsSchema = z
  .strictObject({
    embedderMode: z.enum(["fts-only", "local-onnx", "openai-compatible"]),
    localOnnx: z
      .strictObject({
        modelId: z.string(),
        hfBaseUrl: z.string(),
        idleUnloadMs: bounded(30_000, 86_400_000, true),
      })
      .partial(),
    shared: connectionSchema,
    openaiCompatible: modelSchema.extend({ dimensions: z.int().positive().nullable().optional() }),
    retrieval: z
      .strictObject({
        layout: z.enum(["split", "prefix", "tail", "off"]),
        maxCards: bounded(1, 30, true),
        budgetChars: bounded(200, 32_000, true),
        minScoreHybrid: bounded(0, 1),
        minScoreFts: bounded(0, 1),
        vectorWeight: bounded(0, 1),
        ftsWeight: bounded(0, 1),
        mmrLambda: bounded(0, 1),
        factRecencyMaxBoost: bounded(0, 0.25),
        factRecencyHalfLifeDays: z.number().positive(),
      })
      .partial(),
    sleep: z
      .strictObject({
        enabled: z.boolean(),
        cadenceHours: bounded(1, 720, true),
        behaviorCosineThreshold: bounded(0.5, 0.99),
        maxClusterSize: bounded(2, 50, true),
        synthesizer: roleSchema,
      })
      .partial(),
    channelB: z.strictObject({ distiller: roleSchema.optional() }),
    extract: roleSchema,
  })
  .partial();

function parseEndpoint(value: string): string | null {
  const baseUrl = value.trim().replace(/\/+$/, "");
  if (!baseUrl) return "";
  const url = URL.parse(baseUrl);
  if (
    !url ||
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    /[?#]/.test(baseUrl)
  )
    return null;
  return baseUrl;
}

function endpoint(value: string): string {
  const baseUrl = parseEndpoint(value);
  if (baseUrl === null)
    throw new RangeError("Use an HTTP(S) base URL without credentials, query or fragment.");
  return baseUrl;
}

const blank: Connection = { baseUrl: "", apiKey: "", apiKeyEnv: "" };

function changedOrigin(current: Connection, baseUrl: string) {
  return !!current.baseUrl && URL.parse(baseUrl)?.origin !== new URL(current.baseUrl).origin;
}

function checkDestination(current: Connection, next: Connection) {
  if (
    changedOrigin(current, next.baseUrl) &&
    ((next.apiKey && next.apiKey === current.apiKey) ||
      (next.apiKeyEnv && next.apiKeyEnv === current.apiKeyEnv))
  ) {
    throw new RangeError(
      "Destination changed. Replace or clear the saved API key and environment variable.",
    );
  }
}

function connection(current: Connection, patch: MemoryConnectionPatch = {}): Connection {
  const baseUrl = endpoint(patch.baseUrl ?? current.baseUrl);
  const apiKey = (patch.apiKey ?? current.apiKey).trim();
  const apiKeyEnv = (
    patch.apiKeyEnv ?? (changedOrigin(current, baseUrl) ? "" : current.apiKeyEnv)
  ).trim();
  const next = { baseUrl, apiKey, apiKeyEnv };
  checkDestination(current, next);
  return next;
}

function modelSettings(
  shared: Connection,
  current: Model | undefined,
  patch: MemoryRolePatch = {},
  legacyEnv = "",
): Model {
  const explicit =
    patch.baseUrl !== undefined || patch.apiKey !== undefined || patch.apiKeyEnv !== undefined;
  const model = (patch.model ?? current?.model ?? "").trim();
  // Older saves included an empty endpoint and default env name for every role.
  // Only configured roles have a custom connection to migrate.
  const legacy = !current && !patch.connection && legacyEnv;
  const custom = legacy
    ? !!(
        patch.baseUrl ||
        patch.apiKey ||
        (patch.apiKeyEnv && patch.apiKeyEnv !== legacyEnv) ||
        model ||
        patch.mode === "openai-compatible"
      )
    : explicit;
  const kind = patch.connection ?? (custom ? "custom" : (current?.connection ?? "shared"));
  if (kind === "shared") {
    if (explicit && !legacy) throw new RangeError("Edit shared connection fields separately.");
    return { ...shared, model, connection: kind };
  }
  // Never start a custom override from effective shared credentials.
  const previous = current?.connection === "custom" ? current : blank;
  const next = connection(previous, patch);
  if (current?.connection === "shared") checkDestination(current, next);
  if (legacy && !next.apiKeyEnv) next.apiKeyEnv = legacyEnv;
  return { ...next, model, connection: kind };
}

function environmentExtract(url: string, model: string): StoredMemorySettings["extract"] {
  // Keep the opt-in visible for an explicit opt-out, but never carry an invalid
  // URL or its credential binding into a replacement destination.
  const baseUrl = parseEndpoint(url) ?? "";
  return {
    source: "environment",
    connection: "custom",
    mode: "openai-compatible",
    model,
    baseUrl,
    apiKey: "",
    apiKeyEnv: baseUrl ? "YAAT_MEMORY_EXTRACT_API_KEY" : "",
  };
}

function extractError(extract: StoredMemorySettings["extract"]) {
  if (extract.mode === "offline" || (extract.baseUrl && extract.model)) return null;
  return extract.source === "environment"
    ? "Invalid YAAT_MEMORY_EXTRACT_BASE_URL. Use an HTTP(S) URL without credentials, query or fragment."
    : "Extraction endpoint or model is missing.";
}

function merge(patch: MemorySettingsPatch, current?: StoredMemorySettings): StoredMemorySettings {
  const shared = connection(current?.shared ?? blank, patch.shared);
  const local = patch.localOnnx;
  const sleep = patch.sleep;
  const role = (old?: Role, change?: MemoryRolePatch, legacyEnv?: string): Role => ({
    ...modelSettings(shared, old, change, legacyEnv),
    mode: change?.mode ?? old?.mode ?? "offline",
  });
  // Absence (including after unrelated saves) keeps the environment opt-in live.
  const explicitExtract = patch.extract !== undefined || current?.extract.source === "settings";
  const envUrl = process.env.YAAT_MEMORY_EXTRACT_BASE_URL?.trim();
  const envModel = process.env.YAAT_MEMORY_EXTRACT_MODEL?.trim();
  const extract: StoredMemorySettings["extract"] =
    !explicitExtract && envUrl && envModel
      ? environmentExtract(envUrl, envModel)
      : {
          ...role(
            // A model-only edit keeps the displayed environment target and the
            // variable name (not its value). Opting out retires that fallback.
            current?.extract.source === "environment" && patch.extract?.mode === "offline"
              ? undefined
              : current?.extract,
            patch.extract,
          ),
          source: explicitExtract ? "settings" : "default",
        };
  if (current?.extract.source === "environment" && extract.connection === "custom")
    checkDestination(current.extract, extract);
  return {
    embedderMode: patch.embedderMode ?? current?.embedderMode ?? "local-onnx",
    localOnnx: {
      modelId: (local?.modelId ?? current?.localOnnx.modelId)?.trim() || DEFAULT_LOCAL_ONNX_MODEL,
      hfBaseUrl: endpoint(
        (local?.hfBaseUrl ?? current?.localOnnx.hfBaseUrl)?.trim() ||
          process.env.HF_ENDPOINT?.trim() ||
          DEFAULT_HF_BASE_URL,
      ),
      idleUnloadMs: local?.idleUnloadMs ?? current?.localOnnx.idleUnloadMs ?? 600_000,
    },
    shared,
    openaiCompatible: {
      ...modelSettings(
        shared,
        current?.openaiCompatible,
        patch.openaiCompatible,
        DEFAULT_API_KEY_ENV,
      ),
      dimensions:
        patch.openaiCompatible?.dimensions === undefined
          ? (current?.openaiCompatible.dimensions ?? null)
          : patch.openaiCompatible.dimensions,
    },
    retrieval: { ...DEFAULT_RETRIEVAL_SETTINGS, ...current?.retrieval, ...patch.retrieval },
    sleep: {
      enabled: sleep?.enabled ?? current?.sleep.enabled ?? false,
      cadenceHours: sleep?.cadenceHours ?? current?.sleep.cadenceHours ?? 24,
      behaviorCosineThreshold:
        sleep?.behaviorCosineThreshold ?? current?.sleep.behaviorCosineThreshold ?? 0.78,
      maxClusterSize: sleep?.maxClusterSize ?? current?.sleep.maxClusterSize ?? 20,
      synthesizer: role(current?.sleep.synthesizer, sleep?.synthesizer, DEFAULT_SLEEP_API_KEY_ENV),
    },
    channelB: {
      distiller: role(
        current?.channelB.distiller,
        patch.channelB?.distiller,
        DEFAULT_DISTILL_API_KEY_ENV,
      ),
    },
    extract,
  };
}

export function loadStoredMemorySettings(baseDir: string): StoredMemorySettings {
  const layout = yaatLayout(baseDir);
  try {
    const raw = readJson(layout.memorySettingsFile, undefined, layout.root);
    return merge(raw === undefined ? {} : settingsSchema.parse(raw));
  } catch {
    throw new Error("Cannot read memory settings. Check memory-settings.json and its permissions.");
  }
}

function keyOf({ apiKey, apiKeyEnv }: Connection): string | null {
  return apiKey || (apiKeyEnv && process.env[apiKeyEnv]?.trim()) || null;
}

function publicConnection(value: Connection): MemoryConnectionSettings {
  return {
    baseUrl: value.baseUrl,
    apiKeyEnv: value.apiKeyEnv,
    hasApiKey: !!keyOf(value),
    hasStoredApiKey: !!value.apiKey,
  };
}

function publicModel(value: Model): MemoryModelSettings {
  return { ...publicConnection(value), model: value.model, connection: value.connection };
}

export function toPublicMemorySettings(stored: StoredMemorySettings): MemorySettings {
  const { synthesizer, ...sleep } = stored.sleep;
  const { distiller } = stored.channelB;
  const { extract } = stored;
  return {
    embedderMode: stored.embedderMode,
    localOnnx: { ...stored.localOnnx },
    shared: publicConnection(stored.shared),
    openaiCompatible: {
      ...publicModel(stored.openaiCompatible),
      dimensions: stored.openaiCompatible.dimensions,
    },
    retrieval: { ...stored.retrieval },
    sleep: { ...sleep, synthesizer: { ...publicModel(synthesizer), mode: synthesizer.mode } },
    channelB: { distiller: { ...publicModel(distiller), mode: distiller.mode } },
    extract: {
      ...publicModel(extract),
      mode: extract.mode,
      source: extract.source === "environment" ? "environment" : "settings",
      lastError: extractError(extract),
      lastErrorAt: null,
    },
  };
}

export function resolveOpenAiApiKey(stored: StoredMemorySettings): string | null {
  return keyOf(stored.openaiCompatible);
}

export function resolveSleepSynthesizerApiKey(stored: StoredMemorySettings): string | null {
  return keyOf(stored.sleep.synthesizer);
}

export function resolveChannelBDistillerApiKey(stored: StoredMemorySettings): string | null {
  return keyOf(stored.channelB.distiller);
}

export function resolveExtractTarget(baseDir: string): MemoryTarget & { apiKey: string | null } {
  const { extract } = loadStoredMemorySettings(baseDir);
  if (extract.source === "environment") {
    const error = extractError(extract);
    if (error) throw new RangeError(error);
  }
  return {
    mode: extract.mode,
    baseUrl: extract.baseUrl,
    model: extract.model,
    apiKey: keyOf(extract),
  };
}

export function loadMemorySettings(
  baseDir: string,
  overrides?: Partial<MemoryRetrievalSettings>,
): MemorySettings {
  const stored = loadStoredMemorySettings(baseDir);
  if (overrides) Object.assign(stored.retrieval, overrides);
  return toPublicMemorySettings(stored);
}

function savedModel({ connection, model, baseUrl, apiKey, apiKeyEnv }: Model) {
  return connection === "shared"
    ? { connection, model }
    : { connection, model, baseUrl, apiKey, apiKeyEnv };
}

function savedRole(role: Role) {
  return { ...savedModel(role), mode: role.mode };
}

export function saveMemorySettings(baseDir: string, patch: MemorySettingsPatch): MemorySettings {
  const current = loadStoredMemorySettings(baseDir);
  const parsed = settingsSchema.safeParse(patch);
  if (!parsed.success) throw new RangeError("Invalid memory settings.");
  const merged = merge(parsed.data, current);
  const { sleep, channelB, openaiCompatible, extract } = merged;
  const file = {
    ...merged,
    openaiCompatible: { ...savedModel(openaiCompatible), dimensions: openaiCompatible.dimensions },
    sleep: { ...sleep, synthesizer: savedRole(sleep.synthesizer) },
    channelB: { distiller: savedRole(channelB.distiller) },
    extract: extract.source === "settings" ? savedRole(extract) : undefined,
  };
  const layout = yaatLayout(baseDir);
  ensurePrivateDir(layout.stateDir, layout.root);
  writeAtomicJson(layout.memorySettingsFile, file);
  restrictPrivateFile(layout.memorySettingsFile, layout.root);
  return toPublicMemorySettings(merged);
}
