import type { CodexAuthState, ModelOption } from "../domain/client";
export {
  dedupeLogicalModels,
  logicalModelKey,
  normalizeSubagentModel,
  parseModelId,
  sameLogicalModel,
  shortModel,
} from "../../../shared/models";

export const CODEX_SETUP_VALUE = "__codex_setup__";

export function isCodexSetup(value: string): boolean {
  return value === CODEX_SETUP_VALUE;
}

export function needsCodexSetup(auth?: CodexAuthState | null): boolean {
  return !!auth?.cliAvailable && !auth.authenticated;
}

export function usableModels(models: ModelOption[], auth?: CodexAuthState | null): ModelOption[] {
  return auth && !auth.authenticated ? models.filter((m) => m.backend !== "codex") : models;
}
