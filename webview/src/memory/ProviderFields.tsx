import { useState } from "react";
import type {
  MemoryConnectionPatch,
  MemoryConnectionSettings,
  MemoryModelSettings,
  MemoryRolePatch,
  MemoryRoleSettings,
} from "../../../shared/memory";
import { Disclosure } from "./primitives";

const blank: MemoryConnectionSettings = {
  baseUrl: "",
  apiKey: "",
  apiKeyEnv: "",
  hasApiKey: false,
};

export function useConnection(saved: MemoryConnectionSettings) {
  const [url, setUrl] = useState<string>();
  const [key, setKey] = useState<string>();
  const [env, setEnv] = useState<string>();
  const baseUrl = url ?? saved.baseUrl;
  const apiKey = key ?? saved.apiKey;
  const apiKeyEnv = env ?? saved.apiKeyEnv;
  const patch: MemoryConnectionPatch = {};
  if (baseUrl.trim() !== saved.baseUrl) patch.baseUrl = baseUrl.trim();
  if (apiKey.trim() !== saved.apiKey) patch.apiKey = apiKey.trim();
  if (apiKeyEnv.trim() !== saved.apiKeyEnv) patch.apiKeyEnv = apiKeyEnv.trim();
  function resetKey() {
    setKey(undefined);
  }
  function reset() {
    setUrl(undefined);
    setKey(undefined);
    setEnv(undefined);
  }
  return {
    saved,
    baseUrl,
    apiKey,
    apiKeyEnv,
    patch,
    reset,
    resetKey,
    invalid: false,
    setUrl(value: string) {
      setUrl(value === saved.baseUrl ? undefined : value);
    },
    setKey(value: string) {
      setKey(value === saved.apiKey ? undefined : value);
    },
    setEnv(value: string) {
      setEnv(value === saved.apiKeyEnv ? undefined : value);
    },
  };
}

export function ConnectionFields({
  name,
  connection,
}: {
  name: string;
  connection: ReturnType<typeof useConnection>;
}) {
  const c = connection;
  return (
    <div className="mem-form" role="group" aria-label={`${name} connection`}>
      <label className="mem-field">
        Endpoint Base URL
        <input
          type="url"
          className="mem-input"
          placeholder="https://api.example.com/v1"
          value={c.baseUrl}
          onChange={(e) => c.setUrl(e.target.value)}
        />
      </label>
      <div className="mem-form-row">
        <label className="mem-field">
          API key
          <input
            className="mem-input"
            type="text"
            autoComplete="off"
            spellCheck={false}
            placeholder="Optional"
            value={c.apiKey}
            onChange={(e) => c.setKey(e.target.value)}
          />
        </label>
        <label className="mem-field">
          Fallback env variable
          <input
            className="mem-input"
            value={c.apiKeyEnv}
            onChange={(e) => c.setEnv(e.target.value)}
          />
        </label>
      </div>
      <p className="mem-footnote">
        {c.saved.apiKey
          ? "Stored key takes priority. Clearing it enables the fallback, if set."
          : c.saved.hasApiKey
            ? "Using the environment key."
            : "No key configured."}
      </p>
    </div>
  );
}

export function useModel(saved: MemoryModelSettings | MemoryRoleSettings) {
  const [choice, setChoice] = useState<MemoryModelSettings["connection"]>();
  const [model, setModel] = useState<string>();
  const [mode, setMode] = useState<MemoryRoleSettings["mode"]>();
  const custom = (choice ?? saved.connection) === "custom";
  // Public values for a shared role are effective values, never custom defaults.
  const endpoint = useConnection(saved.connection === "custom" ? saved : blank);
  const patch: MemoryRolePatch = custom ? { ...endpoint.patch } : {};
  if (choice && choice !== saved.connection) patch.connection = choice;
  if (model !== undefined && model.trim() !== saved.model) patch.model = model.trim();
  if (mode && "mode" in saved && mode !== saved.mode) patch.mode = mode;
  const online = mode
    ? mode === "openai-compatible"
    : "mode" in saved && saved.mode === "openai-compatible";
  function reset() {
    setChoice(undefined);
    setMode(undefined);
    setModel(undefined);
    endpoint.reset();
  }
  return {
    model: model ?? saved.model,
    setModel(value: string) {
      setModel(value === saved.model ? undefined : value);
    },
    endpoint,
    online,
    custom,
    patch,
    reset,
    invalid: custom && endpoint.invalid,
    selectCustom(value: boolean) {
      endpoint.reset();
      const next = value ? "custom" : "shared";
      setChoice(next === saved.connection ? undefined : next);
    },
    setOnline(value: boolean) {
      if (!value) reset();
      const next = value ? "openai-compatible" : "offline";
      setMode("mode" in saved && saved.mode === next ? undefined : next);
    },
  };
}

export function ModelFields({
  name,
  role,
  description,
}: {
  name: string;
  role: ReturnType<typeof useModel>;
  description?: string;
}) {
  return (
    <div className="mem-form" role="group" aria-label={name}>
      {description && (
        <>
          <label className="mem-check">
            <input
              type="checkbox"
              checked={role.online}
              onChange={(e) => role.setOnline(e.target.checked)}
            />
            Remote {name}
          </label>
          <p className="mem-footnote">{description}</p>
        </>
      )}
      {(!description || role.online) && (
        <>
          <label className="mem-field">
            {name} model
            <input
              className="mem-input"
              value={role.model}
              onChange={(e) => role.setModel(e.target.value)}
            />
          </label>
          <Disclosure
            icon="sliders"
            label={role.custom ? `Custom connection · ${name}` : `Shared connection · ${name}`}
          >
            <label className="mem-check">
              <input
                type="checkbox"
                checked={role.custom}
                onChange={(e) => role.selectCustom(e.target.checked)}
              />
              Use a custom connection
            </label>
            {role.custom && <ConnectionFields name={name} connection={role.endpoint} />}
          </Disclosure>
        </>
      )}
    </div>
  );
}
