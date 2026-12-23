import type { Model, ThinkingLevel, ThinkingLevelMap } from "@earendil-works/pi-ai";

/** Antigravity's pre-config-option model metadata remains on older ACP v1 servers. */
export interface AcpModelInfo {
  modelId: string;
  name: string;
}

export const PROVIDER_ID = "antigravity-acp";
export const API_ID = "antigravity-acp";
export const MAX_CONTEXT_WINDOW = 1_000_000;
export const MAX_OUTPUT_TOKENS = 65_536;

// With Pi's default 16,384-token reserve, compact above 433,616, ahead of agy's reported ~500K (#151).
const DEFAULT_CONTEXT_WINDOW = 450_000;

const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } as const;
type Effort = "low" | "medium" | "high" | "xhigh";
type Variants = Partial<Record<Effort, string>>;

/** Reference estimates in USD per million tokens, not Antigravity subscription charges.
 * Gemini 4 and 2.5 Flash-Lite: standard paid tier, https://aistudio.google.com/docs/pricing.
 * Opus 5.5: https://platform.claude.com/docs/en/models/opus-5-5/overview.md (5m cache writes).
 * The above rates were audited on 2026-12-15. The older Gemini 3 Flash and Pro
 * rates are from models.dev's Google / Vertex entries, retrieved 2026-11-11. */
const FLASH_RATES: Model<typeof API_ID>["cost"] = {
  input: 0.75,
  output: 3.75,
  cacheRead: 0.075,
  cacheWrite: 0,
};
const NEON_RATES: Model<typeof API_ID>["cost"] = {
  input: 3,
  output: 15,
  cacheRead: 0.15,
  cacheWrite: 0,
};
const CARBON_RATES: Model<typeof API_ID>["cost"] = {
  input: 4,
  output: 20,
  cacheRead: 0.2,
  cacheWrite: 0,
};
const HYDROGEN_RATES: Model<typeof API_ID>["cost"] = {
  input: 1.5,
  output: 7.5,
  cacheRead: 0.075,
  cacheWrite: 0,
};
const FLASH_LITE_RATES: Model<typeof API_ID>["cost"] = {
  input: 0.1,
  output: 0.4,
  cacheRead: 0.01,
  cacheWrite: 0,
};
const OPUS_55_RATES: Model<typeof API_ID>["cost"] = {
  input: 4,
  output: 20,
  cacheRead: 0.2,
  cacheWrite: 5,
};
const PRO_RATES = {
  input: 2,
  output: 12,
  cacheRead: 0.2,
  cacheWrite: 0,
  tiers: [{ input: 4, output: 18, cacheRead: 0.4, cacheWrite: 0, inputTokensAbove: 200_000 }],
};

/** Resolve the catalog rates for a projected model id. Effort-qualified ids share the
 * base model's rates, and `gemini-pro-agent` is Gemini 3.1 Pro under its agent name. */
export function costRatesFor(modelId: string): Model<typeof API_ID>["cost"] {
  const base = splitEffortSuffix(modelId)?.base ?? modelId;
  if (/^gemini-3\.[678]-flash$/u.test(base)) return FLASH_RATES;
  if (base === "gemini-4-hydrogen") return HYDROGEN_RATES;
  if (base === "gemini-4-neon") return NEON_RATES;
  if (base === "gemini-4-carbon") return CARBON_RATES;
  if (base === "gemini-2.5-flash-lite") return FLASH_LITE_RATES;
  if (base === "claude-opus-5-5") return OPUS_55_RATES;
  if (/^(gemini-3\.1-pro|gemini-pro-agent)$/u.test(base)) return PRO_RATES;
  // Helium has no verified paid-tier rate in the catalog.
  return ZERO_COST;
}

