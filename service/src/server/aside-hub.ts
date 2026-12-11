import * as fs from "node:fs";
import * as path from "node:path";
import {
  readOnlyEnforcementFor,
  type AsideAdvisorSpec,
  type AsideAnchorSnapshot,
} from "../../../shared/aside";
import { shortModel } from "../../../shared/models";
import type { AppConfig } from "../config/config";
import { AGENT_PRESETS, MODEL_OPTIONS, backendForModel, type AgentPreset } from "../config/presets";
import { prepareSessionAttachments, type AttachedImage } from "../session/handle";
import type { HostRegistry } from "../session/host";
import { selectDefaultModel } from "../session/model-selection";
import type { SessionConfig } from "../session/types";
import {
  buildAsidePrompt,
  countSettledVisibleTurns,
  formatAsideTranscriptForHandoff,
  hasAcceptedAsideTurn,
} from "../workspace/aside-context";
import { genId } from "../workspace/dispatcher";
import type { HistoryResidency } from "../workspace/history-residency";
import type { AgentEntry, AgentInfo, Message, WorkspaceInfo } from "../workspace/types";
import { originLabel, Workspace, type WorkspaceCallbacks } from "../workspace/workspace";
import type { WsClientHub } from "./ws-hub";

const UNSETTLED_STATUSES = new Set(["streaming", "starting", "dispatching", "queued"]);

export interface AsideHubDeps {
  baseDir: string;
  uploadsDir: string;
  workspaces: Map<string, Workspace>;
  asides: Map<string, Workspace>;
  config: () => AppConfig;
  piConfig: () => Partial<SessionConfig>;
  modelIds: () => string[];
  hostRegistry: HostRegistry;
  residency: HistoryResidency;
  wsHub: WsClientHub;
  isProjectSealed: (w: Workspace) => boolean;
  toolsFor: (w: Workspace) => ReturnType<import("../project/manager").ProjectManager["toolsFor"]>;
  makeCallbacks: (id: string) => WorkspaceCallbacks;
  listInfo: (w: Workspace) => WorkspaceInfo;
  unarchiveWorkspace: (w: Workspace) => boolean;
  onPromotedAgentAdded: (parent: Workspace, agent: AgentInfo) => void;
}

export interface PriorAdvisorReply {
  asideId: string;
  messageId: string;
  content: string;
  timestamp: number;
}

function anchorSnapshot(parent: Workspace, msg: Message): AsideAnchorSnapshot {
  let author = "System";
  if (msg.kind === "user") {
    author = msg.from ? originLabel(msg.from) : "You";
  } else if (msg.kind === "agent") {
    author = (msg.agentId && parent.agents.get(msg.agentId)?.info.name) || "Agent";
  }
  const replyTo = msg.replyTo ? parent.findMessage(msg.replyTo) : undefined;
  const images = msg.images?.length
    ? msg.images.map(({ name, url }) => ({ name, url }))
    : undefined;
  const replyToImages = replyTo?.images?.length
    ? replyTo.images.map(({ name, url }) => ({ name, url }))
    : undefined;
  return {
    messageId: msg.id,
    author,
    content: msg.content,
    ...(replyTo?.content ? { replyToContent: replyTo.content } : undefined),
    ...(images ? { images } : undefined),
    ...(replyToImages ? { replyToImages } : undefined),
  };
}

const MENTION_BOUNDARY = /^$|[\s.,，。：:;；!?！？]/;

function extractMentions(content: string, knownNames: readonly string[] = []): string[] {
  const sortedKnown = [
    ...new Set(knownNames.map((n) => n.trim()).filter((n) => n.includes(" "))),
  ].sort((a, b) => b.length - a.length);
  const names: string[] = [];
  const regex = /(?:^|\s)@/g;
  for (const match of content.matchAll(regex)) {
    const start = (match.index ?? 0) + match[0].length;
    const rest = content.slice(start);
    const restLower = rest.toLowerCase();
    const multiWord = sortedKnown.find((name) => {
      const lower = name.toLowerCase();
      return (
        restLower.startsWith(lower) &&
        MENTION_BOUNDARY.test(rest.slice(name.length, name.length + 1))
      );
    });
    if (multiWord) {
      names.push(multiWord);
      continue;
    }
    const token = rest.match(/^(\S+)/)?.[1]?.trim();
    if (token) names.push(token);
  }
  return names;
}

