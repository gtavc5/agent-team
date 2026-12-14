export const PI_PROVIDER_APIS = [
  "openai-completions",
  "openai-responses",
  "anthropic-messages",
  "google-generative-ai",
  "mmsp",
] as const;

export type PiProviderApi = (typeof PI_PROVIDER_APIS)[number];

export interface PiModelConfigEntry {
  id: string;
  name: string;
  reasoning: boolean;
  vision: boolean;
  contextWindow: number;
  maxTokens: number;
}

export interface PiProviderConfigEntry {
  id: string;
  name: string;
  baseUrl: string;
  api: PiProviderApi;
  authHeader: boolean;
  hasApiKey: boolean;
  apiKeyMasked: string;
  /** Optional new API key when creating or updating; omit or leave empty to keep existing key. */
  apiKey?: string;
  models: PiModelConfigEntry[];
}

export interface SettingsPresetEntry {
  name: string;
  avatar: string;
  color: string;
  model: string;
  effort: string;
  when_to_use: string;
}

export interface SettingsSnapshot {
  providers: PiProviderConfigEntry[];
  projects: {
    model: string;
    effort: string;
  };
  pi: {
    offline: boolean;
  };
  proxy: {
    http_proxy: string;
    https_proxy: string;
    no_proxy: string;
  };
  presets: SettingsPresetEntry[];
  availableAvatars: string[];
}

export interface SettingsUpdatePayload {
  providers: PiProviderConfigEntry[];
  projects: {
    model: string;
    effort: string;
  };
  pi: {
    offline: boolean;
  };
  proxy: {
    http_proxy: string;
    https_proxy: string;
    no_proxy: string;
  };
  presets: SettingsPresetEntry[];
}

export interface ProviderProbeRequest {
  providerId?: string;
  baseUrl: string;
  apiKey?: string;
}

export interface ProviderProbeResponse {
  models: Array<{ id: string; name: string }>;
}
