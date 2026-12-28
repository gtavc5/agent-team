import type { AgentPreset } from "./presets";

export interface LeadIdentityConfig {
  lead_name?: string;
  lead_avatar?: string;
  lead_color?: string;
}

export interface AgentIdentity {
  name: string;
  avatar: string;
  color: string;
}

export interface AgentIdentitySeed extends AgentIdentity {
  model?: string;
}

export interface AgentIdentityRefreshOptions {
  presets: readonly AgentPreset[];
  lead?: LeadIdentityConfig;
}

interface LegacyPresetSlot {
  legacyNames: readonly string[];
  legacyAvatars: readonly string[];
  color: string;
  models: readonly string[];
  targetName: string;
}

// Legacy preset personas retired by the Guanghai cast. `models` are the exact
// model IDs those presets were configured with in the legacy deployment; they
// back up name/avatar matching (plus color, so custom agents on the same model
// are not caught) without ever rewriting `model` or session config.
const LEGACY_PRESET_SLOTS: readonly LegacyPresetSlot[] = [
  {
    legacyNames: ["Laffey"],
    legacyAvatars: ["avatars/Laffey.jpg"],
    color: "#D8A0D8",
    models: ["codex-api/gpt-6.2-sol"],
    targetName: "sisi",
  },
  {
    legacyNames: ["Allen"],
    legacyAvatars: ["avatars/Allen.jpg"],
    color: "#8AB4F8",
    models: ["codex-api/gpt-6.2-astra"],
    targetName: "cc",
  },
  {
    legacyNames: ["Perseus"],
    legacyAvatars: ["avatars/Perseus.jpg"],
    color: "#C0C0C0",
    models: ["workbuddy/cn:deepseek-v4-pro"],
    targetName: "shen",
  },
  {
    legacyNames: ["Shorekeeper"],
    legacyAvatars: ["avatars/Shorekeeper.jpg"],
    color: "#7DD3FC",
    models: ["antigravity-acp/gemini-4-neon"],
    targetName: "mumu",
  },
  {
    legacyNames: ["Ayanami"],
    legacyAvatars: ["avatars/Ayanami.jpg"],
    color: "#A5B4FC",
    models: ["gpt-6.2-sol[1m]"],
    targetName: "ning",
  },
];

function normName(value: string): string {
  return value.trim().toLowerCase();
}

function normColor(value: string): string {
  return value.trim().toLowerCase();
}

function normAvatar(value: string): string {
  return value.trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\//, "").toLowerCase();
}