function findAdvisorByName(aside: Workspace, name: string): AgentEntry | undefined {
  const needle = name.trim().toLowerCase();
  if (!needle) return undefined;
  for (const entry of aside.agents.values()) {
    const meta = aside.aside?.advisors[entry.info.id];
    if (
      entry.info.name.trim().toLowerCase() === needle ||
      meta?.presetName?.trim().toLowerCase() === needle
    ) {
      return entry;
    }
  }
  return undefined;
}

function mostRecentAdvisorId(aside: Workspace): string | undefined {
  for (let i = aside.messages.length - 1; i >= 0; i--) {
    const m = aside.messages[i];
    const id = m.kind === "agent" ? m.agentId : m.kind === "user" ? m.queuedFor : undefined;
    if (id && aside.agents.has(id)) return id;
  }
  return aside.resolveAgent()?.info.id;
}

export class AsideHub {
  constructor(private readonly deps: AsideHubDeps) {}

  findByAnchor(parentWorkspaceId: string, anchorMessageId: string): Workspace | undefined {
    for (const w of this.deps.asides.values()) {
      if (
        w.aside?.parentWorkspaceId === parentWorkspaceId &&
        w.aside?.anchorMessageId === anchorMessageId
      ) {
        return w;
      }
    }
    return undefined;
  }

  childrenOf(parentWorkspaceId: string): Workspace[] {
    const out: Workspace[] = [];
    for (const w of this.deps.asides.values()) {
      if (w.aside?.parentWorkspaceId === parentWorkspaceId) out.push(w);
    }
    return out;
  }

  private findLatestPriorReply(
    parentWorkspaceId: string,
    excludeAsideId: string | undefined,
    matchesAgent: (entry: AgentEntry, aside: Workspace) => boolean,
  ): PriorAdvisorReply | undefined {
    let best: PriorAdvisorReply | undefined;

    for (const aside of this.childrenOf(parentWorkspaceId)) {
      if (aside.id === excludeAsideId) continue;
      if (!this.deps.residency.load(aside)) continue;
      const matchingAgentIds = new Set<string>();
      for (const entry of aside.agents.values()) {
        if (matchesAgent(entry, aside)) {
          matchingAgentIds.add(entry.info.id);
        }
      }
      if (!matchingAgentIds.size) continue;
      for (const m of aside.messages) {
        if (
          m.kind === "agent" &&
          m.agentId &&
          matchingAgentIds.has(m.agentId) &&
          m.status === "done" &&
          m.content.trim()
        ) {
          if (!best || m.timestamp >= best.timestamp) {
            best = {
              asideId: aside.id,
              messageId: m.id,
              content: m.content,
              timestamp: m.timestamp,
            };
          }
        }
      }
    }
    return best;
  }

  priorReplyForModel(
    parentWorkspaceId: string,
    modelId: string,
    excludeAsideId?: string,
  ): PriorAdvisorReply | undefined {
    const needle = modelId.trim();
    if (!needle) return undefined;
    return this.findLatestPriorReply(
      parentWorkspaceId,
      excludeAsideId,
      (entry) => entry.info.model.trim() === needle,
    );
  }

  priorReplyForAdvisor(
    parentWorkspaceId: string,
    advisorNameOrModel: string,
    excludeAsideId?: string,
  ): PriorAdvisorReply | undefined {
    const rawNeedle = advisorNameOrModel.trim();
    if (!rawNeedle) return undefined;
    const byModel = this.priorReplyForModel(parentWorkspaceId, rawNeedle, excludeAsideId);
    if (byModel) return byModel;
    const needle = rawNeedle.toLowerCase();
    return this.findLatestPriorReply(parentWorkspaceId, excludeAsideId, (entry, aside) => {
      const meta = aside.aside?.advisors[entry.info.id];
      return (
        entry.info.name.trim().toLowerCase() === needle ||
        meta?.presetName?.trim().toLowerCase() === needle
      );
    });
  }

