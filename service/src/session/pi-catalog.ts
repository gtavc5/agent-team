import { statelessPiReplay } from "./pi-token-estimate";
import { bundledProvider, providerCapabilities } from "./acp/capabilities";
import * as path from "node:path";
import { readJson } from "../storage/atomic-write";
import type { PiRpcClient, Payload } from "./pi-rpc";
import type { CommandInfo, SessionConfig } from "./types";
import type { PiAvailableModel } from "../config/presets";

export class PiModelsFilteredError extends Error {}

type Model = Payload<"get_available_models">["models"][number];
type Commands = Payload<"get_commands">["commands"];

// Pi handles /compact inside its RPC loop without advertising it in get_commands.
const compact: CommandInfo = {
  name: "compact",
  source: "pi",
  description: "Compact conversation context",
  argumentHint: "[instructions]",
};

const hiddenExtensions = new Set([
  "pi-subagents-bridge",
  "prompt-workflow",
  "quota",
  "gemini-acp",
  "antigravity-acp",
  "yaat-reload",
]);

const levels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

function metadata(model: Model): PiAvailableModel {
  const { id: modelId, provider, name, contextWindow, reasoning, thinkingLevelMap: map } = model;
  const id = `${provider}/${modelId}`;
  // Standard reasoning tiers default to enabled unless explicitly mapped to null;
  // extended tiers (xhigh, max) require an explicit provider mapping entry.
  const effortLevels = reasoning
    ? levels.filter(
        (l) => map?.[l] !== null && ((l !== "xhigh" && l !== "max") || map?.[l] !== undefined),
      )
    : ["off"];
  const variants =
    providerCapabilities(provider).variantEfforts && map
      ? Object.values(map).filter((v): v is string => typeof v === "string" && v.length > 0)
      : [];
  return {
    id,
    modelId,
    provider,
    name,
    contextWindow,
    reasoning,
    effortLevels,
    ...(variants.length > 0 && { variants }),
  };
}

export class PiCatalog {
  private agentDir?: string;
  private available: PiAvailableModel[] = [];
  private filtered?: PiAvailableModel[];
  private replayModels = new Set<string>();
  // Maps canonical model ID -> (advertised ACP variant ID -> reasoning effort).
  private variantLevels = new Map<string, Map<string, string>>();
  applied?: string;
  effort?: string;
  levels?: string[];
  commands: CommandInfo[] = [];

  get displayCommands() {
    return this.commands.filter(
      ({ source, name }) =>
        source !== "extension" || (!name.startsWith("subagents-") && !hiddenExtensions.has(name)),
    );
  }

  load(models: Model[], commands: Commands, agentDir: string, catalogOnly?: boolean) {
    const native = commands.map((c) => {
      const { name, source, description = "" } = c;
      return { name, source, description, argumentHint: "" };
    });
    this.commands = [compact, ...native];

    this.agentDir = agentDir;
    this.available = models.map(metadata);
    this.variantLevels = new Map();
    for (const model of models) {
      if (!providerCapabilities(model.provider).variantEfforts || !model.thinkingLevelMap) continue;
      const byVariant = new Map<string, string>();
      for (const level of levels) {
        const variant = model.thinkingLevelMap[level];
        if (typeof variant === "string" && variant.length > 0 && !byVariant.has(variant))
          byVariant.set(variant, level);
      }
      if (byVariant.size) this.variantLevels.set(`${model.provider}/${model.id}`, byVariant);
    }
    this.replayModels = new Set(
      models
        .filter(
          ({ provider, api }) =>
            statelessPiReplay(provider, api) ||
            (provider === bundledProvider.id && api === bundledProvider.id),
        )
        .map(({ provider, id }) => `${provider}/${id}`),
    );
    this.invalidateFilter();
    if (catalogOnly && models.length && !this.models.length)
      throw new PiModelsFilteredError("No Pi models matched enabledModels");
  }

  // A config reload changes the allowlist without restarting the live Pi process.
  invalidateFilter() {
    this.filtered = undefined;
  }