// Keep the broadly available Flash model first for offline/default selection.
export const FALLBACK_MODELS: readonly Model<typeof API_ID>[] = [
  reasoningModel("gemini-3.8-flash", "Gemini 3.8 Flash", {
    low: "gemini-3.8-flash-low",
    medium: "gemini-3.8-flash-medium",
    high: "gemini-3.8-flash-high",
  }),
  reasoningModel("gemini-helium", "Gemini Helium", {
    low: "gemini-helium-low",
    medium: "gemini-helium-medium",
    high: "gemini-helium-high",
    xhigh: "gemini-helium-xhigh",
  }),
  reasoningModel("gemini-4-hydrogen", "Gemini 4 Hydrogen", {
    low: "gemini-4-hydrogen-low",
    medium: "gemini-4-hydrogen-medium",
    high: "gemini-4-hydrogen-high",
    xhigh: "gemini-4-hydrogen-xhigh",
  }),
  reasoningModel("gemini-4-neon", "Gemini 4 Neon", {
    low: "gemini-4-neon-low",
    medium: "gemini-4-neon-medium",
    high: "gemini-4-neon-high",
    xhigh: "gemini-4-neon-xhigh",
  }),
  reasoningModel("gemini-4-carbon", "Gemini 4 Carbon", {
    low: "gemini-4-carbon-low",
    medium: "gemini-4-carbon-medium",
    high: "gemini-4-carbon-high",
  }),
  reasoningModel("gemini-3.7-flash", "Gemini 3.7 Flash", {
    low: "gemini-3.7-flash-low",
    medium: "gemini-3.7-flash-medium",
    high: "gemini-3.7-flash-high",
  }),
  reasoningModel("gemini-3.6-flash", "Gemini 3.6 Flash", {
    low: "gemini-3.6-flash-low",
    medium: "gemini-3.6-flash-medium",
    high: "gemini-3.6-flash-high",
  }),
  reasoningModel("gemini-3.1-pro", "Gemini 3.1 Pro", {
    low: "gemini-3.1-pro-low",
    high: "gemini-pro-agent",
  }),
];

/** Collapse Antigravity's effort-qualified ACP IDs into one Pi model. The
 * exact server IDs live in thinkingLevelMap, allowing Shift+Tab to select the
 * corresponding low/medium/high variant without cluttering /model. */
export function projectModels(models: readonly AcpModelInfo[]): Model<typeof API_ID>[] {
  const safe = models.filter((candidate) => validModelId(candidate.modelId.trim()));
  const groups = new Map<string, { name: string; variants: Variants; members: AcpModelInfo[] }>();

  for (const candidate of safe) {
    const id = candidate.modelId.trim();
    const parsed = effortFromName(candidate.name) ?? effortFromId(id, candidate.name);
    if (!parsed) continue;
    const key = parsed.groupKey;
    const group = groups.get(key) ?? { name: parsed.baseName, variants: {}, members: [] };
    group.variants[parsed.effort] = id;
    group.members.push(candidate);
    groups.set(key, group);
  }

  const emittedGroups = new Set<string>();
  const emittedIds = new Set<string>();
  const projected: Model<typeof API_ID>[] = [];
  for (const candidate of safe) {
    const id = candidate.modelId.trim();
    if (emittedIds.has(id)) continue;
    const parsed = effortFromName(candidate.name) ?? effortFromId(id, candidate.name);
    const key = parsed?.groupKey;
    const group = key ? groups.get(key) : undefined;
    if (group && key && Object.keys(group.variants).length >= 2) {
      if (emittedGroups.has(key)) continue;
      emittedGroups.add(key);
      for (const member of group.members) emittedIds.add(member.modelId.trim());
      projected.push(
        reasoningModel(canonicalId(group.name, group.variants), group.name, group.variants),
      );
      continue;
    }
    emittedIds.add(id);
    // A single advertised effort is still a reasoning model. Preserve its exact
    // public/ACP ID and expose only that tier rather than guessing at the
    // variants available to this account.
    projected.push(
      parsed
        ? reasoningModel(id, candidate.name.trim() || id, { [parsed.effort]: id })
        : fixedModel(id, candidate.name.trim() || id),
    );
  }
  return projected;
}

/** Rebuild a catalog persisted by an earlier discovery. Entries are rebuilt from
 * their id, name and advertised tiers rather than trusted verbatim, so current
 * cost rates and model limits apply and malformed or foreign entries are skipped.
 * Unprojected legacy effort-variant rows (e.g. pre-fix Claude Low/Medium/High
 * saved as fixed models) are re-projected so offline restore matches discovery. */