  private resolveDefaultModel(parent: Workspace): string {
    const cfg = this.deps.config();
    const models = this.deps.modelIds();
    return (
      parent.resolveAgent()?.info.model ??
      selectDefaultModel(models, cfg.projects.model ?? cfg.pi?.default_model) ??
      MODEL_OPTIONS[0]?.id ??
      "openai-codex/gpt-5.4"
    );
  }

  private resolveModelMention(candidate: string): string | undefined {
    const needle = candidate.trim().toLowerCase();
    if (!needle) return undefined;
    const models = this.deps.modelIds();
    if (!models.length) return undefined;

    const exact = models.find((id) => id.toLowerCase() === needle);
    if (exact) return exact;

    const shortMatches = models.filter((id) => shortModel(id).toLowerCase() === needle);
    if (shortMatches.length === 1) return shortMatches[0];

    const hyphenMatches = models.filter(
      (id) => shortModel(id).toLowerCase().replace(/\s+/g, "-") === needle,
    );
    if (hyphenMatches.length === 1) return hyphenMatches[0];

    const segmentSuffixMatches = models.filter((id) => {
      const lower = id.toLowerCase();
      const hyphen = shortModel(id).toLowerCase().replace(/\s+/g, "-");
      return (
        lower.endsWith(`/${needle}`) ||
        lower.endsWith(`-${needle}`) ||
        hyphen.endsWith(`-${needle}`)
      );
    });
    if (segmentSuffixMatches.length === 1) return segmentSuffixMatches[0];

    const rawSuffixMatches = models.filter((id) => id.toLowerCase().endsWith(needle));
    if (rawSuffixMatches.length === 1) return rawSuffixMatches[0];

    return undefined;
  }

  private priorPersonaForModel(
    parentWorkspaceId: string,
    modelId: string,
    excludeAsideId?: string,
  ): AgentPreset | undefined {
    let best: { timestamp: number; preset: AgentPreset } | undefined;
    for (const child of this.childrenOf(parentWorkspaceId)) {
      if (child.id === excludeAsideId) continue;
      for (const entry of child.agents.values()) {
        if (entry.info.model !== modelId) continue;
        const ts =
          child.aside?.summary?.lastReplyByModel?.[modelId]?.timestamp ??
          child.lastActivityAt ??
          child.createdAt;
        if (!best || ts >= best.timestamp) {
          best = {
            timestamp: ts,
            preset: {
              name: entry.info.name,
              avatar: entry.info.avatar,
              color: entry.info.color,
              model: modelId,
              effort: entry.session.getState().config.effort,
            },
          };
        }
      }
    }
    return best?.preset;
  }

  private specForModel(
    parent: Workspace,
    modelId: string,
    presets: AgentPreset[],
    aside?: Workspace,
    extraUsedNames?: ReadonlySet<string>,
  ): AsideAdvisorSpec {
    const usedNames = new Set<string>();
    if (extraUsedNames) {
      for (const n of extraUsedNames) usedNames.add(n.trim().toLowerCase());
    }
    if (aside) {
      for (const entry of aside.agents.values()) {
        usedNames.add(entry.info.name.trim().toLowerCase());
        const presetName = aside.aside?.advisors[entry.info.id]?.presetName;
        if (presetName) usedNames.add(presetName.trim().toLowerCase());
      }
    }

    const uniquePresets: AgentPreset[] = [];
    const seenPresetNames = new Set<string>();
    for (const p of presets) {
      const key = p.name.trim().toLowerCase();
      if (!key || seenPresetNames.has(key)) continue;
      seenPresetNames.add(key);
      uniquePresets.push(p);
    }

    const modelPresets = uniquePresets.filter((p) => p.model === modelId);
    const matchingPreset =
      modelPresets.find((p) => !usedNames.has(p.name.trim().toLowerCase())) ?? modelPresets[0];
    if (matchingPreset) {
      return {
        name: matchingPreset.name,
        model: modelId,
        avatar: matchingPreset.avatar,
        color: matchingPreset.color,
        effort: matchingPreset.effort,
      };
    }

    const priorPersona = this.priorPersonaForModel(parent.id, modelId, aside?.id);
    if (priorPersona && !usedNames.has(priorPersona.name.trim().toLowerCase())) {
      return {
        name: priorPersona.name,
        model: modelId,
        avatar: priorPersona.avatar,
        color: priorPersona.color,
        effort: priorPersona.effort,
      };
    }

    const unusedPreset =
      uniquePresets.find((p) => !p.model && !usedNames.has(p.name.trim().toLowerCase())) ??
      uniquePresets.find((p) => !usedNames.has(p.name.trim().toLowerCase()));
    if (unusedPreset) {
      return {
        name: unusedPreset.name,
        model: modelId,
        avatar: unusedPreset.avatar,
        color: unusedPreset.color,
        effort: unusedPreset.effort,
      };
    }

    const base = uniquePresets[0] ?? AGENT_PRESETS[0];
    let n = 2;
    while (usedNames.has(`${base.name} ${n}`.toLowerCase())) n++;
    return {
      name: `${base.name} ${n}`,
      model: modelId,
      avatar: base.avatar,
      color: base.color,
      effort: base.effort,
    };
  }

