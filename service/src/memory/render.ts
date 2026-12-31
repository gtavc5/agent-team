import { createHash } from "node:crypto";
import type { MemoryTrack } from "../../../shared/memory";

export interface PromptRenderableCard {
  id: string;
  track: MemoryTrack;
  title: string;
  content: string;
  scopeCondition: string;
  asOf: string | null;
  asOfRange: string | null;
}

/**
 * Render a memory card for model-facing prompts.
 * Invariant: NEVER include `source_ids`, `memory_lineage`, `import_record_key`,
 * or receipt arrays in model-facing prompt output.
 */
export function renderCardForPrompt(card: PromptRenderableCard): string {
  const lines: string[] = [];
  const title = card.title.trim();
  const content = card.content.trim();
  const scope = card.scopeCondition.trim();
  const range = (card.asOfRange ?? card.asOf ?? "").trim();

  if (title) lines.push(title);
  if (content) lines.push(content);
  if (scope) {
    lines.push(card.track === "behavior" ? `适用边界：${scope}` : scope);
  }
  if (range) lines.push(range);
  return lines.join("\n");
}

/** Canonical text fed to the embedder and lexical search index. */
export function cardIndexText(
  card: Pick<PromptRenderableCard, "title" | "content" | "scopeCondition">,
): string {
  return [card.title.trim(), card.content.trim(), card.scopeCondition.trim()]
    .filter(Boolean)
    .join("\n");
}

export function cardContentHash(
  card: Pick<PromptRenderableCard, "title" | "content" | "scopeCondition" | "track">,
): string {
  return createHash("sha256")
    .update(
      `${card.track}\0${card.title.trim()}\0${card.content.trim()}\0${card.scopeCondition.trim()}`,
    )
    .digest("hex");
}
