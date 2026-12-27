import * as fs from "node:fs";
import * as path from "node:path";
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";
import {
  PI_PROVIDER_APIS,
  type PiModelConfigEntry,
  type PiProviderApi,
  type PiProviderConfigEntry,
  type ProviderProbeRequest,
  type ProviderProbeResponse,
  type SettingsPresetEntry,
  type SettingsSnapshot,
  type SettingsUpdatePayload,
} from "../../../shared/settings";
import { loadConfig } from "../config/config";
import { readProxy, RuntimeConfigError } from "../config/runtime";
import { isTomlTable } from "../config/toml";
import { prepareControlledPiAgentHome } from "../session/pi-agent-home";
import { resolveProviderApiKey } from "./provider-credentials";
import { readJson, writeAtomicJson, writeAtomicText } from "../storage/atomic-write";
import { hostPaths } from "../storage/host-paths";
import { ensurePrivateDir, yaatLayout } from "../storage/layout";

export class SettingsValidationError extends Error {}

interface RawPiModel extends Record<string, unknown> {
  id?: unknown;
  name?: unknown;
  reasoning?: unknown;
  thinkingLevelMap?: unknown;
  input?: unknown;
  contextWindow?: unknown;
  maxTokens?: unknown;
  compat?: unknown;
}

export const MMSP_BASE_URL_HEADER = "x-yaat-mmsp-base-url";

interface RawPiProvider extends Record<string, unknown> {
  name?: unknown;
  baseUrl?: unknown;
  apiKey?: unknown;
  api?: unknown;
  authHeader?: unknown;
  headers?: unknown;
  mmspBaseUrl?: unknown;
  models?: unknown;
}

interface RawPiModelsFile extends Record<string, unknown> {
  $schema?: unknown;
  providers?: Record<string, RawPiProvider>;
}

const DEFAULT_THINKING_LEVEL_MAP = {
  off: null,
  minimal: null,
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "xhigh",
  max: null,
};

const MMSP_THINKING_LEVEL_MAP = {
  off: "none",
  minimal: "low",
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "xhigh",
  max: "max",
};

function extractMmspUpstreamUrl(rawProvider: RawPiProvider | undefined): string {
  if (!rawProvider || typeof rawProvider !== "object") return "";
  const headers =
    rawProvider.headers &&
    typeof rawProvider.headers === "object" &&
    !Array.isArray(rawProvider.headers)
      ? (rawProvider.headers as Record<string, unknown>)
      : undefined;
  const headerVal = headers?.[MMSP_BASE_URL_HEADER];
  if (typeof headerVal === "string" && headerVal.trim()) {
    return headerVal.trim();
  }
  if (typeof rawProvider.mmspBaseUrl === "string" && rawProvider.mmspBaseUrl.trim()) {
    return rawProvider.mmspBaseUrl.trim();
  }
  return "";
}

function isLocalMmspBridgeUrl(url: string): boolean {
  return /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\/api\/mmsp\/[^/]+\/v1\/?$/i.test(
    url.trim(),
  );
}

export function resolveMmspProviderConfig(
  providerId: string,
  baseDir: string,
  piAgentDir = hostPaths().piAgent,
): { upstreamBaseUrl: string; apiKey: string } | undefined {
  const rawModels = readRawModelsFile(baseDir, piAgentDir);
  const rawProvider = rawModels.providers?.[providerId];
  if (!rawProvider || typeof rawProvider !== "object" || Array.isArray(rawProvider)) {
    return undefined;
  }
  const mmspUrl = extractMmspUpstreamUrl(rawProvider);
  const rawBaseUrl = typeof rawProvider.baseUrl === "string" ? rawProvider.baseUrl.trim() : "";
  const upstreamBaseUrl = (
    mmspUrl || (!isLocalMmspBridgeUrl(rawBaseUrl) ? rawBaseUrl : "")
  ).replace(/\/+$/, "");
  if (!upstreamBaseUrl) return undefined;
  const apiKey = typeof rawProvider.apiKey === "string" ? rawProvider.apiKey.trim() : "";
  return { upstreamBaseUrl, apiKey };
}

