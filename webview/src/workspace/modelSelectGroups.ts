import type { ModelOption } from "../domain/client";
import { CODEX_SETUP_VALUE, parseModelId, sameLogicalModel, shortModel } from "./models";

export type FamilyIcon = "claude" | "gemini" | "deepseek" | "kimi" | "codex";

export interface ModelSelectItem {
  id: string;
  backend: string;
  harnessLabel: string;
  familyKey: string;
  familyLabel: string;
  familyIcon?: FamilyIcon;
  fullLabel: string;
  groupedLabel: string;
  contextTag?: string;
  searchText: string;
  isCodexSetup?: boolean;
}

export interface ModelFamilyGroup {
  key: string;
  label: string;
  icon?: FamilyIcon;
  items: ModelSelectItem[];
}

export interface ModelHarnessGroup {
  backend: string;
  label: string;
  count: number;
  families: ModelFamilyGroup[];
}

export interface ModelSelectCatalog {
  harnesses: ModelHarnessGroup[];
  flatItems: ModelSelectItem[];
  showHarness: boolean;
}

const BACKEND_LABELS: Record<string, string> = {
  pi: "𝝿",
  codex: "Codex",
};
const BACKEND_ORDER = ["pi", "codex"];
const GENERIC_PROVIDERS = new Set([
  "antigravity-acp",
  "google-ai-ultra",
  "pi",
  "agy",
  "openrouter",
  "local",
  "custom",
]);

export function harnessLabelFor(backend: string): string {
  const known = BACKEND_LABELS[backend];
  if (known) return known;
  return backend ? backend.charAt(0).toUpperCase() + backend.slice(1) : "Other";
}