  private resolveMention(
    parent: Workspace,
    rawMention: string,
    aside?: Workspace,
    extraUsedNames?: ReadonlySet<string>,
  ): { spec: AsideAdvisorSpec; fromModel: boolean } | undefined {
    const candidates = [rawMention, rawMention.replace(/[.,，。：:;；!?！？]+$/, "")].filter(
      Boolean,
    );
    const cfg = this.deps.config();
    const presets: AgentPreset[] = [...cfg.presets, ...AGENT_PRESETS];
    for (const candidate of candidates) {
      const needle = candidate.toLowerCase();
      for (const entry of parent.agents.values()) {
        if (entry.info.name.trim().toLowerCase() === needle) {
          const state = entry.session.getState();
          return {
            fromModel: false,
            spec: {
              name: entry.info.name,
              model: entry.info.model,
              avatar: entry.info.avatar,
              color: entry.info.color,
              effort: state.config.effort,
              account: entry.info.account,
            },
          };
        }
      }
      const preset = presets.find((p) => p.name.trim().toLowerCase() === needle);
      if (preset) {
        return {
          fromModel: false,
          spec: {
            name: preset.name,
            model: preset.model ?? this.resolveDefaultModel(parent),
            avatar: preset.avatar,
            color: preset.color,
            effort: preset.effort,
          },
        };
      }
      const modelId = this.resolveModelMention(candidate);
      if (modelId) {
        return {
          fromModel: true,
          spec: this.specForModel(parent, modelId, presets, aside, extraUsedNames),
        };
      }
    }
    return undefined;
  }

  specFromMention(
    parent: Workspace,
    rawMention: string,
    aside?: Workspace,
  ): AsideAdvisorSpec | undefined {
    return this.resolveMention(parent, rawMention, aside)?.spec;
  }

  private addReadOnlyAdvisor(
    aside: Workspace,
    parentWorkspaceId: string,
    spec: AsideAdvisorSpec,
  ): AgentInfo {
    const backend = backendForModel(spec.model);
    const modelPreset = MODEL_OPTIONS.find((m) => m.id === spec.model);
    const prior =
      spec.carryForward !== false
        ? this.priorReplyForModel(parentWorkspaceId, spec.model, aside.id)
        : undefined;
    const info = aside.addAgent(
      spec.name,
      spec.model,
      spec.avatar,
      spec.color,
      {
        backend,
        effort: spec.effort ?? modelPreset?.effort,
        readOnly: true,
        ...(backend === "pi" && this.deps.piConfig()),
      },
      spec.account,
      { announce: false },
    );
    aside.aside!.advisors[info.id] = {
      agentId: info.id,
      presetName: spec.name,
      readOnlyEnforcement: readOnlyEnforcementFor(spec.model),
      ...(prior && {
        carriedFromAsideId: prior.asideId,
        carriedFromMessageId: prior.messageId,
        carriedTimestamp: prior.timestamp,
      }),
    };
    return info;
  }

