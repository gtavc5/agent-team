import type { ProjectsConfig } from "../config/config";
import { catalogMatch, splitAcpEffortModel } from "../../../shared/models";
import { PiProviderAdapter } from "./acp/adapter";

import type { DiagnosticIssue } from "../../../shared/workspace-types";
export type { DiagnosticIssue };

export interface ModelDiscoveryIssue extends DiagnosticIssue {
  stage: "model-discovery" | "model-selection";
  code:
    | "pi_disabled"
    | "pi_cli_missing"
    | "pi_unauthenticated"
    | "pi_models_filtered"
    | "pi_catalog_failed"
    | "codex_cli_missing"
    | "codex_unauthenticated"
    | "codex_auth_failed"
    | "no_models_available"
    | "invalid_explicit_model"
    | "configured_model_unavailable";
  source:
    | "pi"
    | "pi-cli"
    | "pi-catalog"
    | "codex-cli"
    | "codex-account"
    | "model-catalog"
    | "request.model"
    | "agent_presets.model"
    | "projects.disabled_models"
    | "projects.model";
}

export class ModelSelectionError extends Error {
  constructor(readonly issue: ModelDiscoveryIssue) {
    super(`${issue.impact} ${issue.nextStep}`);
    this.name = "ModelSelectionError";
  }
}

export function invalidExplicitModel(
  source: "request.model" | "agent_presets.model",
): ModelSelectionError {
  return new ModelSelectionError({
    stage: "model-selection",
    code: "invalid_explicit_model",
    // Invalid model input might be a pasted credential, not a model ID.
    value: null,
    source,
    impact: "The selected model is not in the available model catalog.",
    nextStep: "Choose an available model or check the provider setup.",
  });
}

export function noModelsAvailable(): ModelSelectionError {
  return new ModelSelectionError({
    stage: "model-discovery",
    code: "no_models_available",
    value: null,
    source: "model-catalog",
    impact: "No models are available to start a session.",
    nextStep: "Set up Pi with a provider or sign in to Codex, then check the model catalog.",
  });
}

/** Resolve a configured or requested model against the catalog, canonicalizing legacy
 * effort-qualified ACP IDs while preserving exact physical Gemini pool IDs. */
export function canonicalizeModelId(models: readonly string[], model: string): string | undefined {
  const matched = catalogMatch(models, model);
  if (!matched) return undefined;
  const legacy = splitAcpEffortModel(model);
  if (legacy) {
    // A legacy provider-qualified reference must not switch Gemini lanes merely
    // because pool priority put the alternate provider first.
    if (models.includes(legacy.model)) return legacy.model;
    if (!splitAcpEffortModel(matched)) return matched;
    // A single physical variant remains valid only for that exact advertised
    // tier, not for another effort or an unqualified canonical default.
    return matched === model || splitAcpEffortModel(matched)?.effort === legacy.effort
      ? matched
      : undefined;
  }
  // logicalModelKey also matches a canonical family to a lone physical variant.
  // Such a variant is not a canonical default; preserve the existing fallback
  // and diagnostic instead of accepting a model Pi cannot select by that ID.
  return splitAcpEffortModel(matched) ? undefined : model;
}

export function selectDefaultModel(
  models: readonly string[],
  configured: string | undefined,
): string | undefined {
  const selected = configured ? canonicalizeModelId(models, configured) : undefined;
  if (selected) return selected;
  return PiProviderAdapter.preferredModel(models);
}

function matchesModelPattern(model: string, pattern: string): boolean {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  return new RegExp("^" + escaped.replaceAll("*", ".*").replaceAll("?", ".") + "$").test(model);
}

// Model IDs aren't paths. Wildcards span providers and [1m] is literal.
// Check both raw and canonical ACP base IDs so canonicalization cannot bypass exclusions.
export function projectModelDisabled(model: string | undefined, config?: ProjectsConfig) {
  if (model === undefined || !config?.disabled_models?.length) return false;
  const canonical = splitAcpEffortModel(model)?.model;
  return config.disabled_models.some(
    (pattern) =>
      matchesModelPattern(model, pattern) ||
      (canonical !== undefined && matchesModelPattern(canonical, pattern)),
  );
}

export function projectModelCatalog(ids: string[], config?: ProjectsConfig) {
  const models = ids.filter((id) => !projectModelDisabled(id, config));
  const configured = projectModelDisabled(config?.model, config) ? undefined : config?.model;
  const configuredModel = configured ? canonicalizeModelId(models, configured) : undefined;
  const defaultModel = configuredModel ?? PiProviderAdapter.preferredModel(models);
  return { models, defaultModel, configuredModel, allExcluded: ids.length > 0 && !models.length };
}