function titleProvider(provider: string): string {
  return provider
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

function extractContextTag(rawLabel: string, id: string): { text: string; contextTag?: string } {
  const trimmed = rawLabel.trim();
  const match = /\s*(?:\((1M)\)|\[(1m)\])$/i.exec(trimmed);
  if (match) {
    const base = trimmed.slice(0, match.index).trim();
    return { text: base || trimmed, contextTag: "1M" };
  }
  if (/\[1m\]$/i.test(id)) {
    return { text: trimmed, contextTag: "1M" };
  }
  return { text: trimmed };
}

function classifyFamily(
  id: string,
  backend: string,
  label: string,
): { key: string; label: string; icon?: FamilyIcon } {
  if (backend === "codex") {
    return { key: "codex", label: "Codex", icon: "codex" };
  }
  const slash = id.lastIndexOf("/");
  const provider = slash < 0 ? "" : id.slice(0, slash);
  const slug = slash < 0 ? id : id.slice(slash + 1);
  const lowerProvider = provider.toLowerCase();
  const lowerSlug = slug.toLowerCase();
  const lowerLabel = label.toLowerCase();

  if (
    lowerProvider.includes("anthropic") ||
    /(?:^|[-_])claude(?:[-_\s]|$)/.test(lowerSlug) ||
    /^claude\b/.test(lowerLabel)
  ) {
    return { key: "claude", label: "Claude", icon: "claude" };
  }
  if (
    lowerProvider.startsWith("google") ||
    /(?:^|[-_])gemini(?:[-_\s]|$)/.test(lowerSlug) ||
    /^gemini\b/.test(lowerLabel)
  ) {
    return { key: "gemini", label: "Gemini", icon: "gemini" };
  }
  if (
    lowerProvider.includes("deepseek") ||
    /(?:^|[-_])deepseek(?:[-_\s]|$)/.test(lowerSlug) ||
    /^deepseek\b/.test(lowerLabel)
  ) {
    return { key: "deepseek", label: "DeepSeek", icon: "deepseek" };
  }
  if (
    lowerProvider.includes("kimi") ||
    lowerProvider.includes("moonshot") ||
    /(?:^|[-_])kimi(?:[-_\s]|$)/.test(lowerSlug) ||
    /^kimi\b/.test(lowerLabel)
  ) {
    return { key: "kimi", label: "Kimi", icon: "kimi" };
  }
  if (
    lowerProvider.includes("openai") ||
    lowerProvider.includes("codex") ||
    /^(?:gpt-|o[134](?:-|$)|codex)/.test(lowerSlug) ||
    /^(?:openai\b|gpt-|o[134](?:[-\s]|$))/.test(lowerLabel)
  ) {
    return { key: "openai", label: "OpenAI", icon: "codex" };
  }
  if (provider && !GENERIC_PROVIDERS.has(lowerProvider)) {
    return { key: `provider:${lowerProvider}`, label: titleProvider(provider) };
  }
  return { key: "other", label: "Other" };
}

function stripFamilyPrefix(label: string, familyKey: string, familyLabel: string): string {
  let stripped = label;
  if (familyKey === "claude") {
    stripped = label.replace(/^claude[\s-]+/i, "");
  } else if (familyKey === "gemini") {
    stripped = /^gemini\s+4\s+(?=(?:carbon|hydrogen|neon)\b)/i.test(label)
      ? label.replace(/^gemini\s+4\s+/i, "")
      : label.replace(/^gemini[\s-]+/i, "");
  } else if (familyKey === "deepseek") {
    stripped = label.replace(/^deepseek[\s-]+/i, "");
  } else if (familyKey === "kimi") {
    stripped = label.replace(/^kimi[\s-]+/i, "");
  } else if (familyKey === "openai" || familyKey === "codex") {
    stripped = label.replace(/^openai[\s-]+/i, "");
  } else if (familyKey.startsWith("provider:")) {
    const escaped = familyLabel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    stripped = label.replace(new RegExp(`^${escaped}[\\s-]+`, "i"), "");
  }
  const trimmed = stripped.trim();
  return trimmed || label;
}

function disambiguateHarnessItems(items: ModelSelectItem[]) {
  const byKey = new Map<string, ModelSelectItem[]>();
  for (const item of items) {
    if (item.isCodexSetup) continue;
    const key = `${item.familyKey}\0${item.groupedLabel.toLowerCase()}\0${item.contextTag ?? ""}`;
    const list = byKey.get(key) ?? [];
    list.push(item);
    byKey.set(key, list);
  }
  for (const group of byKey.values()) {
    if (group.length <= 1) continue;
    const parsed = group.map((item) => parseModelId(item.id));
    const providers = new Set(parsed.map((p) => p.provider));
    const dates = new Set(parsed.map((p) => p.date));
    const counts = new Map<string, number>();
    const nextLabels = group.map((item, idx) => {
      const { provider, date } = parsed[idx];
      const detail = [providers.size > 1 && provider, dates.size > 1 && date]
        .filter(Boolean)
        .join(", ");
      const grouped = detail ? `${item.groupedLabel} (${detail})` : item.groupedLabel;
      const full = detail ? `${item.fullLabel} (${detail})` : item.fullLabel;
      counts.set(grouped, (counts.get(grouped) ?? 0) + 1);
      return { grouped, full };
    });
    group.forEach((item, idx) => {
      const { grouped, full } = nextLabels[idx];
      if ((counts.get(grouped) ?? 0) > 1) {
        item.groupedLabel = item.id;
        item.fullLabel = item.id;
      } else {
        item.groupedLabel = grouped;
        item.fullLabel = full;
      }
      item.searchText =
        `${item.groupedLabel} ${item.fullLabel} ${item.familyLabel} ${item.contextTag ?? ""}`.toLowerCase();
    });
  }
}

export function buildModelSelectCatalog(
  models: readonly ModelOption[],
  showCodexSetup = false,
  codexSetupLabel = "Codex (not signed in)",
): ModelSelectCatalog {
  const byBackend = new Map<string, ModelOption[]>();
  for (const model of models) {
    const list = byBackend.get(model.backend) ?? [];
    list.push(model);
    byBackend.set(model.backend, list);
  }

  const backends: string[] = [];
  for (const known of BACKEND_ORDER) {
    if (byBackend.has(known) || (known === "codex" && showCodexSetup)) {
      backends.push(known);
    }
  }
  for (const backend of byBackend.keys()) {
    if (!backends.includes(backend)) backends.push(backend);
  }

  const harnesses: ModelHarnessGroup[] = [];
  const flatItems: ModelSelectItem[] = [];

  for (const backend of backends) {
    const label = harnessLabelFor(backend);
    const list = byBackend.get(backend) ?? [];
    const includeCodexSetup = backend === "codex" && showCodexSetup;
    if (list.length === 0 && !includeCodexSetup) continue;

    const harnessItems: ModelSelectItem[] = list.map((model) => {
      const raw = model.label?.trim() || shortModel(model.id);
      const { text, contextTag } = extractContextTag(raw, model.id);
      const family = classifyFamily(model.id, backend, text);
      const groupedLabel = stripFamilyPrefix(text, family.key, family.label);
      return {
        id: model.id,
        backend,
        harnessLabel: label,
        familyKey: family.key,
        familyLabel: family.label,
        familyIcon: family.icon,
        fullLabel: text,
        groupedLabel,
        contextTag,
        searchText: `${groupedLabel} ${text} ${family.label} ${contextTag ?? ""}`.toLowerCase(),
      };
    });

    disambiguateHarnessItems(harnessItems);

    const familyMap = new Map<string, ModelFamilyGroup>();
    const appendToFamily = (item: ModelSelectItem) => {
      let group = familyMap.get(item.familyKey);
      if (!group) {
        group = {
          key: item.familyKey,
          label: item.familyLabel,
          icon: item.familyIcon,
          items: [],
        };
        familyMap.set(item.familyKey, group);
      }
      group.items.push(item);
    };

    for (const item of harnessItems) appendToFamily(item);
    if (includeCodexSetup) {
      appendToFamily({
        id: CODEX_SETUP_VALUE,
        backend: "codex",
        harnessLabel: label,
        familyKey: "codex",
        familyLabel: "Codex",
        familyIcon: "codex",
        fullLabel: codexSetupLabel,
        groupedLabel: codexSetupLabel,
        searchText: codexSetupLabel.toLowerCase(),
        isCodexSetup: true,
      });
    }

    const families = [...familyMap.values()];
    harnesses.push({
      backend,
      label,
      count: harnessItems.length,
      families,
    });
    for (const family of families) {
      flatItems.push(...family.items);
    }
  }

  return {
    harnesses,
    flatItems,
    showHarness: harnesses.length > 1,
  };
}

export function findSelectedModelItem(
  items: readonly ModelSelectItem[],
  value: string,
): ModelSelectItem | undefined {
  if (!value) return undefined;
  return (
    items.find((item) => item.id === value) ??
    items.find((item) => sameLogicalModel(item.id, value))
  );
}