  private unarchiveAsideIfNeeded(aside: Workspace): void {
    if (!aside.isArchived) return;
    aside.archivedAt = null;
    this.deps.wsHub.broadcastUI({ type: "workspace_unarchived", workspaceId: aside.id });
  }

  private loadCarryForwardReply(
    aside: Workspace,
    agentId: string,
  ): { content: string; timestamp: number } | undefined {
    const meta = aside.aside?.advisors[agentId];
    if (!meta?.carriedFromAsideId || !meta.carriedFromMessageId) return undefined;
    if (hasAcceptedAsideTurn(aside.messages, agentId)) return undefined;
    const sourceAside = this.deps.asides.get(meta.carriedFromAsideId);
    if (!sourceAside || !this.deps.residency.load(sourceAside)) return undefined;
    const reply = sourceAside.findMessage(meta.carriedFromMessageId);
    if (!reply || !reply.content.trim()) return undefined;
    return { content: reply.content, timestamp: reply.timestamp };
  }

  private resolveAnchorImages(aside: Workspace): AttachedImage[] {
    const anchor = aside.aside?.anchor;
    if (!anchor) return [];
    const raw = [...(anchor.replyToImages ?? []), ...(anchor.images ?? [])];
    if (!raw.length) return [];
    const seen = new Set<string>();
    const resolved: AttachedImage[] = [];
    for (const img of raw) {
      const base = path.basename(img.url);
      if (!base || base === "." || base === ".." || seen.has(base)) continue;
      const filePath = path.join(this.deps.uploadsDir, base);
      if (!fs.existsSync(filePath)) continue;
      seen.add(base);
      resolved.push({ name: img.name, url: img.url, path: filePath });
    }
    return resolved;
  }

