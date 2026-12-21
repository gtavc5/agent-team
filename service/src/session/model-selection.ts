import type { ProjectsConfig } from "../config/config";
import { catalogMatch } from "../../../shared/models";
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

export function selectDefaultModel(
  models: readonly string[],
  configured: string | undefined,
): string | undefined {
  if (configured && catalogMatch(models, configured)) return configured;
  return PiProviderAdapter.preferredModel(models);
}

// Model IDs aren't paths. Wildcards span providers and [1m] is literal.
export function projectModelDisabled(model: string | undefined, config?: ProjectsConfig) {
  return (
    model !== undefined &&
    config?.disabled_models?.some((pattern) => {
      const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&");
      return new RegExp("^" + escaped.replaceAll("*", ".*").replaceAll("?", ".") + "$").test(model);
    })
  );
}

export function projectModelCatalog(ids: string[], config?: ProjectsConfig) {
  const models = ids.filter((id) => !projectModelDisabled(id, config));
  const configured = projectModelDisabled(config?.model, config) ? undefined : config?.model;
  const defaultModel = selectDefaultModel(models, configured);
  return { models, defaultModel, allExcluded: ids.length > 0 && !models.length };
}
