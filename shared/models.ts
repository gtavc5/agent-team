// These exact slugs have the same model identity across the two quota pools.
export const sharedGeminiSlug = (id: string) =>
  /^(?:antigravity-acp|google-ai-ultra)\/(gemini-(?:4-(?:neon|hydrogen|carbon)|helium))$/.exec(
    id,
  )?.[1];

const EFFORT_SUFFIX = /^(.*)-(low|medium|high|xhigh)$/;

export type AcpEffortTier = "low" | "medium" | "high" | "xhigh";

/** Split legacy effort-qualified Antigravity ACP model IDs into canonical model + effort. */
export function splitAcpEffortModel(
  id: string,
): { model: string; effort: AcpEffortTier } | undefined {
  if (!id.startsWith("antigravity-acp/")) return undefined;
  const match = EFFORT_SUFFIX.exec(id);
  if (!match?.[1] || !match[2]) return undefined;
  return { model: match[1], effort: match[2] as AcpEffortTier };
}

// Comparison only: keep the selected provider-qualified ID for storage and dispatch.
export function logicalModelKey(id: string): string {
  const base = splitAcpEffortModel(id)?.model ?? id;
  const slug = sharedGeminiSlug(base);
  return slug ? `antigravity-acp/${slug}` : base;
}

export function sameLogicalModel(a: string | undefined, b: string): boolean {
  return a !== undefined && logicalModelKey(a) === logicalModelKey(b);
}

export function catalogMatch(ids: readonly string[], selected: string): string | undefined {
  if (ids.includes(selected)) return selected;
  return ids.find((id) => sameLogicalModel(id, selected));
}

/** Collapse logically identical models (e.g. shared Gemini 4 quota pools) while keeping
 * caller ordering and preferring exact IDs in `preferredIds` when present. */
export function dedupeLogicalModels<T extends { id: string }>(
  models: readonly T[],
  preferredIds?: readonly string[],
): T[] {
  const preferred = preferredIds?.length ? new Set(preferredIds) : undefined;
  const indexByKey = new Map<string, number>();
  const out: T[] = [];
  for (const model of models) {
    const key = logicalModelKey(model.id);
    const existing = indexByKey.get(key);
    if (existing === undefined) {
      indexByKey.set(key, out.length);
      out.push(model);
    } else if (preferred?.has(model.id) && !preferred.has(out[existing].id)) {
      out[existing] = model;
    }
  }
  return out;
}

/** Normalize legacy effort-qualified ACP/subagent model IDs so cards do not render duplicate effort. */
export function normalizeSubagentModel(
  model?: string,
  effort?: string,
): { model?: string; effort?: string } {
  if (!model) return { model, effort };
  const acp = splitAcpEffortModel(model);
  if (acp) return { model: acp.model, effort: effort ?? acp.effort };
  const match = !model.includes("/") ? EFFORT_SUFFIX.exec(model) : null;
  if (
    match?.[1] &&
    match[2] &&
    (match[1].startsWith("claude-") ||
      match[1].startsWith("gemini-") ||
      effort?.toLowerCase() === match[2])
  ) {
    return { model: match[1], effort: effort ?? match[2] };
  }
  return { model, effort };
}

/** Parses a model ID into provider, snapshot date, and short display label. */
export function parseModelId(id: string) {
  const suffix = id.match(/\[1m\]$/i)?.[0] ?? "";
  const raw = suffix ? id.slice(0, -suffix.length) : id;
  const slash = raw.lastIndexOf("/");
  const provider = slash < 0 ? "" : raw.slice(0, slash);
  const name = raw.slice(slash + 1);
  const date = name.match(/-(\d{8})$/)?.[1] ?? "";
  const base = (date ? name.slice(0, -date.length - 1) : name)
    .replace(/^claude-/, "")
    .replace(/-(\d+)-(\d+)(?=-|$)/, " $1.$2")
    .replace(/-/g, " ");
  return { id, provider, date, short: suffix ? `${base} ${suffix}` : base };
}

/** Returns the human-friendly short name for a model ID. */
export function shortModel(id: string): string {
  return parseModelId(id).short;
}
