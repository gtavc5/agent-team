import { useLayoutEffect, useState } from "react";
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
  apiKeyEnv: "",
  hasApiKey: false,
  hasStoredApiKey: false,
};

function origin(url: string) {
  return URL.parse(url)?.origin;
}

export function useConnection(saved: MemoryConnectionSettings) {
  const [url, setUrl] = useState<string>();
  const [env, setEnv] = useState<string>();
  const [action, setAction] = useState("keep");
  const [key, setKey] = useState("");
  const baseUrl = url ?? saved.baseUrl;
  const moved = !!saved.baseUrl && origin(baseUrl) !== origin(saved.baseUrl);
  const apiKeyEnv = env ?? (moved ? "" : saved.apiKeyEnv);
  const needsDecision = moved && saved.hasStoredApiKey && action === "keep";
  const oldEnv = moved && !!apiKeyEnv.trim() && apiKeyEnv.trim() === saved.apiKeyEnv;
  const patch: MemoryConnectionPatch = {};
  if (baseUrl.trim() !== saved.baseUrl) patch.baseUrl = baseUrl.trim();
  if (apiKeyEnv.trim() !== saved.apiKeyEnv) patch.apiKeyEnv = apiKeyEnv.trim();
  if (action === "clear") patch.apiKey = "";
  else if (key.trim()) patch.apiKey = key.trim();
  function resetKey() {
    setAction("keep");
    setKey("");
  }
  // A refresh may change the destination while a write-only key is being edited.
  useLayoutEffect(() => {
    resetKey();
    setEnv(undefined);
  }, [saved.baseUrl]);
  function reset() {
    setUrl(undefined);
    setEnv(undefined);
    resetKey();
  }
  return {
    saved,
    baseUrl,
    apiKeyEnv,
    key,
    action,
    moved,
    oldEnv,
    needsDecision,
    patch,
    reset,
    resetKey,
    invalid: needsDecision || oldEnv || (action === "replace" && !key.trim()),
    setUrl(value: string) {
      if (origin(value) !== origin(baseUrl)) {
        resetKey();
        setEnv(undefined);
      }
      setUrl(value === saved.baseUrl ? undefined : value);
    },
    setEnv(value: string) {
      setEnv(!moved && value === saved.apiKeyEnv ? undefined : value);
    },
    setKey,
    setAction(value: string) {
      setAction(value);
      setKey("");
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
        {c.saved.hasStoredApiKey && (
          <label className="mem-field">
            Stored key
            <select
              className="mem-select"
              value={c.action}
              onChange={(e) => c.setAction(e.target.value)}
            >
              <option value="keep" disabled={c.moved}>
                Keep
              </option>
              <option value="replace">Replace</option>
              <option value="clear">Clear</option>
            </select>
          </label>
        )}
        {(!c.saved.hasStoredApiKey || c.action === "replace") && (
          <label className="mem-field">
            API key (write only)
            <input
              className="mem-input"
              type="password"
              autoComplete="new-password"
              placeholder={c.saved.hasStoredApiKey ? "Enter replacement" : "Optional"}
              value={c.key}
              onChange={(e) => c.setKey(e.target.value)}
            />
          </label>
        )}
        <label className="mem-field">
          Fallback env variable
          <input
            className="mem-input"
            value={c.apiKeyEnv}
            onChange={(e) => c.setEnv(e.target.value)}
          />
        </label>
      </div>
      {c.moved ? (
        <p className="mem-warnings">
          New origin. {c.needsDecision && "Replace or clear the stored key. "}Use a different
          environment variable or leave it blank.
        </p>
      ) : (
        <p className="mem-footnote">
          {c.saved.hasStoredApiKey
            ? "Stored key takes priority. Clearing it enables the fallback, if set."
            : c.saved.hasApiKey
              ? "Using the environment key."
              : "No key configured."}
        </p>
      )}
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