  get models() {
    if (this.filtered) return this.filtered;
    if (!this.agentDir) return this.available;
    const { enabledModels: filters } =
      readJson<{ enabledModels?: unknown }>(this.agentDir, "settings.json") ?? {};
    if (Array.isArray(filters) && filters.length) {
      // path.matchesGlob treats '/' as a directory separator, so flatten provider/model
      // separators first so a single '*' wildcard can span across 'provider/model'.
      const flat = (id: string) => id.replaceAll("/", ":");
      const patterns = filters.filter((p): p is string => typeof p === "string");
      const exact = new Set(patterns);
      const match = (id: string) => patterns.some((p) => path.matchesGlob(flat(id), flat(p)));
      // Let an exact legacy effort-qualified ACP pin match the canonical model whose
      // thinkingLevelMap advertises that variant ID without expanding globs over variants.
      const matchVariant = (m: PiAvailableModel) => {
        const variants = this.variantLevels.get(m.id);
        if (!variants) return false;
        for (const variant of variants.keys()) {
          if (exact.has(`${m.provider}/${variant}`) || exact.has(variant)) return true;
        }
        return false;
      };
      this.filtered = this.available.filter(
        (m) => match(m.id) || match(m.modelId) || matchVariant(m),
      );
    } else this.filtered = this.available;
    return this.filtered;
  }

  replaysContext(id: string) {
    return this.replayModels.has(id);
  }

  /** Resolve a requested model ID (including legacy effort-qualified ACP variant IDs)
   * against the currently enabled catalog, returning any effort implied by the variant. */
  resolve(
    id = this.applied,
    effort?: string,
  ): { model: PiAvailableModel; effort?: string } | undefined {
    if (!id) return undefined;
    const exact = this.models.find((m) => m.id === id || m.modelId === id);
    if (exact) return { model: exact };
    for (const m of this.models) {
      const variants = this.variantLevels.get(m.id);
      if (!variants) continue;
      const matched =
        (id.startsWith(`${m.provider}/`)
          ? variants.get(id.slice(m.provider.length + 1))
          : undefined) ?? (!id.includes("/") ? variants.get(id) : undefined);
      if (matched) return { model: m, effort: matched };
    }
    // Reverse fallback when an account only advertises a single effort-qualified variant ID.
    if (effort) {
      const single = this.models.find(
        (m) => m.id === `${id}-${effort}` || m.modelId === `${id}-${effort}`,
      );
      if (single) return { model: single, effort };
    }
    return undefined;
  }

  find(id = this.applied) {
    return this.resolve(id)?.model;
  }

  constructor(
    private config: SessionConfig,
    private clear: (warning: string) => void,
  ) {}

  validate() {
    const config = this.config;
    const { effort } = config;
    if (effort && this.levels?.length && !this.levels.includes(effort)) {
      delete config.effort;
      this.clear(`${this.applied} has no effort ${effort}; using ${this.effort}.`);
    }
  }

  async apply(
    rpc: PiRpcClient,
    route?: { model: string; effort?: string },
    isCurrent?: () => boolean,
  ) {
    const guard = () => {
      if (isCurrent && !isCurrent()) throw new Error("Pi startup identity mismatch");
    };
    const config = route ?? this.config;
    const resolved = this.resolve(config.model, config.effort);
    const m = resolved?.model;
    if (config.model && !m && (route || config.model !== this.applied))
      throw Error(`Pi model not available: ${config.model}`);
    if (!route && m && config.model && m.id !== config.model) {
      config.model = m.id;
      if (!config.effort && resolved?.effort) config.effort = resolved.effort;
    }
    const desiredEffort = config.effort ?? resolved?.effort;
    const changingModel = m && config.model && m.id !== this.applied;
    if (changingModel) {
      const selected = await rpc.call("set_model", { provider: m.provider, modelId: m.modelId });
      guard();
      // A native model change selects its own effective thinking level.
      this.effort = this.levels = undefined;
      this.applied = route ? selected && `${selected.provider}/${selected.id}` : m.id;
      if (this.applied !== m.id) throw Error(`Pi did not select model ${m.id}`);
    }
    if (!this.levels && (route || changingModel)) {
      this.levels = (await rpc.call("get_available_thinking_levels"))?.levels;
      guard();
    }
    if (route?.effort && !this.levels?.includes(route.effort))
      throw Error(`Pi model ${this.applied} has no effort ${route.effort}`);
    if (!route) {
      if (this.effort === undefined && desiredEffort && !this.levels?.includes(desiredEffort)) {
        this.effort = (await rpc.call("get_state")).thinkingLevel;
        guard();
      }
      this.validate();
    }
    const effectiveEffort = route ? desiredEffort : config.effort;
    if (effectiveEffort && effectiveEffort !== this.effort) {
      const requested = effectiveEffort;
      await rpc.call("set_thinking_level", { level: requested });
      guard();
      this.effort = route ? undefined : requested;
    }
    if (this.effort === undefined) {
      this.effort = (await rpc.call("get_state")).thinkingLevel;
      guard();
    }
    if (route?.effort && this.effort !== route.effort)
      throw Error(`Pi did not select effort ${route.effort} for ${this.applied}`);
  }
}