function nonBlank(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function slotForLegacyAgent(agent: AgentIdentitySeed): LegacyPresetSlot | undefined {
  const name = normName(agent.name);
  const byName = LEGACY_PRESET_SLOTS.find((slot) =>
    slot.legacyNames.some((n) => normName(n) === name),
  );
  if (byName) return byName;
  const avatar = normAvatar(agent.avatar);
  const byAvatar = avatar
    ? LEGACY_PRESET_SLOTS.find((slot) => slot.legacyAvatars.some((a) => normAvatar(a) === avatar))
    : undefined;
  if (byAvatar) return byAvatar;
  const model = agent.model?.trim();
  return model
    ? LEGACY_PRESET_SLOTS.find(
        (slot) => slot.models.includes(model) && normColor(slot.color) === normColor(agent.color),
      )
    : undefined;
}

function presetForSlot(
  slot: LegacyPresetSlot,
  presets: readonly AgentPreset[],
): AgentPreset | undefined {
  const color = normColor(slot.color);
  return (
    presets.find((p) => normColor(p.color) === color) ??
    presets.find((p) => normName(p.name) === normName(slot.targetName)) ??
    presets.find((p) => p.model !== undefined && slot.models.includes(p.model))
  );
}

function presetForAgent(
  agent: AgentIdentitySeed,
  presets: readonly AgentPreset[],
): AgentPreset | undefined {
  const avatar = normAvatar(agent.avatar);
  const byAvatar = avatar
    ? presets.find((p) => p.avatar.trim() && normAvatar(p.avatar) === avatar)
    : undefined;
  if (byAvatar) return byAvatar;
  const model = agent.model?.trim();
  const byModelColor = model
    ? presets.find(
        (p) =>
          p.model !== undefined &&
          p.model === model &&
          normColor(p.color) === normColor(agent.color),
      )
    : undefined;
  if (byModelColor) return byModelColor;
  const name = normName(agent.name);
  return presets.find((p) => normName(p.name) === name);
}

/**
 * Resolve an agent's display identity (name/avatar/color) against current config
 * presets and `[projects]` lead identity. Never touches `model`, effort, or cwd.
 *
 * Primary match: legacy preset name or avatar -> slot -> current preset (by slot
 * color, then slot target name, then slot model). Secondary match: current preset
 * by avatar, exact `model` + `color`, or name. Only the lead workspace's default
 * (or sole) agent adopts `lead_*` overrides, and only when its identity was
 * preset-derived or the default `"Lead"` fallback — arbitrary custom lead names
 * are preserved.
 */
export function resolveAgentIdentity(
  agent: AgentIdentitySeed,
  options: AgentIdentityRefreshOptions & { isLeadAgent?: boolean },
): AgentIdentity {
  const { presets, lead, isLeadAgent } = options;
  let next: AgentIdentity = { name: agent.name, avatar: agent.avatar, color: agent.color };
  let presetDerived = false;

  const slot = slotForLegacyAgent(agent);
  const targetPreset = slot ? presetForSlot(slot, presets) : presetForAgent(agent, presets);
  if (targetPreset) {
    next = {
      name: targetPreset.name,
      avatar: targetPreset.avatar,
      color: targetPreset.color,
    };
    presetDerived = true;
  }

  if (isLeadAgent && lead) {
    const leadName = nonBlank(lead.lead_name);
    const defaultLeadName = normName(agent.name) === "lead";
    const alreadyLeadName = leadName !== undefined && normName(agent.name) === normName(leadName);
    if (presetDerived || defaultLeadName || alreadyLeadName) {
      next = {
        name: leadName ?? next.name,
        avatar: nonBlank(lead.lead_avatar) ?? next.avatar,
        color: nonBlank(lead.lead_color) ?? next.color,
      };
    }
  }
  return next;
}

export interface WorkspaceIdentityTarget {
  projectLink?: { role?: string } | null;
  agents: Array<AgentIdentitySeed & { id: string; isDefault?: boolean }>;
  aside?: {
    advisors?: Record<string, { presetName?: string } | undefined>;
  };
}

function isLeadIdentityAgent(
  isLeadWorkspace: boolean,
  agent: { isDefault?: boolean },
  agentCount: number,
): boolean {
  return isLeadWorkspace && (agent.isDefault === true || agentCount === 1);
}

/**
 * In-place pure identity refresh for persisted workspace metadata JSON
 * (`cache/workspaces/ws-*.json`) or an in-memory `WorkspaceState`. Returns true
 * when anything changed; caller persists via its normal save path. Message
 * bodies and session configs are untouched. Exported for offline migration
 * scripts so offline rewrites and server startup share one mapping.
 */
export function refreshWorkspaceStateIdentities(
  state: WorkspaceIdentityTarget,
  options: AgentIdentityRefreshOptions,
): boolean {
  const isLeadWorkspace = state.projectLink?.role === "lead";
  let changed = false;
  for (const agent of state.agents) {
    const next = resolveAgentIdentity(agent, {
      ...options,
      isLeadAgent: isLeadIdentityAgent(isLeadWorkspace, agent, state.agents.length),
    });
    if (next.name !== agent.name || next.avatar !== agent.avatar || next.color !== agent.color) {
      const advisor = state.aside?.advisors?.[agent.id];
      if (advisor?.presetName !== undefined && advisor.presetName === agent.name) {
        advisor.presetName = next.name;
      }
      agent.name = next.name;
      agent.avatar = next.avatar;
      agent.color = next.color;
      changed = true;
    }
  }
  return changed;
}