function maskApiKey(apiKey: string): string {
  const trimmed = apiKey.trim();
  if (!trimmed) return "";
  if (trimmed.length <= 8) return "••••••••";
  return `${trimmed.slice(0, 4)}••••${trimmed.slice(-4)}`;
}

function isPiProviderApi(value: unknown): value is PiProviderApi {
  return typeof value === "string" && (PI_PROVIDER_APIS as readonly string[]).includes(value);
}

function resolveModelsFilePath(baseDir: string, piAgentDir: string): string {
  const hostFile = path.join(piAgentDir, "models.json");
  if (fs.existsSync(hostFile)) return hostFile;
  const managedFile = path.join(yaatLayout(baseDir).piHomeDir, "models.json");
  if (fs.existsSync(managedFile)) return managedFile;
  return hostFile;
}

function readRawModelsFile(baseDir: string, piAgentDir: string): RawPiModelsFile {
  const file = resolveModelsFilePath(baseDir, piAgentDir);
  const raw = readJson<RawPiModelsFile>(file);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {
      $schema: "https://pi.dev/schemas/models.schema.json",
      providers: {},
    };
  }
  return raw;
}

function parseProviderEntries(rawFile: RawPiModelsFile): PiProviderConfigEntry[] {
  const providersObj =
    rawFile.providers && typeof rawFile.providers === "object" && !Array.isArray(rawFile.providers)
      ? rawFile.providers
      : {};
  const entries: PiProviderConfigEntry[] = [];
  for (const [id, rawProvider] of Object.entries(providersObj)) {
    if (!rawProvider || typeof rawProvider !== "object" || Array.isArray(rawProvider)) continue;
    const mmspUpstreamUrl = extractMmspUpstreamUrl(rawProvider);
    const rawBaseUrl = typeof rawProvider.baseUrl === "string" ? rawProvider.baseUrl.trim() : "";
    const isMmsp = Boolean(mmspUpstreamUrl) || rawProvider.api === "mmsp";
    const api: PiProviderApi = isMmsp
      ? "mmsp"
      : isPiProviderApi(rawProvider.api)
        ? rawProvider.api
        : "openai-completions";
    const apiKey = typeof rawProvider.apiKey === "string" ? rawProvider.apiKey.trim() : "";
    const rawModels = Array.isArray(rawProvider.models) ? (rawProvider.models as RawPiModel[]) : [];
    const models: PiModelConfigEntry[] = [];
    for (const m of rawModels) {
      if (!m || typeof m !== "object" || Array.isArray(m)) continue;
      const modelId = typeof m.id === "string" ? m.id.trim() : "";
      if (!modelId) continue;
      const modelName = typeof m.name === "string" && m.name.trim() ? m.name.trim() : modelId;
      const reasoning = Boolean(m.reasoning);
      const inputArr = Array.isArray(m.input) ? m.input : ["text"];
      const vision = inputArr.includes("image");
      const contextWindow =
        typeof m.contextWindow === "number" &&
        Number.isFinite(m.contextWindow) &&
        m.contextWindow > 0
          ? Math.round(m.contextWindow)
          : 128000;
      const maxTokens =
        typeof m.maxTokens === "number" && Number.isFinite(m.maxTokens) && m.maxTokens > 0
          ? Math.round(m.maxTokens)
          : 16384;
      models.push({
        id: modelId,
        name: modelName,
        reasoning,
        vision,
        contextWindow,
        maxTokens,
      });
    }
    entries.push({
      id,
      name:
        typeof rawProvider.name === "string" && rawProvider.name.trim()
          ? rawProvider.name.trim()
          : id,
      baseUrl: isMmsp && mmspUpstreamUrl ? mmspUpstreamUrl : rawBaseUrl,
      api,
      authHeader: rawProvider.authHeader !== false,
      hasApiKey: apiKey.length > 0,
      apiKeyMasked: maskApiKey(apiKey),
      models,
    });
  }
  return entries;
}