  async sendAside(params: {
    parentWorkspaceId: string;
    anchorMessageId: string;
    content: string;
    advisors?: AsideAdvisorSpec[];
    targetAgentIds?: string[];
  }): Promise<{ aside: Workspace; created: boolean }> {
    const { parentWorkspaceId, anchorMessageId, content } = params;
    if (this.deps.asides.has(parentWorkspaceId)) {
      throw new Error("Asides cannot be nested inside another aside");
    }
    const parent = this.deps.workspaces.get(parentWorkspaceId);
    if (!parent) throw new Error("Parent workspace not found");
    if (this.deps.isProjectSealed(parent)) throw new Error("Project is sealed");
    if (!this.deps.unarchiveWorkspace(parent)) {
      throw new Error("Parent workspace could not be loaded");
    }

    const anchorMsg = parent.findMessage(anchorMessageId);
    if (!anchorMsg) throw new Error("Anchor message not found");
    if (UNSETTLED_STATUSES.has(anchorMsg.status)) {
      throw new Error("Anchor message is not settled yet");
    }

    let aside = this.findByAnchor(parentWorkspaceId, anchorMessageId);
    const created = !aside;
    if (aside) {
      if (aside.aside?.promoted) {
        throw new Error("Aside is frozen after handoff promotion");
      }
      if (!this.deps.residency.load(aside)) {
        throw new Error("Aside could not be loaded");
      }
      if (params.targetAgentIds?.length) {
        for (const id of params.targetAgentIds) {
          if (!aside.agents.has(id)) throw new Error(`Advisor not found: ${id}`);
        }
      }
    }

    const newSpecs: AsideAdvisorSpec[] = [];
    const seenNewNames = new Set<string>();
    const mentionedExistingAgentIds: string[] = [];

    for (const spec of params.advisors ?? []) {
      const key = spec.name.trim().toLowerCase();
      if (!key || seenNewNames.has(key)) continue;
      if (aside && findAdvisorByName(aside, spec.name)) continue;
      seenNewNames.add(key);
      newSpecs.push(spec);
    }

    const knownMentionNames = [
      ...[...(aside?.agents.values() ?? [])].map((e) => e.info.name),
      ...[...parent.agents.values()].map((e) => e.info.name),
      ...this.deps.config().presets.map((p) => p.name),
      ...AGENT_PRESETS.map((p) => p.name),
    ];

    for (const rawMention of extractMentions(content, knownMentionNames)) {
      const clean = rawMention.replace(/[.,，。：:;；!?！？]+$/, "");
      const existingMatch =
        aside && (findAdvisorByName(aside, rawMention) ?? findAdvisorByName(aside, clean));
      if (existingMatch) {
        if (!mentionedExistingAgentIds.includes(existingMatch.info.id)) {
          mentionedExistingAgentIds.push(existingMatch.info.id);
        }
        continue;
      }
      const resolved = this.resolveMention(parent, rawMention, aside, seenNewNames);
      if (resolved) {
        if (resolved.fromModel && aside) {
          const existingModelMatch = [...aside.agents.values()].find(
            (e) => e.info.model === resolved.spec.model,
          );
          if (existingModelMatch) {
            if (!mentionedExistingAgentIds.includes(existingModelMatch.info.id)) {
              mentionedExistingAgentIds.push(existingModelMatch.info.id);
            }
            continue;
          }
        }
        const spec = resolved.spec;
        const key = spec.name.trim().toLowerCase();
        if (!seenNewNames.has(key) && !(aside && findAdvisorByName(aside, spec.name))) {
          seenNewNames.add(key);
          newSpecs.push(spec);
        }
      }
    }

    if (!aside && !newSpecs.length) {
      const fallback = parent.resolveAgent();
      if (!fallback) throw new Error("No advisor specified");
      const state = fallback.session.getState();
      newSpecs.push({
        name: fallback.info.name,
        model: fallback.info.model,
        avatar: fallback.info.avatar,
        color: fallback.info.color,
        effort: state.config.effort,
        account: fallback.info.account,
      });
    }

    if (!aside) {
      const id = genId("ws-aside");
      aside = new Workspace(
        id,
        `${parent.name} · Aside`,
        parent.project,
        parent.hostId,
        parent.cwd,
        this.deps.hostRegistry,
        this.deps.makeCallbacks(id),
        { dataDir: this.deps.baseDir, uploadsDir: this.deps.uploadsDir },
        parent.normalizedCwd,
        {
          parentWorkspaceId,
          anchorMessageId,
          anchor: anchorSnapshot(parent, anchorMsg),
          collapsed: false,
          advisors: {},
        },
      );
      this.deps.asides.set(id, aside);
    } else {
      this.unarchiveAsideIfNeeded(aside);
      aside.aside!.collapsed = false;
    }

    const hadPrior = aside.agents.size > 0 || countSettledVisibleTurns(aside.messages) > 0;
    const priorCount = countSettledVisibleTurns(aside.messages);
    const addedAgents: AgentInfo[] = [];
    for (const spec of newSpecs) {
      addedAgents.push(this.addReadOnlyAdvisor(aside, parentWorkspaceId, spec));
    }

    if (created) {
      this.deps.residency.flush(aside.id);
      this.deps.residency.saveIndex();
      this.deps.wsHub.broadcastUI({
        type: "aside_created",
        aside: this.deps.listInfo(aside),
      });
    }

    if (!hadPrior && addedAgents.length >= 2) {
      aside.pushAsideDivider({
        kind: "parallel",
        advisorNames: addedAgents.map((a) => a.name),
        advisorIds: addedAgents.map((a) => a.id),
      });
    } else if (hadPrior && addedAgents.length >= 1) {
      aside.pushAsideDivider({
        kind: "joined",
        advisorNames: addedAgents.map((a) => a.name),
        advisorIds: addedAgents.map((a) => a.id),
        priorCount,
      });
    }

    if (!created && addedAgents.length > 0) {
      this.deps.wsHub.broadcastUI({
        type: "workspace_updated",
        workspace: this.deps.listInfo(aside),
      });
    }

    let targetIds: string[];
    if (params.targetAgentIds?.length) {
      targetIds = [];
      for (const id of params.targetAgentIds) {
        if (!aside.agents.has(id)) throw new Error(`Advisor not found: ${id}`);
        if (!targetIds.includes(id)) targetIds.push(id);
      }
    } else if (addedAgents.length > 0) {
      targetIds = addedAgents.map((a) => a.id);
    } else if (mentionedExistingAgentIds.length > 0) {
      targetIds = mentionedExistingAgentIds;
    } else {
      const recent = mostRecentAdvisorId(aside);
      targetIds = recent ? [recent] : [];
    }

    if (!targetIds.length) throw new Error("No target advisor in aside");

    const agentMap = new Map<string, AgentInfo>(
      [...aside.agents.entries()].map(([id, entry]) => [id, entry.info]),
    );
    const anchorImages = this.resolveAnchorImages(aside);
    const targets = targetIds.map((agentId) => {
      const carryForwardReply = this.loadCarryForwardReply(aside, agentId);
      const built = buildAsidePrompt({
        aside: aside.aside!,
        messages: aside.messages,
        agents: agentMap,
        targetAgentId: agentId,
        userText: content,
        carryForwardReply,
      });
      let prompt = built.prompt;
      let attachmentIds: string[] | undefined;
      if (anchorImages.length && !hasAcceptedAsideTurn(aside.messages, agentId)) {
        const entry = aside.agents.get(agentId);
        if (entry) {
          const prepared = prepareSessionAttachments(
            entry.session,
            anchorImages,
            this.deps.uploadsDir,
          );
          attachmentIds = prepared.attachmentIds;
          if (prepared.promptPrefix) {
            prompt = `${prepared.promptPrefix}${prompt}`;
          }
        }
      }
      return {
        agentId,
        prompt,
        included: built.included,
        ...(attachmentIds?.length ? { attachmentIds } : undefined),
      };
    });

    await aside.sendAsideFanout(content, targets);
    this.deps.residency.schedule(aside.id);
    if (!created) {
      this.deps.wsHub.broadcastUI({
        type: "workspace_updated",
        workspace: this.deps.listInfo(aside),
      });
    }
    return { aside, created };
  }

