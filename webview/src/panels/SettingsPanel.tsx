import { useCallback, useEffect, useId, useMemo, useState } from "react";
import { Icon } from "../ui/Icon";
import {
  PI_PROVIDER_APIS,
  type PiModelConfigEntry,
  type PiProviderApi,
  type PiProviderConfigEntry,
  type ProviderProbeResponse,
  type SettingsPresetEntry,
  type SettingsSnapshot,
  type SettingsUpdatePayload,
} from "../../../shared/settings";
import type { ModelOption } from "../domain/client";
import { usePanelT } from "../ui/i18n/panels";
import { SegmentedControl } from "../ui/SegmentedControl";
import "./settings.css";

type SettingsTab = "providers" | "presets" | "runtime";

const EFFORT_OPTIONS = ["", "low", "medium", "high", "xhigh"] as const;

export interface SettingsPanelProps {
  serverModels?: readonly ModelOption[];
  onSaved?: (message: string) => void;
}

function toPayload(snapshot: SettingsSnapshot): SettingsUpdatePayload {
  return {
    providers: snapshot.providers.map((p) => ({
      ...p,
      models: p.models.map((m) => ({ ...m })),
    })),
    projects: { ...snapshot.projects },
    pi: { ...snapshot.pi },
    proxy: { ...snapshot.proxy },
    presets: snapshot.presets.map((preset) => ({ ...preset })),
  };
}