function listAvailableAvatars(webDir: string, presets: SettingsPresetEntry[]): string[] {
  const found = new Set<string>();
  const avatarsDir = path.join(webDir, "avatars");
  try {
    for (const entry of fs.readdirSync(avatarsDir, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      if (/\.(?:jpg|jpeg|png|webp|svg|gif)$/i.test(entry.name)) {
        found.add(`avatars/${entry.name}`);
      }
    }
  } catch {
    // webDir/avatars may not exist in minimal test fixtures
  }
  for (const preset of presets) {
    if (preset.avatar.trim()) found.add(preset.avatar.trim());
  }
  return [...found].sort((a, b) => a.localeCompare(b));
}

export function readSettingsSnapshot(
  baseDir: string,
  webDir: string,
  piAgentDir = hostPaths().piAgent,
): SettingsSnapshot {
  const rawModels = readRawModelsFile(baseDir, piAgentDir);
  const providers = parseProviderEntries(rawModels);
  const config = loadConfig(baseDir);
  const presets: SettingsPresetEntry[] = config.presets.map((preset) => ({
    name: preset.name,
    avatar: preset.avatar,
    color: preset.color,
    model: preset.model ?? "",
    effort: preset.effort ?? "",
    when_to_use: preset.when_to_use ?? "",
  }));
  return {
    providers,
    projects: {
      model: config.projects.model ?? "",
      effort: config.projects.effort ?? "",
    },
    pi: {
      offline: Boolean(config.pi.offline),
    },
    proxy: {
      http_proxy: config.server.proxy?.http_proxy ?? "",
      https_proxy: config.server.proxy?.https_proxy ?? "",
      no_proxy: config.server.proxy?.no_proxy ?? "",
    },
    presets,
    availableAvatars: listAvailableAvatars(webDir, presets),
  };
}

function validateSettingsPayload(payload: SettingsUpdatePayload): void {
  if (!payload || typeof payload !== "object") {
    throw new SettingsValidationError("Invalid settings payload");
  }
  if (!Array.isArray(payload.providers)) {
    throw new SettingsValidationError("providers must be an array");
  }
  const seenProviderIds = new Set<string>();
  for (const [i, provider] of payload.providers.entries()) {
    const id = typeof provider?.id === "string" ? provider.id.trim() : "";
    if (!id || !/^[a-zA-Z0-9._-]+$/.test(id)) {
      throw new SettingsValidationError(
        `Provider #${i + 1} ID must contain only letters, digits, '.', '_' or '-'`,
      );
    }
    if (seenProviderIds.has(id)) {
      throw new SettingsValidationError(`Duplicate provider ID: ${id}`);
    }
    seenProviderIds.add(id);
    if (!isPiProviderApi(provider.api)) {
      throw new SettingsValidationError(`Invalid API protocol for provider ${id}`);
    }
    const baseUrl = typeof provider.baseUrl === "string" ? provider.baseUrl.trim() : "";
    if (!baseUrl) {
      throw new SettingsValidationError(`Provider ${id} requires a Base URL`);
    }
    const parsedUrl = URL.parse(baseUrl);
    if (!parsedUrl || !["http:", "https:"].includes(parsedUrl.protocol)) {
      throw new SettingsValidationError(`Provider ${id} Base URL must be an HTTP(S) URL`);
    }
    if (!Array.isArray(provider.models)) {
      throw new SettingsValidationError(`Provider ${id} models must be an array`);
    }
    const seenModels = new Set<string>();
    for (const [j, model] of provider.models.entries()) {
      const modelId = typeof model?.id === "string" ? model.id.trim() : "";
      if (!modelId) {
        throw new SettingsValidationError(`Provider ${id} model #${j + 1} requires an ID`);
      }
      if (seenModels.has(modelId)) {
        throw new SettingsValidationError(`Duplicate model ID "${modelId}" in provider ${id}`);
      }
      seenModels.add(modelId);
    }
  }

  if (!Array.isArray(payload.presets) || payload.presets.length === 0) {
    throw new SettingsValidationError("At least one agent preset is required");
  }
  for (const [i, preset] of payload.presets.entries()) {
    if (!preset?.name?.trim() || !preset?.avatar?.trim() || !preset?.color?.trim()) {
      throw new SettingsValidationError(`Agent preset #${i + 1} requires name, avatar, and color`);
    }
  }

  try {
    readProxy({
      ...(payload.proxy?.http_proxy?.trim() ? { http_proxy: payload.proxy.http_proxy.trim() } : {}),
      ...(payload.proxy?.https_proxy?.trim()
        ? { https_proxy: payload.proxy.https_proxy.trim() }
        : {}),
      ...(payload.proxy?.no_proxy?.trim() ? { no_proxy: payload.proxy.no_proxy.trim() } : {}),
    });
  } catch (err) {
    if (err instanceof RuntimeConfigError) {
      throw new SettingsValidationError(err.message);
    }
    throw err;
  }
}

export function writeSettingsUpdate(
  baseDir: string,
  payload: SettingsUpdatePayload,
  piAgentDir = hostPaths().piAgent,
): void {
  validateSettingsPayload(payload);

  // 1. Update ~/.pi/agent/models.json
  const existingModelsFile = readRawModelsFile(baseDir, piAgentDir);
  const existingProviders =
    existingModelsFile.providers &&
    typeof existingModelsFile.providers === "object" &&
    !Array.isArray(existingModelsFile.providers)
      ? existingModelsFile.providers
      : {};

  const nextProviders: Record<string, RawPiProvider> = {};
  for (const provider of payload.providers) {
    const id = provider.id.trim();
    const prevProvider = existingProviders[id];
    const prevModels = Array.isArray(prevProvider?.models)
      ? (prevProvider.models as RawPiModel[])
      : [];
    const prevModelMap = new Map<string, RawPiModel>();
    for (const pm of prevModels) {
      if (pm && typeof pm === "object" && typeof pm.id === "string") {
        prevModelMap.set(pm.id.trim(), pm);
      }
    }

    const providedKey = typeof provider.apiKey === "string" ? provider.apiKey.trim() : "";
    const existingKey = typeof prevProvider?.apiKey === "string" ? prevProvider.apiKey.trim() : "";
    const finalKey = providedKey || existingKey;

    const nextModels: RawPiModel[] = provider.models.map((m) => {
      const modelId = m.id.trim();
      const prevModel = prevModelMap.get(modelId) ?? {};
      const contextWindow =
        typeof m.contextWindow === "number" &&
        Number.isFinite(m.contextWindow) &&
        m.contextWindow > 0
          ? Math.round(m.contextWindow)
          : 128000;
      const maxTokens =
        typeof m.maxTokens === "number" && Number.isFinite(m.maxTokens) && m.maxTokens > 0
          ? Math.round(m.maxTokens)
          : 16384;
      const entry: RawPiModel = {
        ...prevModel,
        id: modelId,
        name: m.name.trim() || modelId,
        reasoning: Boolean(m.reasoning),
        input: m.vision ? ["text", "image"] : ["text"],
        contextWindow,
        maxTokens,
      };
      if (m.reasoning) {
        if (provider.api === "mmsp") {
          entry.thinkingLevelMap = { ...MMSP_THINKING_LEVEL_MAP };
        } else if (!entry.thinkingLevelMap || typeof entry.thinkingLevelMap !== "object") {
          entry.thinkingLevelMap = { ...DEFAULT_THINKING_LEVEL_MAP };
        }
      } else {
        delete entry.thinkingLevelMap;
      }
      if (provider.api === "openai-responses" && entry.compat === undefined) {
        entry.compat = { supportsMaxOutputTokens: false };
      }
      return entry;
    });

    const prevHeaders =
      prevProvider?.headers &&
      typeof prevProvider.headers === "object" &&
      !Array.isArray(prevProvider.headers)
        ? { ...(prevProvider.headers as Record<string, string>) }
        : {};
    const port = Number.parseInt(process.env.AGENT_TEAM_PORT ?? "9800", 10) || 9800;
    const isMmsp = provider.api === "mmsp";
    const rawInputBaseUrl = provider.baseUrl.trim().replace(/\/+$/, "");
    const mmspUpstreamUrl = isMmsp
      ? isLocalMmspBridgeUrl(rawInputBaseUrl)
        ? extractMmspUpstreamUrl(prevProvider) || rawInputBaseUrl
        : rawInputBaseUrl
      : "";
    if (isMmsp) {
      prevHeaders[MMSP_BASE_URL_HEADER] = mmspUpstreamUrl;
    } else {
      delete prevHeaders[MMSP_BASE_URL_HEADER];
    }

    const nextProvider: RawPiProvider = {
      ...(prevProvider && typeof prevProvider === "object" ? prevProvider : {}),
      name: provider.name.trim() || id,
      baseUrl: isMmsp
        ? `http://127.0.0.1:${port}/api/mmsp/${encodeURIComponent(id)}/v1`
        : provider.baseUrl.trim(),
      ...(finalKey ? { apiKey: finalKey } : {}),
      api: isMmsp ? "openai-completions" : provider.api,
      ...(provider.authHeader || provider.api !== "google-generative-ai"
        ? { authHeader: isMmsp ? true : Boolean(provider.authHeader) }
        : {}),
      models: nextModels,
    };
    delete nextProvider.mmspBaseUrl;
    if (Object.keys(prevHeaders).length > 0) {
      nextProvider.headers = prevHeaders;
    } else {
      delete nextProvider.headers;
    }
    if (!finalKey) delete nextProvider.apiKey;
    nextProviders[id] = nextProvider;
  }

  const nextModelsFile: RawPiModelsFile = {
    ...existingModelsFile,
    $schema:
      typeof existingModelsFile.$schema === "string"
        ? existingModelsFile.$schema
        : "https://pi.dev/schemas/models.schema.json",
    providers: nextProviders,
  };

  const hostModelsPath = path.join(piAgentDir, "models.json");
  fs.mkdirSync(piAgentDir, { recursive: true });
  writeAtomicJson(hostModelsPath, nextModelsFile);

  // 2. Update <baseDir>/config.toml
  const layout = yaatLayout(baseDir);
  let rawToml: Record<string, unknown> = {};
  if (fs.existsSync(layout.configFile)) {
    rawToml = parseToml(fs.readFileSync(layout.configFile, "utf-8"));
  }

  const projectsSection: Record<string, unknown> = isTomlTable(rawToml.projects)
    ? { ...rawToml.projects }
    : {};
  if (payload.projects.model.trim()) {
    projectsSection.model = payload.projects.model.trim();
  } else {
    delete projectsSection.model;
  }
  if (payload.projects.effort.trim()) {
    projectsSection.effort = payload.projects.effort.trim();
  } else {
    delete projectsSection.effort;
  }
  rawToml.projects = projectsSection;

  const piSection: Record<string, unknown> = isTomlTable(rawToml.pi)
    ? { ...rawToml.pi }
    : { enabled: true };
  piSection.offline = Boolean(payload.pi.offline);
  rawToml.pi = piSection;

  const serverSection: Record<string, unknown> = isTomlTable(rawToml.server)
    ? { ...rawToml.server }
    : {};
  const httpProxy = payload.proxy.http_proxy.trim();
  const httpsProxy = payload.proxy.https_proxy.trim();
  const noProxy = payload.proxy.no_proxy.trim();
  if (httpProxy || httpsProxy || noProxy) {
    const proxyTable: Record<string, unknown> = isTomlTable(serverSection.proxy)
      ? { ...serverSection.proxy }
      : {};
    if (httpProxy) proxyTable.http_proxy = httpProxy;
    else delete proxyTable.http_proxy;
    if (httpsProxy) proxyTable.https_proxy = httpsProxy;
    else delete proxyTable.https_proxy;
    if (noProxy) proxyTable.no_proxy = noProxy;
    else delete proxyTable.no_proxy;
    serverSection.proxy = proxyTable;
  } else {
    delete serverSection.proxy;
  }
  if (Object.keys(serverSection).length > 0) {
    rawToml.server = serverSection;
  } else {
    delete rawToml.server;
  }

  rawToml.agent_presets = payload.presets.map((preset) => {
    const item: Record<string, unknown> = {
      name: preset.name.trim(),
      avatar: preset.avatar.trim(),
      color: preset.color.trim(),
    };
    if (preset.model.trim()) item.model = preset.model.trim();
    if (preset.effort.trim()) item.effort = preset.effort.trim();
    if (preset.when_to_use.trim()) item.when_to_use = preset.when_to_use.trim();
    return item;
  });

  const serializedToml = `${stringifyToml(rawToml).trimEnd()}\n`;
  ensurePrivateDir(path.dirname(layout.configFile), layout.root);
  writeAtomicText(layout.configFile, serializedToml);

  // Sync controlled Pi home if initialized so model discovery sees updated models.json immediately
  const nextConfig = loadConfig(baseDir);
  if (fs.existsSync(layout.piHomeDir)) {
    try {
      prepareControlledPiAgentHome(
        {
          piPackages: nextConfig.pi.packages,
          piExcludePackages: nextConfig.pi.exclude_packages,
          piOffline: nextConfig.pi.offline,
        },
        baseDir,
        piAgentDir,
      );
    } catch {
      // Best-effort sync; discoverPiModels will prepare it on next run
    }
  }
}

export async function probeProviderModels(
  req: ProviderProbeRequest,
  baseDir: string,
  piAgentDir = hostPaths().piAgent,
): Promise<ProviderProbeResponse> {
  const baseUrl = typeof req?.baseUrl === "string" ? req.baseUrl.trim().replace(/\/+$/, "") : "";
  const parsed = URL.parse(baseUrl);
  if (!parsed || !["http:", "https:"].includes(parsed.protocol)) {
    throw new SettingsValidationError("Base URL must be a valid HTTP(S) URL");
  }

  let apiKey = typeof req.apiKey === "string" ? req.apiKey.trim() : "";
  if (!apiKey && req.providerId) {
    const rawModels = readRawModelsFile(baseDir, piAgentDir);
    const prev = rawModels.providers?.[req.providerId];
    if (typeof prev?.apiKey === "string") {
      apiKey = prev.apiKey.trim();
    }
  }

  const headers: Record<string, string> = {
    Accept: "application/json",
  };
  let resolvedKey: string;
  try {
    resolvedKey = resolveProviderApiKey(apiKey);
  } catch (error) {
    throw new SettingsValidationError(
      error instanceof Error ? error.message : "Failed to resolve API key",
    );
  }
  if (resolvedKey) {
    headers.Authorization = `Bearer ${resolvedKey}`;
    headers["x-api-key"] = resolvedKey;
    headers["x-goog-api-key"] = resolvedKey;
  }

  const response = await fetch(`${baseUrl}/models`, {
    method: "GET",
    headers,
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) {
    throw new SettingsValidationError(
      `Upstream returned HTTP ${response.status} ${response.statusText}`,
    );
  }
  const body = (await response.json()) as unknown;
  const rawList: unknown[] = Array.isArray(body)
    ? body
    : body && typeof body === "object" && Array.isArray((body as { data?: unknown }).data)
      ? ((body as { data: unknown[] }).data ?? [])
      : body && typeof body === "object" && Array.isArray((body as { models?: unknown }).models)
        ? ((body as { models: unknown[] }).models ?? [])
        : [];

  const seen = new Set<string>();
  const models: Array<{ id: string; name: string }> = [];
  for (const item of rawList) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const id =
      typeof rec.id === "string"
        ? rec.id.trim()
        : typeof rec.name === "string"
          ? rec.name.trim().replace(/^models\//, "")
          : "";
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const displayName =
      typeof rec.displayName === "string" && rec.displayName.trim()
        ? rec.displayName.trim()
        : typeof rec.name === "string" && rec.name.trim() && rec.id
          ? rec.name.trim()
          : id;
    models.push({ id, name: displayName });
  }
  return { models };
}