  inviteAdvisor(
    asideId: string,
    advisor: AsideAdvisorSpec,
  ): Promise<{ aside: Workspace; agent: AgentInfo }> {
    const aside = this.deps.asides.get(asideId);
    if (!aside?.aside) return Promise.reject(new Error("Aside not found"));
    if (aside.aside.promoted) {
      return Promise.reject(new Error("Aside is frozen after handoff promotion"));
    }
    const parent = this.deps.workspaces.get(aside.aside.parentWorkspaceId);
    if (parent && this.deps.isProjectSealed(parent)) {
      return Promise.reject(new Error("Project is sealed"));
    }
    if (!this.deps.residency.load(aside)) {
      return Promise.reject(new Error("Aside could not be loaded"));
    }
    this.unarchiveAsideIfNeeded(aside);

    const existing = findAdvisorByName(aside, advisor.name);
    if (existing) return Promise.resolve({ aside, agent: existing.info });

    const priorCount = countSettledVisibleTurns(aside.messages);
    const hadPrior = aside.agents.size > 0 || priorCount > 0;
    const info = this.addReadOnlyAdvisor(aside, aside.aside.parentWorkspaceId, advisor);
    if (hadPrior) {
      aside.pushAsideDivider({
        kind: "joined",
        advisorNames: [info.name],
        advisorIds: [info.id],
        priorCount,
      });
    }
    this.deps.residency.flush(aside.id);
    this.deps.wsHub.broadcastUI({
      type: "workspace_updated",
      workspace: this.deps.listInfo(aside),
    });
    return Promise.resolve({ aside, agent: info });
  }

  setCollapsed(asideId: string, collapsed: boolean): Workspace | undefined {
    const aside = this.deps.asides.get(asideId);
    if (!aside?.aside) return undefined;
    aside.aside.collapsed = collapsed;
    this.deps.residency.flush(aside.id);
    this.deps.wsHub.broadcastUI({
      type: "workspace_updated",
      workspace: this.deps.listInfo(aside),
    });
    return aside;
  }