export function restoreModels(stored: readonly unknown[]): Model<typeof API_ID>[] {
  type StoredEntry =
    { kind: "reasoning"; model: Model<typeof API_ID> } | { kind: "fixed"; info: AcpModelInfo };
  const valid: StoredEntry[] = [];
  const seenRawIds = new Set<string>();
  const explicitReasoningIds = new Set<string>();
  for (const entry of stored) {
    if (!entry || typeof entry !== "object") continue;
    const candidate = entry as Partial<Model<typeof API_ID>>;
    if (candidate.provider !== PROVIDER_ID || candidate.api !== API_ID) continue;
    const id = typeof candidate.id === "string" ? candidate.id.trim() : "";
    if (!validModelId(id) || seenRawIds.has(id)) continue;
    const name =
      typeof candidate.name === "string" && candidate.name.trim() ? candidate.name.trim() : id;
    if (candidate.reasoning === true) {
      const variants: Variants = {};
      for (const effort of ["low", "medium", "high", "xhigh"] as const) {
        const value = candidate.thinkingLevelMap?.[effort];
        if (typeof value === "string" && validModelId(value)) variants[effort] = value;
      }
      if (Object.keys(variants).length === 0) continue;
      valid.push({ kind: "reasoning", model: reasoningModel(id, name, variants) });
      explicitReasoningIds.add(id);
    } else if (candidate.reasoning === false) {
      valid.push({ kind: "fixed", info: { modelId: id, name } });
    } else {
      continue;
    }
    seenRawIds.add(id);
  }

  const fixedInfos = valid
    .filter((entry): entry is { kind: "fixed"; info: AcpModelInfo } => entry.kind === "fixed")
    .map((entry) => entry.info)
    .filter((info) => {
      const base = splitEffortSuffix(info.modelId)?.base;
      return !base || !explicitReasoningIds.has(base);
    });
  const projectedByMember = new Map<string, Model<typeof API_ID>>();
  for (const model of projectModels(fixedInfos)) {
    projectedByMember.set(model.id, model);
    for (const variant of Object.values(model.thinkingLevelMap ?? {})) {
      if (typeof variant === "string") projectedByMember.set(variant, model);
    }
  }

  const restored: Model<typeof API_ID>[] = [];
  const ids = new Set<string>();
  for (const entry of valid) {
    const model =
      entry.kind === "reasoning" ? entry.model : projectedByMember.get(entry.info.modelId);
    if (!model || ids.has(model.id)) continue;
    restored.push(model);
    ids.add(model.id);
  }
  return restored;
}

export type ModelEffort = "low" | "medium" | "high" | "xhigh";

/** Antigravity advertises effort-qualified ids (`gemini-3.8-flash-high`) while the
 * server's `model` config option takes only the base id and keeps the tier on a
 * selector of its own, so a qualified id has to be split before it is sent.
 * Gemini Helium, Gemini 4 Hydrogen and Neon offer an `xhigh` tier. */
export function splitEffortSuffix(
  modelId: string,
): { base: string; effort: ModelEffort } | undefined {
  const match = /^(.*)-(low|medium|high|xhigh)$/u.exec(modelId);
  if (!match?.[1]) return undefined;
  return { base: match[1], effort: match[2] as ModelEffort };
}

function matchesAcpFamily(modelId: string, variant: string): boolean {
  const base = splitEffortSuffix(modelId)?.base ?? modelId;
  if (base === "gemini-helium" || base.startsWith("gemini-4-") || base.startsWith("claude-")) {
    return (splitEffortSuffix(variant)?.base ?? variant) === base;
  }
  return true;
}

export function modelForAcpStream(
  model: Model<typeof API_ID>,
  catalog: readonly Model<typeof API_ID>[],
): Model<typeof API_ID> {
  // Pi's custom-ID fallback clones another model's metadata before background discovery.
  const discovered = catalog.find((entry) => entry.id === model.id);
  if (!discovered) return model;
  const supplied = Object.values(model.thinkingLevelMap ?? {}).filter(
    (value) => typeof value === "string",
  );
  const advertised = new Set(Object.values(discovered.thinkingLevelMap ?? {}));
  if (supplied.length && supplied.every((id) => advertised.has(id))) return model;
  const { thinkingLevelMap: _stale, ...base } = model;
  return {
    ...base,
    reasoning: discovered.reasoning,
    ...(discovered.thinkingLevelMap && { thinkingLevelMap: discovered.thinkingLevelMap }),
  };
}