export function SettingsPanel({ serverModels = [], onSaved }: SettingsPanelProps) {
  const t = usePanelT();
  const modelListId = useId();
  const avatarListId = useId();

  const [tab, setTab] = useState<SettingsTab>("providers");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [probingIndex, setProbingIndex] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [banner, setBanner] = useState<string | null>(null);
  const [dirty, setDirty] = useState(false);
  const [collapsedProviders, setCollapsedProviders] = useState<Record<number, boolean>>({});

  const [providers, setProviders] = useState<PiProviderConfigEntry[]>([]);
  const [projects, setProjects] = useState({ model: "", effort: "" });
  const [pi, setPi] = useState({ offline: true });
  const [proxy, setProxy] = useState({ http_proxy: "", https_proxy: "", no_proxy: "" });
  const [presets, setPresets] = useState<SettingsPresetEntry[]>([]);
  const [availableAvatars, setAvailableAvatars] = useState<string[]>([]);

  const applySnapshot = useCallback((snap: SettingsSnapshot) => {
    const cloned = toPayload(snap);
    setProviders(cloned.providers);
    setProjects(cloned.projects);
    setPi(cloned.pi);
    setProxy(cloned.proxy);
    setPresets(cloned.presets);
    setAvailableAvatars(snap.availableAvatars ?? []);
    setDirty(false);
  }, []);

  const fetchSettings = useCallback(async () => {
    setLoading(true);
    setError(null);
    setBanner(null);
    try {
      const res = await fetch("api/settings", {
        method: "GET",
        headers: { Accept: "application/json" },
      });
      const data = (await res.json()) as SettingsSnapshot & { error?: string };
      if (!res.ok) {
        throw new Error(data?.error || `HTTP ${res.status}`);
      }
      applySnapshot(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [applySnapshot]);

  useEffect(() => {
    void fetchSettings();
  }, [fetchSettings]);

  const allModelIds = useMemo(() => {
    const ids = new Set<string>();
    for (const p of providers) {
      const prefix = p.id.trim();
      for (const m of p.models) {
        const mid = m.id.trim();
        if (prefix && mid) ids.add(`${prefix}/${mid}`);
      }
    }
    for (const sm of serverModels) {
      if (sm.id) ids.add(sm.id);
    }
    return [...ids].sort((a, b) => a.localeCompare(b));
  }, [providers, serverModels]);

  const handleSave = async () => {
    setSaving(true);
    setError(null);
    setBanner(null);
    try {
      const payload: SettingsUpdatePayload = {
        providers,
        projects,
        pi,
        proxy,
        presets,
      };
      const res = await fetch("api/settings", {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify(payload),
      });
      const data = (await res.json()) as SettingsSnapshot & { error?: string };
      if (!res.ok) {
        throw new Error(data?.error || `HTTP ${res.status}`);
      }
      applySnapshot(data);
      const msg = t("settingsSaved");
      setBanner(msg);
      onSaved?.(msg);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const updateProvider = (
    index: number,
    updater: (prev: PiProviderConfigEntry) => PiProviderConfigEntry,
  ) => {
    setProviders((prev) => prev.map((item, i) => (i === index ? updater(item) : item)));
    setDirty(true);
    setBanner(null);
  };

  const toggleProviderCollapsed = (index: number) => {
    setCollapsedProviders((prev) => ({ ...prev, [index]: !prev[index] }));
  };

  const allProvidersCollapsed =
    providers.length > 0 && providers.every((_, idx) => Boolean(collapsedProviders[idx]));

  const toggleAllProvidersCollapsed = () => {
    const nextState = !allProvidersCollapsed;
    const nextMap: Record<number, boolean> = {};
    for (let i = 0; i < providers.length; i++) {
      nextMap[i] = nextState;
    }
    setCollapsedProviders(nextMap);
  };

  const handleAddProvider = () => {
    const nextIdx = providers.length + 1;
    const newId = `channel-${nextIdx}`;
    setCollapsedProviders((prev) => ({ ...prev, [providers.length]: false }));
    setProviders((prev) => [
      ...prev,
      {
        id: newId,
        name: `Channel ${nextIdx}`,
        baseUrl: "http://127.0.0.1:8000/v1",
        api: "openai-completions",
        authHeader: true,
        hasApiKey: false,
        apiKeyMasked: "",
        apiKey: "",
        models: [
          {
            id: "gpt-4o",
            name: "gpt-4o",
            reasoning: true,
            vision: true,
            contextWindow: 128000,
            maxTokens: 16384,
          },
        ],
      },
    ]);
    setDirty(true);
    setBanner(null);
  };

  const handleDeleteProvider = (index: number) => {
    setProviders((prev) => prev.filter((_, i) => i !== index));
    setCollapsedProviders((prev) => {
      const next: Record<number, boolean> = {};
      for (const [k, v] of Object.entries(prev)) {
        const num = Number(k);
        if (num < index) next[num] = v;
        else if (num > index) next[num - 1] = v;
      }
      return next;
    });
    setDirty(true);
    setBanner(null);
  };

  const handleProbeModels = async (index: number) => {
    const provider = providers[index];
    if (!provider) return;
    setProbingIndex(index);
    setError(null);
    setBanner(null);
    try {
      const res = await fetch("api/settings/providers/probe", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({
          providerId: provider.id,
          baseUrl: provider.baseUrl,
          apiKey: provider.apiKey,
        }),
      });
      const data = (await res.json()) as ProviderProbeResponse & { error?: string };
      if (!res.ok) {
        throw new Error(data?.error || `HTTP ${res.status}`);
      }
      if (!data.models.length) {
        setBanner(t("settingsFetchEmpty"));
        return;
      }
      let addedCount = 0;
      setCollapsedProviders((prev) => ({ ...prev, [index]: false }));
      updateProvider(index, (prev) => {
        const existingIds = new Set(prev.models.map((m) => m.id));
        const merged = [...prev.models];
        for (const item of data.models) {
          if (!existingIds.has(item.id)) {
            existingIds.add(item.id);
            addedCount++;
            merged.push({
              id: item.id,
              name: item.name || item.id,
              reasoning: true,
              vision: true,
              contextWindow: 128000,
              maxTokens: 16384,
            });
          }
        }
        return { ...prev, models: merged };
      });
      setBanner(t("settingsFetchSuccess", { count: data.models.length, added: addedCount }));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setProbingIndex(null);
    }
  };

  const handleAddModel = (providerIdx: number) => {
    setCollapsedProviders((prev) => ({ ...prev, [providerIdx]: false }));
    updateProvider(providerIdx, (prev) => ({
      ...prev,
      models: [
        ...prev.models,
        {
          id: "",
          name: "",
          reasoning: true,
          vision: true,
          contextWindow: 128000,
          maxTokens: 16384,
        },
      ],
    }));
  };

  const handleUpdateModel = (
    providerIdx: number,
    modelIdx: number,
    patch: Partial<PiModelConfigEntry>,
  ) => {
    updateProvider(providerIdx, (prev) => ({
      ...prev,
      models: prev.models.map((m, j) => (j === modelIdx ? { ...m, ...patch } : m)),
    }));
  };

  const handleRemoveModel = (providerIdx: number, modelIdx: number) => {
    updateProvider(providerIdx, (prev) => ({
      ...prev,
      models: prev.models.filter((_, j) => j !== modelIdx),
    }));
  };

  const handleClearModels = (providerIdx: number) => {
    updateProvider(providerIdx, (prev) => ({
      ...prev,
      models: [],
    }));
  };

  const handleAddPreset = () => {
    const defaultAvatar = availableAvatars[0] ?? "avatars/claude.jpg";
    setPresets((prev) => [
      ...prev,
      {
        name: `Agent${prev.length + 1}`,
        avatar: defaultAvatar,
        color: "#6b9eff",
        model: projects.model || allModelIds[0] || "",
        effort: "high",
        when_to_use: "",
      },
    ]);
    setDirty(true);
    setBanner(null);
  };

  const handleUpdatePreset = (index: number, patch: Partial<SettingsPresetEntry>) => {
    setPresets((prev) => prev.map((p, i) => (i === index ? { ...p, ...patch } : p)));
    setDirty(true);
    setBanner(null);
  };

  const handleRemovePreset = (index: number) => {
    if (presets.length <= 1) return;
    setPresets((prev) => prev.filter((_, i) => i !== index));
    setDirty(true);
    setBanner(null);
  };

  const tabOptions = useMemo(
    () =>
      [
        { value: "providers" as const, label: t("settingsTabProviders") },
        { value: "presets" as const, label: t("settingsTabPresets") },
        { value: "runtime" as const, label: t("settingsTabRuntime") },
      ] as const,
    [t],
  );

  if (loading) {
    return (
      <div className="file-note" role="status">
        {t("loading")}
      </div>
    );
  }

  return (
    <div className="settings-panel">
      <datalist id={modelListId}>
        {allModelIds.map((id) => (
          <option key={id} value={id} />
        ))}
      </datalist>
      <datalist id={avatarListId}>
        {availableAvatars.map((av) => (
          <option key={av} value={av} />
        ))}
      </datalist>

      <div className="sp-toolbar">
        <SegmentedControl
          label={t("settingsTabProviders")}
          value={tab}
          options={tabOptions}
          onChange={setTab}
        />
        <div className="sp-toolbar-actions">
          {dirty && <span className="sp-unsaved-badge">{t("settingsUnsavedBadge")}</span>}
          <button
            type="button"
            className="panel-btn"
            disabled={saving}
            onClick={() => void fetchSettings()}
          >
            {t("settingsReload")}
          </button>
          <button
            type="button"
            className="sp-btn-primary"
            disabled={saving}
            onClick={() => void handleSave()}
          >
            {saving ? t("settingsSaving") : t("settingsSave")}
          </button>
        </div>
      </div>

      {error && (
        <div className="sp-banner sp-banner-error" role="alert">
          {error}
        </div>
      )}
      {banner && !error && (
        <div className="sp-banner sp-banner-ok" role="status">
          {banner}
        </div>
      )}

      <div className="sp-body">
        {tab === "providers" && (
          <>
            <div className="sp-section-head">
              <p className="sp-hint">{t("settingsProvidersHint")}</p>
              <div className="sp-toolbar-actions">
                {providers.length > 1 && (
                  <button type="button" className="panel-btn" onClick={toggleAllProvidersCollapsed}>
                    {allProvidersCollapsed ? t("settingsExpandAll") : t("settingsCollapseAll")}
                  </button>
                )}
                <button type="button" className="panel-btn" onClick={handleAddProvider}>
                  {t("settingsAddProvider")}
                </button>
              </div>
            </div>

            {providers.length === 0 ? (
              <div className="sp-empty">{t("settingsNoProviders")}</div>
            ) : (
              providers.map((provider, pIdx) => {
                const isCollapsed = Boolean(collapsedProviders[pIdx]);
                return (
                  <section key={pIdx} className="sp-card" data-testid={`provider-card-${pIdx}`}>
                    <div className="sp-card-head">
                      <button
                        type="button"
                        className="sp-card-toggle"
                        aria-expanded={!isCollapsed}
                        title={
                          isCollapsed ? t("settingsExpandChannel") : t("settingsCollapseChannel")
                        }
                        onClick={() => toggleProviderCollapsed(pIdx)}
                      >
                        <span className="sp-chevron" aria-hidden="true">
                          <Icon name={isCollapsed ? "chevron" : "chevronDown"} />
                        </span>
                        <span className="clip">
                          {provider.name || provider.id || `#${pIdx + 1}`}
                        </span>
                        <span className="sp-card-meta">
                          {provider.api} · {provider.models.length}
                        </span>
                      </button>
                      <div className="sp-toolbar-actions">
                        <button
                          type="button"
                          className="panel-btn"
                          disabled={probingIndex === pIdx}
                          onClick={() => void handleProbeModels(pIdx)}
                        >
                          {probingIndex === pIdx
                            ? t("settingsFetchingModels")
                            : t("settingsFetchModels")}
                        </button>
                        <button
                          type="button"
                          className="panel-btn sp-btn-danger"
                          onClick={() => handleDeleteProvider(pIdx)}
                        >
                          {t("settingsDeleteProvider")}
                        </button>
                      </div>
                    </div>

                    {!isCollapsed && (
                      <>
                        <div className="sp-grid">
                          <label className="sp-field">
                            <span className="sp-label">{t("settingsProviderId")}</span>
                            <input
                              className="sp-input"
                              type="text"
                              value={provider.id}
                              placeholder="e.g. codex-api"
                              onChange={(e) =>
                                updateProvider(pIdx, (prev) => ({ ...prev, id: e.target.value }))
                              }
                            />
                          </label>
                          <label className="sp-field">
                            <span className="sp-label">{t("settingsProviderName")}</span>
                            <input
                              className="sp-input"
                              type="text"
                              value={provider.name}
                              placeholder="e.g. Codex API"
                              onChange={(e) =>
                                updateProvider(pIdx, (prev) => ({ ...prev, name: e.target.value }))
                              }
                            />
                          </label>
                          <label className="sp-field">
                            <span className="sp-label">{t("settingsProviderApi")}</span>
                            <select
                              className="sp-select"
                              value={provider.api}
                              onChange={(e) =>
                                updateProvider(pIdx, (prev) => ({
                                  ...prev,
                                  api: e.target.value as PiProviderApi,
                                }))
                              }
                            >
                              {PI_PROVIDER_APIS.map((api) => (
                                <option key={api} value={api}>
                                  {api}
                                </option>
                              ))}
                            </select>
                          </label>
                          <label className="sp-field">
                            <span className="sp-label">{t("settingsProviderBaseUrl")}</span>
                            <input
                              className="sp-input"
                              type="url"
                              value={provider.baseUrl}
                              placeholder="https://api.example.com/v1"
                              onChange={(e) =>
                                updateProvider(pIdx, (prev) => ({
                                  ...prev,
                                  baseUrl: e.target.value,
                                }))
                              }
                            />
                          </label>
                          <label className="sp-field sp-field-full">
                            <span className="sp-label">{t("settingsProviderApiKey")}</span>
                            <input
                              className="sp-input"
                              type="password"
                              value={provider.apiKey ?? ""}
                              placeholder={
                                provider.hasApiKey
                                  ? t("settingsProviderApiKeyKeep", {
                                      masked: provider.apiKeyMasked,
                                    })
                                  : t("settingsProviderApiKeyEmpty")
                              }
                              onChange={(e) =>
                                updateProvider(pIdx, (prev) => ({
                                  ...prev,
                                  apiKey: e.target.value,
                                }))
                              }
                            />
                          </label>
                        </div>

                        <label className="sp-checkbox-row">
                          <input
                            type="checkbox"
                            checked={provider.authHeader}
                            onChange={(e) =>
                              updateProvider(pIdx, (prev) => ({
                                ...prev,
                                authHeader: e.target.checked,
                              }))
                            }
                          />
                          <span>{t("settingsProviderAuthHeader")}</span>
                        </label>

                        <div className="sp-models-box">
                          <div className="sp-section-head">
                            <span className="sp-label">
                              {t("settingsModelsTitle", { count: provider.models.length })}
                            </span>
                            <div className="sp-toolbar-actions">
                              {provider.models.length > 0 && (
                                <button
                                  type="button"
                                  className="panel-btn sp-btn-danger"
                                  onClick={() => handleClearModels(pIdx)}
                                >
                                  {t("settingsClearModels")}
                                </button>
                              )}
                              <button
                                type="button"
                                className="panel-btn"
                                onClick={() => handleAddModel(pIdx)}
                              >
                                {t("settingsAddModel")}
                              </button>
                            </div>
                          </div>

                          {provider.models.length === 0 ? (
                            <div className="sp-empty">{t("settingsNoModels")}</div>
                          ) : (
                            <div className="sp-models-list">
                              {provider.models.map((model, mIdx) => (
                                <div key={mIdx} className="sp-model-row">
                                  <div className="sp-model-head">
                                    <code className="sp-model-code">
                                      {provider.id.trim() && model.id.trim()
                                        ? `${provider.id.trim()}/${model.id.trim()}`
                                        : `#${mIdx + 1}`}
                                    </code>
                                    <button
                                      type="button"
                                      className="panel-btn sp-btn-danger"
                                      aria-label={t("settingsDeleteModel")}
                                      onClick={() => handleRemoveModel(pIdx, mIdx)}
                                    >
                                      <Icon name="close" /> {t("settingsDeleteModel")}
                                    </button>
                                  </div>

                                  <div className="sp-model-grid">
                                    <label className="sp-field">
                                      <span className="sp-label">{t("settingsModelId")}</span>
                                      <input
                                        className="sp-input"
                                        type="text"
                                        value={model.id}
                                        placeholder="gpt-5.4-mini"
                                        onChange={(e) =>
                                          handleUpdateModel(pIdx, mIdx, {
                                            id: e.target.value,
                                            ...(!model.name || model.name === model.id
                                              ? { name: e.target.value }
                                              : {}),
                                          })
                                        }
                                      />
                                    </label>
                                    <label className="sp-field">
                                      <span className="sp-label">{t("settingsModelName")}</span>
                                      <input
                                        className="sp-input"
                                        type="text"
                                        value={model.name}
                                        placeholder="Display name"
                                        onChange={(e) =>
                                          handleUpdateModel(pIdx, mIdx, { name: e.target.value })
                                        }
                                      />
                                    </label>
                                    <label className="sp-field">
                                      <span className="sp-label">{t("settingsModelContext")}</span>
                                      <input
                                        className="sp-input"
                                        type="number"
                                        min={1024}
                                        step={1024}
                                        value={model.contextWindow}
                                        onChange={(e) =>
                                          handleUpdateModel(pIdx, mIdx, {
                                            contextWindow: Number(e.target.value) || 128000,
                                          })
                                        }
                                      />
                                    </label>
                                    <label className="sp-field">
                                      <span className="sp-label">
                                        {t("settingsModelMaxTokens")}
                                      </span>
                                      <input
                                        className="sp-input"
                                        type="number"
                                        min={256}
                                        step={256}
                                        value={model.maxTokens}
                                        onChange={(e) =>
                                          handleUpdateModel(pIdx, mIdx, {
                                            maxTokens: Number(e.target.value) || 16384,
                                          })
                                        }
                                      />
                                    </label>
                                  </div>

                                  <div className="sp-model-toggles">
                                    <div className="sp-toolbar-actions">
                                      <label className="sp-checkbox-row">
                                        <input
                                          type="checkbox"
                                          checked={model.reasoning}
                                          onChange={(e) =>
                                            handleUpdateModel(pIdx, mIdx, {
                                              reasoning: e.target.checked,
                                            })
                                          }
                                        />
                                        <span>{t("settingsModelReasoning")}</span>
                                      </label>
                                      <label className="sp-checkbox-row">
                                        <input
                                          type="checkbox"
                                          checked={model.vision}
                                          onChange={(e) =>
                                            handleUpdateModel(pIdx, mIdx, {
                                              vision: e.target.checked,
                                            })
                                          }
                                        />
                                        <span>{t("settingsModelVision")}</span>
                                      </label>
                                    </div>
                                  </div>
                                </div>
                              ))}
                            </div>
                          )}
                        </div>
                      </>
                    )}
                  </section>
                );
              })
            )}
          </>
        )}

        {tab === "presets" && (
          <>
            <section className="sp-card">
              <h4 className="sp-section-title">{t("settingsDefaultsSection")}</h4>
              <div className="sp-grid">
                <label className="sp-field">
                  <span className="sp-label">{t("settingsDefaultModel")}</span>
                  <input
                    className="sp-input"
                    type="text"
                    list={modelListId}
                    value={projects.model}
                    placeholder="provider/model-id"
                    onChange={(e) => {
                      setProjects((prev) => ({ ...prev, model: e.target.value }));
                      setDirty(true);
                      setBanner(null);
                    }}
                  />
                </label>
                <label className="sp-field">
                  <span className="sp-label">{t("settingsDefaultEffort")}</span>
                  <select
                    className="sp-select"
                    value={projects.effort}
                    onChange={(e) => {
                      setProjects((prev) => ({ ...prev, effort: e.target.value }));
                      setDirty(true);
                      setBanner(null);
                    }}
                  >
                    {EFFORT_OPTIONS.map((eff) => (
                      <option key={eff} value={eff}>
                        {eff || t("settingsAutoSelect")}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
            </section>

            <div className="sp-section-head">
              <h4 className="sp-section-title">{t("settingsPresetsSection")}</h4>
              <button type="button" className="panel-btn" onClick={handleAddPreset}>
                {t("settingsAddPreset")}
              </button>
            </div>

            {presets.map((preset, idx) => (
              <section key={idx} className="sp-card" data-testid={`preset-card-${idx}`}>
                <div className="sp-card-head">
                  <div className="sp-card-title">
                    <span
                      className="sp-preset-dot"
                      style={{ background: preset.color || "#6b9eff" }}
                    />
                    <span className="clip">{preset.name || `#${idx + 1}`}</span>
                  </div>
                  <button
                    type="button"
                    className="panel-btn sp-btn-danger"
                    disabled={presets.length <= 1}
                    onClick={() => handleRemovePreset(idx)}
                  >
                    {t("remove")}
                  </button>
                </div>

                <div className="sp-grid">
                  <label className="sp-field">
                    <span className="sp-label">{t("settingsPresetName")}</span>
                    <input
                      className="sp-input"
                      type="text"
                      value={preset.name}
                      onChange={(e) => handleUpdatePreset(idx, { name: e.target.value })}
                    />
                  </label>
                  <label className="sp-field">
                    <span className="sp-label">{t("settingsPresetModel")}</span>
                    <input
                      className="sp-input"
                      type="text"
                      list={modelListId}
                      value={preset.model}
                      placeholder="provider/model-id"
                      onChange={(e) => handleUpdatePreset(idx, { model: e.target.value })}
                    />
                  </label>
                  <label className="sp-field">
                    <span className="sp-label">{t("settingsPresetEffort")}</span>
                    <select
                      className="sp-select"
                      value={preset.effort}
                      onChange={(e) => handleUpdatePreset(idx, { effort: e.target.value })}
                    >
                      {EFFORT_OPTIONS.map((eff) => (
                        <option key={eff} value={eff}>
                          {eff || t("settingsAutoSelect")}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="sp-field">
                    <span className="sp-label">{t("settingsPresetColor")}</span>
                    <input
                      className="sp-input"
                      type="text"
                      value={preset.color}
                      placeholder="#6b9eff"
                      onChange={(e) => handleUpdatePreset(idx, { color: e.target.value })}
                    />
                  </label>
                  <label className="sp-field sp-field-full">
                    <span className="sp-label">{t("settingsPresetAvatar")}</span>
                    <input
                      className="sp-input"
                      type="text"
                      list={avatarListId}
                      value={preset.avatar}
                      placeholder="avatars/claude.jpg"
                      onChange={(e) => handleUpdatePreset(idx, { avatar: e.target.value })}
                    />
                  </label>
                  <label className="sp-field sp-field-full">
                    <span className="sp-label">{t("settingsPresetWhenToUse")}</span>
                    <input
                      className="sp-input"
                      type="text"
                      value={preset.when_to_use}
                      onChange={(e) => handleUpdatePreset(idx, { when_to_use: e.target.value })}
                    />
                  </label>
                </div>
              </section>
            ))}
          </>
        )}

        {tab === "runtime" && (
          <>
            <section className="sp-card">
              <h4 className="sp-section-title">{t("settingsProxySection")}</h4>
              <div className="sp-grid">
                <label className="sp-field sp-field-full">
                  <span className="sp-label">{t("settingsHttpProxy")}</span>
                  <input
                    className="sp-input"
                    type="url"
                    value={proxy.http_proxy}
                    placeholder="http://127.0.0.1:7890"
                    onChange={(e) => {
                      setProxy((prev) => ({ ...prev, http_proxy: e.target.value }));
                      setDirty(true);
                      setBanner(null);
                    }}
                  />
                </label>
                <label className="sp-field sp-field-full">
                  <span className="sp-label">{t("settingsHttpsProxy")}</span>
                  <input
                    className="sp-input"
                    type="url"
                    value={proxy.https_proxy}
                    placeholder="http://127.0.0.1:7890"
                    onChange={(e) => {
                      setProxy((prev) => ({ ...prev, https_proxy: e.target.value }));
                      setDirty(true);
                      setBanner(null);
                    }}
                  />
                </label>
                <label className="sp-field sp-field-full">
                  <span className="sp-label">{t("settingsNoProxy")}</span>
                  <input
                    className="sp-input"
                    type="text"
                    value={proxy.no_proxy}
                    placeholder="localhost,127.0.0.1"
                    onChange={(e) => {
                      setProxy((prev) => ({ ...prev, no_proxy: e.target.value }));
                      setDirty(true);
                      setBanner(null);
                    }}
                  />
                </label>
              </div>
            </section>

            <section className="sp-card">
              <h4 className="sp-section-title">{t("settingsRuntimeSection")}</h4>
              <label className="sp-checkbox-row">
                <input
                  type="checkbox"
                  checked={pi.offline}
                  onChange={(e) => {
                    setPi((prev) => ({ ...prev, offline: e.target.checked }));
                    setDirty(true);
                    setBanner(null);
                  }}
                />
                <span>{t("settingsPiOffline")}</span>
              </label>
            </section>
          </>
        )}
      </div>
    </div>
  );
}