  promoteAdvisor(
    asideId: string,
    agentId: string,
  ): Promise<{ aside: Workspace; parent: Workspace; newAgent: AgentInfo }> {
    const aside = this.deps.asides.get(asideId);
    if (!aside?.aside) return Promise.reject(new Error("Aside not found"));
    if (aside.aside.promoted) return Promise.reject(new Error("Aside is already promoted"));
    const entry = aside.agents.get(agentId);
    if (!entry) return Promise.reject(new Error(`Advisor not found: ${agentId}`));
    if (
      entry.session.isRunning ||
      aside.messages.some((m) => m.agentId === agentId && m.status === "streaming")
    ) {
      return Promise.reject(new Error("Cannot promote advisor while streaming"));
    }
    const parent = this.deps.workspaces.get(aside.aside.parentWorkspaceId);
    if (!parent) return Promise.reject(new Error("Parent workspace not found"));
    if (this.deps.isProjectSealed(parent)) return Promise.reject(new Error("Project is sealed"));
    if (!this.deps.residency.load(aside)) {
      return Promise.reject(new Error("Aside could not be loaded"));
    }
    if (!this.deps.unarchiveWorkspace(parent)) {
      return Promise.reject(new Error("Parent workspace could not be loaded"));
    }

    const agentMap = new Map<string, AgentInfo>(
      [...aside.agents.entries()].map(([id, a]) => [id, a.info]),
    );
    const seedText = formatAsideTranscriptForHandoff(aside.aside, aside.messages, agentMap);
    const turnCount = countSettledVisibleTurns(aside.messages);

    const existingNames = new Set(
      [...parent.agents.values()].map((a) => a.info.name.toLowerCase()),
    );
    let uniqueName = entry.info.name;
    if (existingNames.has(uniqueName.toLowerCase())) {
      let n = 2;
      while (existingNames.has(`${entry.info.name} ${n}`.toLowerCase())) n++;
      uniqueName = `${entry.info.name} ${n}`;
    }

    const backend = backendForModel(entry.info.model);
    const newAgent = parent.addAgent(
      uniqueName,
      entry.info.model,
      entry.info.avatar,
      entry.info.color,
      {
        backend,
        effort: entry.session.getState().config.effort,
        ...(backend === "pi" && this.deps.piConfig()),
      },
      entry.info.account,
      {
        announceText: `${entry.info.avatar} **${uniqueName}** joined the team · from aside`,
        handoff: {
          asideId: aside.id,
          text: seedText,
          turnCount,
        },
      },
    );

    const newEntry = parent.agents.get(newAgent.id);
    newEntry?.session.setPanelTools?.(this.deps.toolsFor(parent));
    this.deps.onPromotedAgentAdded(parent, newAgent);

    aside.aside.promoted = {
      agentId: newAgent.id,
      agentName: newAgent.name,
      agentAvatar: newAgent.avatar,
      agentColor: newAgent.color,
      promotedAt: Date.now(),
    };
    aside.aside.collapsed = true;

    this.deps.residency.flush(parent.id);
    this.deps.residency.flush(aside.id);
    this.deps.wsHub.broadcastUI({
      type: "workspace_updated",
      workspace: this.deps.listInfo(parent),
    });
    this.deps.wsHub.broadcastUI({
      type: "workspace_updated",
      workspace: this.deps.listInfo(aside),
    });
    return Promise.resolve({ aside, parent, newAgent });
  }

  archiveChildrenOf(parentWorkspaceId: string): void {
    for (const aside of this.childrenOf(parentWorkspaceId)) {
      if (aside.isArchived) continue;
      const archivedAt = this.deps.residency.archive(aside);
      this.deps.wsHub.broadcastUI({
        type: "workspace_archived",
        workspaceId: aside.id,
        archivedAt,
      });
    }
  }

  deleteChildrenOf(parentWorkspaceId: string): void {
    for (const aside of this.childrenOf(parentWorkspaceId)) {
      void aside.dispose();
      this.deps.residency.cancel(aside.id);
      this.deps.asides.delete(aside.id);
      this.deps.residency.remove(aside.id);
      this.deps.wsHub.broadcastUI({ type: "workspace_deleted", workspaceId: aside.id });
    }
  }
}