/** Resolve Pi's current reasoning level to the exact model ID advertised by
 * Antigravity. Unsupported programmatic levels clamp to the nearest tier. */
export function resolveAcpModelId(
  model: Model<typeof API_ID>,
  reasoning: ThinkingLevel | undefined,
): string {
  const map = model.thinkingLevelMap;
  if (!model.reasoning || !map) return model.id;
  const preferred: Effort =
    reasoning === "minimal" || reasoning === "low"
      ? "low"
      : reasoning === "xhigh" || reasoning === "max"
        ? "xhigh"
        : reasoning === "high"
          ? "high"
          : "medium";
  const order: Effort[] =
    preferred === "low"
      ? ["low", "medium", "high"]
      : preferred === "xhigh"
        ? ["xhigh", "high", "medium", "low"]
        : preferred === "high"
          ? ["high", "medium", "low"]
          : ["medium", "high", "low"];
  for (const effort of order) {
    const value = map[effort];
    if (typeof value === "string" && value && matchesAcpFamily(model.id, value)) return value;
  }
  return model.id;
}

function reasoningModel(id: string, name: string, variants: Variants): Model<typeof API_ID> {
  const thinkingLevelMap: ThinkingLevelMap = {
    off: null,
    minimal: null,
    low: variants.low ?? null,
    medium: variants.medium ?? null,
    high: variants.high ?? null,
    xhigh: variants.xhigh ?? null,
    max: null,
  };
  return baseModel(id, name, true, thinkingLevelMap);
}

function fixedModel(id: string, name: string): Model<typeof API_ID> {
  return baseModel(id, name, false);
}

function baseModel(
  id: string,
  name: string,
  reasoning: boolean,
  thinkingLevelMap?: ThinkingLevelMap,
): Model<typeof API_ID> {
  return {
    id,
    name,
    api: API_ID,
    provider: PROVIDER_ID,
    baseUrl: "",
    reasoning,
    ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
    input: ["text", "image"],
    cost: costRatesFor(id),
    contextWindow: DEFAULT_CONTEXT_WINDOW,
    maxTokens: MAX_OUTPUT_TOKENS,
  };
}

function effortFromName(
  name: string,
): { groupKey: string; baseName: string; effort: Effort } | undefined {
  const match = name.trim().match(/^(.+?)\s*\((low|medium|high|xhigh)\)$/iu);
  if (!match?.[1] || !match[2]) return undefined;
  const baseName = match[1].trim();
  return {
    groupKey: `name:${baseName.toLowerCase()}`,
    baseName,
    effort: match[2].toLowerCase() as Effort,
  };
}

function effortFromId(
  id: string,
  name?: string,
): { groupKey: string; baseName: string; effort: Effort } | undefined {
  const split = splitEffortSuffix(id);
  if (!split) return undefined;
  const trimmed = name?.trim();
  const stripped =
    trimmed && trimmed !== id
      ? trimmed.replace(new RegExp(`(?:\\s+|\\s*[-–—]\\s*)${split.effort}$`, "iu"), "").trim()
      : "";
  return {
    groupKey: `id:${split.base.toLowerCase()}`,
    baseName: stripped || titleFromId(split.base),
    effort: split.effort,
  };
}

function canonicalId(name: string, variants: Variants): string {
  const bases = Object.values(variants)
    .filter((value): value is string => typeof value === "string")
    .map((value) => splitEffortSuffix(value)?.base ?? value);
  if (bases.length > 0 && bases.every((value) => value === bases[0])) return bases[0];
  return name
    .toLowerCase()
    .replace(/[^a-z0-9.]+/gu, "-")
    .replace(/^-+|-+$/gu, "");
}

function titleFromId(id: string): string {
  return id
    .split("-")
    .map((part) => (part === "gemini" ? "Gemini" : part.charAt(0).toUpperCase() + part.slice(1)))
    .join(" ");
}

function validModelId(id: string): boolean {
  return id.length > 0 && id.length <= 128 && !/[\u0000-\u001f\u007f]/u.test(id);
}
