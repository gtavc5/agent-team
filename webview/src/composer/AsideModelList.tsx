import { useEffect, useMemo, useRef, useState } from "react";
import type {
  AgentPreset,
  AsideAdvisorLastReply,
  AsideAdvisorSpec,
  ModelOption,
  Workspace,
} from "../domain/client";
import { usePriorAsideHints, useServerClient, useServerSelector } from "../state/serverContext";
import { Icon } from "../ui/Icon";
import { formatMessageTime } from "../ui/format";
import { Avatar } from "../workspace/avatar";
import { selectableLevels } from "../workspace/EffortSelect";
import { shortModel, usableModels } from "../workspace/models";
import type { AsideScope, DraftAsidePick } from "./draftStore";

export interface ResolvedPersona {
  name: string;
  avatar: string;
  color: string;
  defaultEffort?: string;
  isPresetMapped: boolean;
}

export function resolvePersonaForModel(
  modelId: string,
  presets: readonly AgentPreset[],
  usedNames: ReadonlySet<string>,
  priorHint?: AsideAdvisorLastReply,
): ResolvedPersona {
  const taken = new Set([...usedNames].map((n) => n.trim().toLowerCase()));
  const mappedPreset =
    presets.find((p) => p.model === modelId && !taken.has(p.name.trim().toLowerCase())) ??
    presets.find((p) => p.model === modelId);
  if (mappedPreset) {
    return {
      name: mappedPreset.name,
      avatar: mappedPreset.avatar,
      color: mappedPreset.color,
      ...(mappedPreset.effort !== undefined ? { defaultEffort: mappedPreset.effort } : {}),
      isPresetMapped: true,
    };
  }
  if (
    priorHint?.agentName &&
    priorHint.agentAvatar &&
    !taken.has(priorHint.agentName.trim().toLowerCase())
  ) {
    return {
      name: priorHint.agentName,
      avatar: priorHint.agentAvatar,
      color: priorHint.agentColor ?? "#8AB4F8",
      isPresetMapped: false,
    };
  }
  const unused = presets.filter((p) => !taken.has(p.name.trim().toLowerCase()));
  const pool = unused.length > 0 ? unused : presets;
  const chosen = pool.length > 0 ? pool[Math.floor(Math.random() * pool.length)] : undefined;
  if (chosen) {
    return {
      name: chosen.name,
      avatar: chosen.avatar,
      color: chosen.color,
      ...(chosen.effort !== undefined ? { defaultEffort: chosen.effort } : {}),
      isPresetMapped: false,
    };
  }
  return {
    name: shortModel(modelId),
    avatar: "avatars/Allen.jpg",
    color: "#8AB4F8",
    isPresetMapped: false,
  };
}

interface ModelRowEntry {
  model: ModelOption;
  mappedPreset?: AgentPreset;
  priorHint?: AsideAdvisorLastReply;
  isParentAgent: boolean;
}

export function AsideModelList({
  scope,
  parentWorkspace,
  activeAside,
  onToggleDraftPick,
  onUpdateDraftPick,
  onClose,
}: {
  scope: AsideScope;
  parentWorkspace: Workspace;
  activeAside?: Workspace;
  onToggleDraftPick: (pick: DraftAsidePick) => void;
  onUpdateDraftPick: (model: string, patch: Partial<DraftAsidePick>) => void;
  onClose: (reason?: "escape" | "outside") => void;
}) {
  const client = useServerClient();
  const presets = useServerSelector((s) => s.presets);
  const models = useServerSelector((s) => s.models);
  const codexAuth = useServerSelector((s) => s.codexAuth);
  const excludeAsideId = scope.kind === "live" ? scope.asideId : undefined;
  const priorHintsByModel = usePriorAsideHints(parentWorkspace.id, excludeAsideId);

  const popupRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const [showFade, setShowFade] = useState(false);
  const [invitingModel, setInvitingModel] = useState<string | null>(null);

  useEffect(() => {
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Element | null;
      if (popupRef.current?.contains(target)) return;
      if (target?.closest(".aside-scope-add")) return;
      onClose("outside");
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose("escape");
      }
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [onClose]);

  const { presetRows, otherRows } = useMemo(() => {
    const usable = usableModels(models, codexAuth);
    const parentAgentNames = new Set(
      parentWorkspace.agents.map((a) => a.name.trim().toLowerCase()).filter(Boolean),
    );
    const catalog: ModelOption[] =
      usable.length > 0
        ? usable
        : presets
            .filter((p): p is AgentPreset & { model: string } => Boolean(p.model))
            .map((p) => ({
              id: p.model,
              label: shortModel(p.model),
              backend: "pi" as const,
              ...(p.effort ? { defaultEffort: p.effort } : {}),
            }));

    const modelById = new Map(catalog.map((m) => [m.id, m]));
    const seenModels = new Set<string>();
    const mapped: ModelRowEntry[] = [];

    for (const p of presets) {
      if (!p.model || seenModels.has(p.model)) continue;
      const opt = modelById.get(p.model);
      if (!opt) continue;
      seenModels.add(p.model);
      mapped.push({
        model: opt,
        mappedPreset: p,
        priorHint: priorHintsByModel[opt.id],
        isParentAgent: parentAgentNames.has(p.name.trim().toLowerCase()),
      });
    }

    const unmappedPrior: ModelRowEntry[] = [];
    const unmappedRest: ModelRowEntry[] = [];
    for (const opt of catalog) {
      if (seenModels.has(opt.id)) continue;
      seenModels.add(opt.id);
      const hint = priorHintsByModel[opt.id];
      const entry: ModelRowEntry = { model: opt, priorHint: hint, isParentAgent: false };
      if (hint) unmappedPrior.push(entry);
      else unmappedRest.push(entry);
    }
    unmappedPrior.sort((a, b) => (b.priorHint?.timestamp ?? 0) - (a.priorHint?.timestamp ?? 0));

    return {
      presetRows: mapped,
      otherRows: [...unmappedPrior, ...unmappedRest],
    };
  }, [models, codexAuth, presets, parentWorkspace.agents, priorHintsByModel]);

  const allRowsCount = presetRows.length + otherRows.length;

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const updateFade = () => {
      setShowFade(el.scrollHeight - el.scrollTop - el.clientHeight > 4);
    };
    updateFade();
    el.addEventListener("scroll", updateFade, { passive: true });
    let ro: ResizeObserver | undefined;
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(updateFade);
      ro.observe(el);
    }
    return () => {
      el.removeEventListener("scroll", updateFade);
      ro?.disconnect();
    };
  }, [allRowsCount]);

  const usedNames = useMemo(() => {
    const set = new Set<string>();
    if (scope.kind === "draft") {
      for (const p of scope.picks) set.add(p.name.trim().toLowerCase());
    } else if (activeAside) {
      for (const a of activeAside.agents) {
        set.add(a.name.trim().toLowerCase());
        const presetName = activeAside.aside?.advisors[a.id]?.presetName;
        if (presetName) set.add(presetName.trim().toLowerCase());
      }
    }
    return set;
  }, [scope, activeAside]);

  const handleRowClick = async (entry: ModelRowEntry) => {
    const { model, mappedPreset, priorHint } = entry;
    if (scope.kind === "draft") {
      const existing = scope.picks.find((p) => p.model === model.id);
      if (existing) {
        onToggleDraftPick(existing);
        return;
      }
      const persona = resolvePersonaForModel(model.id, presets, usedNames, priorHint);
      const levels = selectableLevels(model.effortLevels) ? model.effortLevels : [];
      const defaultEff = mappedPreset?.effort ?? model.effort ?? model.defaultEffort;
      const effort = defaultEff && levels.includes(defaultEff) ? defaultEff : undefined;
      onToggleDraftPick({
        model: model.id,
        name: persona.name,
        avatar: persona.avatar,
        color: persona.color,
        ...(effort ? { effort } : {}),
        carryForward: true,
      });
      return;
    }

    if (!activeAside || invitingModel) return;
    const alreadyJoined = activeAside.agents.some((a) => a.model === model.id);
    if (alreadyJoined) return;

    const persona = resolvePersonaForModel(model.id, presets, usedNames, priorHint);
    const levels = selectableLevels(model.effortLevels) ? model.effortLevels : [];
    const defaultEff = mappedPreset?.effort ?? model.effort ?? model.defaultEffort;
    const effort = defaultEff && levels.includes(defaultEff) ? defaultEff : undefined;
    const spec: AsideAdvisorSpec = {
      name: persona.name,
      model: model.id,
      avatar: persona.avatar,
      color: persona.color,
      ...(effort ? { effort } : {}),
      carryForward: true,
    };

    setInvitingModel(model.id);
    try {
      const res = await client.inviteAsideAdvisor(activeAside.id, spec);
      if (!res.ok) {
        client.showError(res.error ?? "Failed to invite advisor.");
      }
    } finally {
      setInvitingModel((prev) => (prev === model.id ? null : prev));
    }
  };

  const renderRow = (entry: ModelRowEntry) => {
    const { model, mappedPreset, priorHint, isParentAgent } = entry;
    const modelShort = shortModel(model.id);
    const draftPick =
      scope.kind === "draft" ? scope.picks.find((p) => p.model === model.id) : undefined;
    const joinedAgent =
      scope.kind === "live" && activeAside
        ? activeAside.agents.find((a) => a.model === model.id)
        : undefined;
    const isSelected = Boolean(draftPick || joinedAgent);
    const isDisabled = Boolean(joinedAgent) || invitingModel === model.id;

    const personaName = draftPick?.name ?? joinedAgent?.name ?? mappedPreset?.name;
    const personaAvatar = draftPick?.avatar ?? joinedAgent?.avatar ?? mappedPreset?.avatar;
    const personaColor = draftPick?.color ?? joinedAgent?.color ?? mappedPreset?.color ?? "#8AB4F8";

    const levels = selectableLevels(model.effortLevels) ? model.effortLevels : [];
    const fallbackEffort = mappedPreset?.effort ?? model.effort ?? model.defaultEffort ?? "";
    const activeEffort = draftPick?.effort ?? fallbackEffort;
    const showEffortSelect = Boolean(draftPick) && levels.length > 0;
    const showContinue =
      Boolean(draftPick) && Boolean(priorHint) && Boolean(draftPick?.carryForward);

    return (
      <div
        key={model.id}
        className={`aside-model-row${isSelected ? " selected" : ""}${joinedAgent ? " joined" : ""}`}
      >
        <div className="aside-model-row-top">
          <button
            type="button"
            className="aside-model-btn"
            aria-pressed={isSelected}
            disabled={isDisabled}
            onClick={() => void handleRowClick(entry)}
          >
            {personaAvatar && personaName ? (
              <Avatar
                avatar={personaAvatar}
                color={personaColor}
                name={personaName}
                size={20}
                inline
              />
            ) : (
              <span className="aside-model-empty-circle" aria-hidden="true" />
            )}
            <span className="clip aside-model-name">{modelShort}</span>
            {personaName && <span className="clip aside-model-persona">{personaName}</span>}
            {!isSelected && isParentAgent && <span className="aside-model-fresh-tag">· fresh</span>}
          </button>
          {isSelected && (
            <div className="aside-model-right">
              {showEffortSelect && (
                <span
                  className="aside-model-effort-wrap"
                  onClick={(e) => e.stopPropagation()}
                  onMouseDown={(e) => e.stopPropagation()}
                >
                  <select
                    className="aside-model-effort"
                    aria-label={`Reasoning effort for ${modelShort}`}
                    value={activeEffort}
                    onClick={(e) => e.stopPropagation()}
                    onChange={(e) => {
                      e.stopPropagation();
                      onUpdateDraftPick(model.id, { effort: e.target.value || undefined });
                    }}
                  >
                    {!activeEffort && <option value="">default</option>}
                    {[
                      ...(activeEffort && !levels.includes(activeEffort) ? [activeEffort] : []),
                      ...levels,
                    ].map((lvl) => (
                      <option key={lvl} value={lvl}>
                        {lvl}
                      </option>
                    ))}
                  </select>
                  <span className="aside-model-effort-caret" aria-hidden="true">
                    ▾
                  </span>
                </span>
              )}
              <span className="aside-model-check" aria-hidden="true">
                <Icon name="check" />
              </span>
            </div>
          )}
        </div>
        {showContinue && priorHint && (
          <div className="aside-model-sub">
            <span className="aside-model-continues">
              ↳ continues {formatMessageTime(priorHint.timestamp)}
            </span>
            <button
              type="button"
              className="aside-model-carry-dismiss"
              aria-label="Start fresh instead of continuing"
              title="Start fresh instead of continuing"
              onClick={(e) => {
                e.stopPropagation();
                onUpdateDraftPick(model.id, { carryForward: false });
              }}
            >
              ×
            </button>
          </div>
        )}
      </div>
    );
  };

  return (
    <div
      ref={popupRef}
      className="mention-popup aside-model-popup"
      role="region"
      aria-label="Select aside models"
    >
      <div ref={scrollRef} className="aside-model-scroll">
        {allRowsCount === 0 ? (
          <div className="aside-model-empty">No models available</div>
        ) : (
          <>
            {presetRows.map(renderRow)}
            {presetRows.length > 0 && otherRows.length > 0 && (
              <div className="aside-model-sep" role="separator" />
            )}
            {otherRows.map(renderRow)}
          </>
        )}
      </div>
      {showFade && <div className="aside-model-fade" aria-hidden="true" />}
    </div>
  );
}
