import { isUploadFile, isUploadImage } from "../../../shared/ws-protocol";
import type { MessageAttachment } from "../../../shared/workspace-types";
import { asideMentions } from "../../../shared/mentions";
import { messageProse } from "../../../shared/reply-workflow";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  countAsideTurns,
  defaultAsideTargetId,
  isAcceptedAsideReply,
  isAsideGuestName,
  resolveAsidePersona,
  type AsideAdvisorSpec,
  type AsideAnchorSnapshot,
  type AsideForkOrigin,
} from "../../../shared/aside";
import { logicalModelKey, sameLogicalModel } from "../../../shared/models";
import type { AppConfig } from "../config/config";
import {
  AGENT_PRESETS,
  MODEL_OPTIONS,
  backendForModel,
  effortLevelsForModel,
  type AgentPreset,
  type ModelOption,
} from "../config/presets";
import { prepareSessionAttachments, type AttachedImage } from "../session/handle";
import type { HostRegistry } from "../session/host";
import type { PromptEnvelope } from "../session/types";
import type { SessionConfig } from "../session/types";
import { asideUserText, buildAsidePrompt, hasAcceptedAsideTurn } from "../workspace/aside-context";
import { genId } from "../storage/id";
import type { HistoryResidency } from "../workspace/history-residency";
import type {
  AgentEntry,
  AgentInfo,
  ForwardRef,
  Message,
  MessageQuote,
  WorkspaceInfo,
} from "../workspace/types";
import { asideForwardRef } from "../workspace/aside-state";
import { originLabel, Workspace, type WorkspaceCallbacks } from "../workspace/workspace";
import type { WorkspaceRegistry } from "./workspace-registry";
import type { WsClientHub } from "./ws-hub";

const UNSETTLED_STATUSES = new Set(["streaming", "starting", "dispatching", "queued"]);

export interface AsideHubDeps {
  hydrateAsideQuote: (quote: MessageQuote, target: Workspace) => MessageQuote;
  baseDir: string;
  uploadsDir: string;
  registry: WorkspaceRegistry;
  config: () => AppConfig;
  piConfig: () => Partial<SessionConfig>;
  models: () => ModelOption[];
  hostRegistry: HostRegistry;
  residency: HistoryResidency;
  wsHub: WsClientHub;
  isProjectSealed: (w: Workspace) => boolean;
  toolsFor: (w: Workspace) => ReturnType<import("../project/manager").ProjectManager["toolsFor"]>;
  makeCallbacks: (id: string) => WorkspaceCallbacks;
  attachEvents?: (workspace: Workspace) => void;
  listInfo: (w: Workspace) => WorkspaceInfo;
  unarchiveWorkspace: (w: Workspace) => boolean;
  cancelRetries: (w: Workspace) => void;
  clearRuntimeCaches: (w: Workspace) => void;
}

export interface PriorAdvisorReply {
  asideId: string;
  messageId: string;
  content: string;
  timestamp: number;
}

interface DetachedAdvisor {
  id: string;
  file?: string;
  session: AgentEntry["session"];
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
    ...(msg.kind === "agent" && msg.agentId ? { agentId: msg.agentId } : undefined),
    author,
    content: messageProse(msg),
    ...(replyTo?.content ? { replyToContent: replyTo.content } : undefined),
    ...(images ? { images } : undefined),
    ...(replyToImages ? { replyToImages } : undefined),
  };
}

function findAdvisorByModel(aside: Workspace, modelId: string): AgentEntry | undefined {
  const needle = modelId.trim();
  if (!needle) return undefined;
  for (const entry of aside.agents.values()) {
    if (sameLogicalModel(entry.info.model.trim(), needle)) return entry;
  }
  return undefined;
}

function uniquePresets(presets: readonly AgentPreset[]): AgentPreset[] {
  const out: AgentPreset[] = [];
  const seen = new Set<string>();
  for (const p of presets) {
    const key = p.name.trim().toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(p);
  }
  return out;
}

export class AsideHub {
  constructor(private readonly deps: AsideHubDeps) {}

  findByAnchor(parentWorkspaceId: string, anchorMessageId: string): Workspace | undefined {
    return this.deps.registry.findAsideByAnchor(parentWorkspaceId, anchorMessageId);
  }

  childrenOf(parentWorkspaceId: string): Workspace[] {
    return this.deps.registry.childrenOf(parentWorkspaceId);
  }

  private assertValidSpecEffort(spec: AsideAdvisorSpec): void {
    if (
      spec.effort &&
      effortLevelsForModel(spec.model, this.deps.models())?.includes(spec.effort) === false
    )
      throw new Error(`${spec.model} has no effort ${spec.effort}`);
  }

  private assertValidContextMode(spec: AsideAdvisorSpec): void {
    const m = spec.contextMode;
    if (m !== undefined && m !== "fresh" && m !== "fork")
      throw new Error(`Invalid aside contextMode: ${String(m)}`);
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
        if (m.agentId && matchingAgentIds.has(m.agentId) && isAcceptedAsideReply(m)) {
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
    return this.findLatestPriorReply(parentWorkspaceId, excludeAsideId, (entry) =>
      sameLogicalModel(entry.info.model.trim(), needle),
    );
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
        if (!sameLogicalModel(entry.info.model, modelId)) continue;
        const ts =
          child.aside?.summary?.lastReplyByModel?.[entry.info.model]?.timestamp ??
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

  private collectUsedNames(aside?: Workspace, extraUsedNames?: ReadonlySet<string>): Set<string> {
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
    return usedNames;
  }

  private specForModel(
    parent: Workspace,
    modelId: string,
    presets: AgentPreset[],
    aside?: Workspace,
    extraUsedNames?: ReadonlySet<string>,
    extraSpecs: readonly AsideAdvisorSpec[] = [],
    preferredParentAgentId?: string,
  ): AsideAdvisorSpec {
    const deduped = uniquePresets(presets);
    const usedNames = this.collectUsedNames(aside, extraUsedNames);
    const priorPersona = this.priorPersonaForModel(parent.id, modelId, aside?.id);
    const currentModels = [
      ...(aside ? [...aside.agents.values()].map((e) => e.info.model) : []),
      ...extraSpecs.map((s) => s.model),
    ];
    const resolution = resolveAsidePersona({
      modelId,
      effortLevels: effortLevelsForModel(modelId, this.deps.models()),
      parentAgents: [...parent.agents.values()].map(({ info, session }) => ({
        ...info,
        effort: session.getState().config.effort,
      })),
      ...(preferredParentAgentId !== undefined ? { preferredParentAgentId } : undefined),
      presets: deduped,
      usedNames,
      priorHint: priorPersona
        ? {
            agentName: priorPersona.name,
            agentAvatar: priorPersona.avatar,
            agentColor: priorPersona.color,
          }
        : undefined,
      currentModels,
    });
    if (resolution.kind === "exhausted") {
      throw new Error(
        `Aside guest limit (${resolution.limit}) reached — start a new session for deeper discussion`,
      );
    }
    const { persona } = resolution;
    return {
      name: persona.name,
      model: modelId,
      avatar: persona.avatar,
      color: persona.color,
      ...(persona.defaultEffort !== undefined ? { effort: persona.defaultEffort } : {}),
    };
  }

  // Reserve prior guest persona per model (one owner per name); sendAside deletes on resolve.
  private priorGuestReservations(
    parent: Workspace,
    aside: Workspace | undefined,
    extraModels: readonly string[],
  ): Map<string, string> {
    const models = new Set<string>(extraModels.filter(Boolean));
    const reservations = new Map<string, string>();
    const ownedNames = new Set<string>();
    for (const model of models) {
      if (aside && findAdvisorByModel(aside, model)) continue;
      const prior = this.priorPersonaForModel(parent.id, model, aside?.id);
      if (!prior || !isAsideGuestName(prior.name)) continue;
      const key = prior.name.trim().toLowerCase();
      if (ownedNames.has(key)) continue;
      ownedNames.add(key);
      reservations.set(model, prior.name);
    }
    return reservations;
  }

  private reservedGuestNames(
    reservations: ReadonlyMap<string, string>,
    excludeModel?: string,
  ): Set<string> {
    const names = new Set<string>();
    for (const [model, name] of reservations) {
      if (model !== excludeModel) names.add(name);
    }
    return names;
  }

  private addReadOnlyAdvisor(
    aside: Workspace,
    parentWorkspaceId: string,
    spec: AsideAdvisorSpec,
  ): AgentInfo {
    this.assertValidContextMode(spec);
    const backend = backendForModel(spec.model);
    const modelPreset = MODEL_OPTIONS.find((m) => m.id === spec.model);
    const forked = spec.contextMode === "fork";
    let forkOrigin: AsideForkOrigin | undefined;
    let branched: { sessionId: string; sessionFile: string } | undefined;
    if (forked) {
      const existing = findAdvisorByModel(aside, spec.model.trim());
      if (existing) {
        throw new Error(
          `Aside already has a ${spec.model.trim()} advisor (${existing.info.name}); fork into a new aside instead`,
        );
      }
      const parent = this.deps.registry.root(parentWorkspaceId);
      if (!parent) throw new Error("Parent workspace not found");
      if (!this.deps.residency.load(parent))
        throw new Error("Parent workspace could not be loaded");
      const anchorMsg = parent.findMessage(aside.aside!.anchorMessageId);
      if (!anchorMsg) throw new Error("Fork aside anchor message not found");
      const fork = parent.preparePiFork(anchorMsg, spec.model);
      forkOrigin = fork.origin;
      // Branch now: the advisor's Pi session starts from this file, never fresh.
      branched = fork.branch(this.deps.baseDir, aside.id, aside.cwd);
    }
    const prior = forked
      ? undefined
      : spec.carryForward !== false
        ? this.priorReplyForModel(parentWorkspaceId, spec.model, aside.id)
        : undefined;
    let info: AgentInfo;
    try {
      info = aside.addAgent(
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
        {
          announce: false,
          ...(branched ? { initialSession: branched } : undefined),
        },
      );
    } catch (error) {
      if (branched) {
        try {
          fs.rmSync(branched.sessionFile, { force: true });
        } catch {
          /* preserve original error */
        }
      }
      throw error;
    }
    aside.aside!.advisors[info.id] = {
      agentId: info.id,
      presetName: spec.name,
      ...(forked ? { contextMode: "fork" as const, forkedFrom: forkOrigin } : undefined),
      ...(prior && {
        carriedFromAsideId: prior.asideId,
        carriedFromMessageId: prior.messageId,
        carriedTimestamp: prior.timestamp,
      }),
    };
    if (this.deps.toolsFor)
      aside.agents.get(info.id)?.session.setPanelTools?.(this.deps.toolsFor(aside));
    return info;
  }

  private unarchiveAsideIfNeeded(aside: Workspace): void {
    if (!aside.isArchived) return;
    aside.archivedAt = null;
    this.deps.wsHub.broadcastUI({ type: "workspace_unarchived", workspaceId: aside.id });
  }

  // Initial (branched) session file wins over the live one.
  private sessionFileOf(entry: AgentEntry | undefined): string | undefined {
    const s = entry?.session.getState();
    return s?.config.initialSession?.sessionFile ?? s?.sessionFile ?? undefined;
  }

  // Detach synchronously before filesystem/await: snapshots and disposal events must not see rolled-back advisors.
  private detachAddedAdvisors(
    aside: Workspace,
    addedAgents: readonly AgentInfo[],
  ): DetachedAdvisor[] {
    const detached: DetachedAdvisor[] = [];
    for (let i = addedAgents.length - 1; i >= 0; i--) {
      const added = addedAgents[i];
      const entry = aside.agents.get(added.id);
      const file = this.sessionFileOf(entry);
      if (aside.aside) delete aside.aside.advisors[added.id];
      if (!entry) continue;
      entry.session.removeAllListeners();
      aside.agents.delete(added.id);
      detached.push({ id: added.id, file, session: entry.session });
    }
    return detached;
  }

  private async cleanupDetachedAdvisors(
    hostId: string,
    detached: readonly DetachedAdvisor[],
  ): Promise<void> {
    for (const { file } of detached) {
      if (!file) continue;
      try {
        fs.rmSync(file, { force: true });
      } catch {
        /* preserve original error */
      }
    }
    for (const { id, session } of detached) {
      try {
        const host = this.deps.hostRegistry.get(hostId);
        if (host) await host.destroySession(id);
        else if (session.dispose) await session.dispose();
        else session.abort();
      } catch {
        /* preserve original error */
      }
    }
  }

  private loadCarryForwardReply(
    aside: Workspace,
    agentId: string,
  ): { content: string; timestamp: number } | undefined {
    const meta = aside.aside?.advisors[agentId];
    if (!meta?.carriedFromAsideId || !meta.carriedFromMessageId) return undefined;
    if (hasAcceptedAsideTurn(aside.messages, agentId)) return undefined;
    const sourceAside = this.deps.registry.aside(meta.carriedFromAsideId);
    if (!sourceAside || !this.deps.residency.load(sourceAside)) return undefined;
    const reply = sourceAside.findMessage(meta.carriedFromMessageId);
    if (!reply || !reply.content.trim()) return undefined;
    return { content: reply.content, timestamp: reply.timestamp };
  }

  private resolveUpload(upload: MessageAttachment, kind: "anchor" | "image" | "file") {
    const base = path.basename(upload.url);
    const file = path.join(this.deps.uploadsDir, base);
    // Main-thread anchors can reference remotely mirrored images. As in
    // normal sends, only the basename of a mirrored URL identifies an upload.
    const valid =
      kind === "file"
        ? isUploadFile(upload.url)
        : isUploadImage(kind === "anchor" ? `uploads/${base}` : upload.url);
    if (valid && fs.lstatSync(file, { throwIfNoEntry: false })?.isFile())
      return { ...upload, path: file };
    if (kind === "anchor") return undefined;
    throw new Error(`Uploaded ${kind} is unavailable`);
  }

  private resolveAsideQuote(
    parent: Workspace,
    aside: Workspace,
    quote: MessageQuote,
  ): { forwardRef: ForwardRef; quoteBlock: string; quote: MessageQuote } {
    if (quote.sources?.length) {
      const hydrated = this.deps.hydrateAsideQuote(quote, aside);
      const sources = hydrated.sources;
      if (!sources || sources.length !== quote.sources.length)
        throw new Error("Quoted aside reply not found");
      const content = sources.map((s) => `${s.agentName}: ${s.content}`).join("\n\n");
      return {
        quote: { ...hydrated, content },
        quoteBlock: `[Quoted from aside]:\n${content}`,
        forwardRef: asideForwardRef(hydrated, sources),
      };
    }
    const sourceAsideId =
      quote.asideId ||
      (quote.workspaceId && this.deps.registry.aside(quote.workspaceId)
        ? quote.workspaceId
        : undefined);
    const makePreview = (text: string) => text.slice(0, 120) + (text.length > 120 ? "..." : "");
    const authorFrom = (
      ws: Workspace | undefined,
      msg: Message | undefined,
      fallbackName: string,
      fallbackAvatar: string,
    ): { name: string; avatar: string } => {
      const agentId = msg?.agentId ?? quote.agentId;
      const agent = agentId ? ws?.agents.get(agentId)?.info : undefined;
      if (agent) return { name: agent.name, avatar: agent.avatar };
      const from = msg?.from ?? quote.from;
      if (from) return { name: originLabel(from), avatar: "◆" };
      if (agentId) return { name: fallbackName, avatar: fallbackAvatar };
      return { name: "User", avatar: "👤" };
    };

    if (sourceAsideId) {
      const sourceAside =
        sourceAsideId === aside.id ? aside : this.deps.registry.aside(sourceAsideId);
      if (sourceAside && sourceAside !== aside) this.deps.residency.load(sourceAside);
      const sourceMsg = sourceAside?.findMessage(quote.messageId);
      const content = sourceMsg ? messageProse(sourceMsg) : quote.content;
      const author = authorFrom(sourceAside, sourceMsg, "Advisor", "◆");
      const anchorMessageId = sourceAside?.aside?.anchorMessageId ?? quote.anchorMessageId;
      const forwardRef: ForwardRef = {
        messageId: quote.messageId,
        workspaceId: sourceAsideId,
        asideId: sourceAsideId,
        ...(anchorMessageId ? { anchorMessageId } : undefined),
        fromAgent: author.name,
        fromAvatar: author.avatar,
        preview: makePreview(content),
      };
      const provenance =
        sourceAsideId === aside.id ? author.name : `${author.name} in another aside`;
      return {
        forwardRef,
        quoteBlock: `[Quoted from ${provenance}]:\n${content}`,
        quote: {
          ...quote,
          content,
          workspaceId: sourceAsideId,
          asideId: sourceAsideId,
          ...(anchorMessageId ? { anchorMessageId } : undefined),
        },
      };
    }

    if (!quote.workspaceId || quote.workspaceId === parent.id) {
      const sourceMsg = parent.findMessage(quote.messageId);
      const content = sourceMsg ? messageProse(sourceMsg) : quote.content;
      const author = authorFrom(parent, sourceMsg, parent.name || "Agent", "◆");
      const forwardRef: ForwardRef = {
        messageId: quote.messageId,
        workspaceId: parent.id,
        fromAgent: author.name,
        fromAvatar: author.avatar,
        preview: makePreview(content),
      };
      return {
        forwardRef,
        quoteBlock: `[Quoted from ${author.name} in main session]:\n${content}`,
        quote: { ...quote, content, workspaceId: parent.id },
      };
    }

    const sourceWs = this.deps.registry.root(quote.workspaceId);
    const sourceMsg = sourceWs?.findMessage(quote.messageId);
    const content = sourceMsg ? messageProse(sourceMsg) : quote.content;
    const author = authorFrom(sourceWs, sourceMsg, sourceWs?.name || "Another session", "◆");
    const forwardRef: ForwardRef = {
      messageId: quote.messageId,
      workspaceId: quote.workspaceId,
      fromAgent: author.name,
      fromAvatar: author.avatar,
      preview: makePreview(content),
    };
    return {
      forwardRef,
      quoteBlock: `[Quoted from ${author.name}]:\n${content}`,
      quote: { ...quote, content },
    };
  }

  private buildAsideDispatchPrompt(
    aside: Workspace,
    agentId: string,
    input: Pick<Message, "content" | "images" | "files">,
    excludeFanout?: string,
    quoteBlock?: string,
  ): { prompt: string; included: string[]; attachmentIds?: string[] } {
    const agentMap = new Map<string, AgentInfo>(
      [...aside.agents.entries()].map(([id, entry]) => [id, entry.info]),
    );
    const built = buildAsidePrompt({
      aside: aside.aside!,
      messages: aside.messages,
      agents: agentMap,
      targetAgentId: agentId,
      userText: asideUserText(input),
      ...(quoteBlock ? { quoteBlock } : undefined),
      carryForwardReply: this.loadCarryForwardReply(aside, agentId),
      ...(excludeFanout ? { excludeFanout } : {}),
    });
    const images = new Map<string, AttachedImage>();
    const files = new Map<string, MessageAttachment & { path: string }>();
    const collect = (
      turn: Pick<Message, "images" | "files">,
      kind: "anchor" | "image" = "image",
    ) => {
      for (const item of turn.images ?? []) {
        const image = this.resolveUpload(item, kind);
        if (image) images.set(image.path, image);
      }
      for (const item of turn.files ?? []) {
        const file = this.resolveUpload(item, "file");
        if (file) files.set(file.path, file);
      }
    };
    const state = aside.aside!;
    // Only the anchor is inherited on fork. A queued rebuild must still
    // deliver this input and the exact prior turns present in its prompt.
    if (
      state.advisors[agentId]?.contextMode !== "fork" &&
      !hasAcceptedAsideTurn(aside.messages, agentId)
    ) {
      collect({ images: state.anchor.replyToImages }, "anchor");
      collect(state.anchor, "anchor");
    }
    const included = new Set(built.included);
    for (const turn of aside.messages) {
      if (turn.kind === "user" && included.has(turn.id)) collect(turn);
    }
    collect(input);
    const { attachmentIds, promptPrefix } = prepareSessionAttachments(
      aside.agents.get(agentId)!.session,
      [...images.values()],
      this.deps.uploadsDir,
    );
    const paths = [...files.values()].map(({ name, path }) => JSON.stringify({ name, path }));
    const filePrefix = paths.length ? `[Attached files]\n${paths.join("\n")}\n\n` : "";
    const prompt = (promptPrefix ?? "") + filePrefix + built.prompt;
    return {
      prompt,
      included: built.included,
      ...(attachmentIds?.length ? { attachmentIds } : undefined),
    };
  }

  // Rebuild queued prompt at dispatch so anchor context survives a prior failure.
  prepareAsideDispatch(aside: Workspace, msg: Message, envelope: PromptEnvelope): PromptEnvelope {
    if (!aside.aside || !msg.aside || !msg.queuedFor || !aside.agents.has(msg.queuedFor)) {
      return envelope;
    }
    let quoteBlock: string | undefined;
    if (msg.quote) {
      const parent = this.deps.registry.parentOf(aside);
      quoteBlock = parent
        ? this.resolveAsideQuote(parent, aside, msg.quote).quoteBlock
        : `[Quoted from ${msg.forwardRef?.fromAgent ?? "message"}]:\n${msg.quote.content}`;
    } else if (msg.asideQuote) {
      quoteBlock = `[Quoted from ${msg.asideQuote.fromAgent}]:\n${msg.asideQuote.content}`;
    }
    const built = this.buildAsideDispatchPrompt(
      aside,
      msg.queuedFor,
      msg,
      msg.aside.fanout,
      quoteBlock,
    );
    msg.aside = { ...msg.aside, included: built.included };
    return { ...envelope, text: built.prompt, attachmentIds: built.attachmentIds };
  }

  async sendAside(params: {
    parentWorkspaceId: string;
    anchorMessageId: string;
    content: string;
    images?: MessageAttachment[];
    files?: MessageAttachment[];
    advisors?: AsideAdvisorSpec[];
    targetAgentIds?: string[];
    retryTargetsOnly?: boolean;
    quote?: MessageQuote;
    onAdmitted?: (res: {
      aside: Workspace;
      created: boolean;
      failedAgentIds?: string[];
      failedTargets?: Array<{ agentId: string; error: string }>;
    }) => void;
  }): Promise<{
    aside: Workspace;
    created: boolean;
    failedAgentIds?: string[];
    failedTargets?: Array<{ agentId: string; error: string }>;
  }> {
    const { parentWorkspaceId, anchorMessageId, content } = params;
    if (this.deps.registry.hasAside(parentWorkspaceId)) {
      throw new Error("Asides cannot be nested inside another aside");
    }
    const parent = this.deps.registry.root(parentWorkspaceId);
    if (!parent) throw new Error("Parent workspace not found");
    if (this.deps.isProjectSealed(parent)) throw new Error("Project is sealed");
    // Load without unarchiving: rejected sends must not mutate/broadcast. Unarchived only after validation.
    if (!this.deps.residency.load(parent)) throw new Error("Parent workspace could not be loaded");

    const anchorMsg = parent.findMessage(anchorMessageId);
    if (!anchorMsg) throw new Error("Anchor message not found");
    if (UNSETTLED_STATUSES.has(anchorMsg.status))
      throw new Error("Anchor message is not settled yet");

    let aside = this.findByAnchor(parentWorkspaceId, anchorMessageId);
    const created = !aside;
    if (aside) {
      if (!this.deps.residency.load(aside)) throw new Error("Aside could not be loaded");
    }

    // Retry sends only to named existing advisors; @mentions must not widen targets. Reject before mutation.
    if (params.retryTargetsOnly) {
      if (params.advisors?.length)
        throw new Error("Retry targets-only send cannot add new advisors");
      if (!aside) throw new Error("retryTargetsOnly requires an existing aside");
      if (!params.targetAgentIds?.length)
        throw new Error("retryTargetsOnly requires targetAgentIds");
      for (const id of params.targetAgentIds)
        if (!aside.agents.has(id)) throw new Error(`Advisor not found: ${id}`);
    }

    for (const rawSpec of params.advisors ?? []) this.assertValidContextMode(rawSpec);
    // Preflight every fork before mutation; duplicate seat if any spec for that model forks (either order).
    const specs = params.advisors ?? [];
    const forkModels = new Set(
      specs.filter((s) => s.contextMode === "fork").map((s) => logicalModelKey(s.model.trim())),
    );
    const requestedModels = new Set<string>();
    for (const rawSpec of specs) {
      const model = rawSpec.model.trim();
      const modelKey = logicalModelKey(model);
      if (model && requestedModels.has(modelKey) && forkModels.has(modelKey))
        throw new Error(
          `Aside already has a ${model} advisor in this request; fork into a new aside instead`,
        );
      if (rawSpec.contextMode === "fork") {
        parent.preparePiFork(anchorMsg, model);
        const seated = aside && findAdvisorByModel(aside, model);
        if (seated)
          throw new Error(
            `Aside already has a ${model} advisor (${seated.info.name}); fork into a new aside instead`,
          );
      }
      if (modelKey) requestedModels.add(modelKey);
    }
    const newSpecs: AsideAdvisorSpec[] = [];
    const seenNewNames = new Set<string>();
    const seenNewModels = new Set<string>();
    const presets: AgentPreset[] = uniquePresets([...this.deps.config().presets, ...AGENT_PRESETS]);
    const guestReservations = this.priorGuestReservations(
      parent,
      aside,
      specs.map((s) => logicalModelKey(s.model.trim())),
    );

    for (const rawSpec of specs) {
      const model = rawSpec.model.trim();
      const modelKey = logicalModelKey(model);
      if (!model || seenNewModels.has(modelKey)) continue;
      this.assertValidSpecEffort({ ...rawSpec, model });
      if (aside && findAdvisorByModel(aside, model)) continue;
      const resolved = this.specForModel(
        parent,
        model,
        presets,
        aside,
        new Set([...seenNewNames, ...this.reservedGuestNames(guestReservations, modelKey)]),
        newSpecs,
        // Prefer anchored author for fresh & fork.
        anchorMsg.agentId ?? undefined,
      );
      guestReservations.delete(modelKey);
      const spec: AsideAdvisorSpec = {
        ...resolved,
        ...(rawSpec.effort !== undefined ? { effort: rawSpec.effort } : {}),
        ...(rawSpec.carryForward !== undefined ? { carryForward: rawSpec.carryForward } : {}),
        ...(rawSpec.contextMode !== undefined ? { contextMode: rawSpec.contextMode } : {}),
      };
      this.assertValidSpecEffort(spec);
      seenNewModels.add(modelKey);
      seenNewNames.add(spec.name.trim().toLowerCase());
      newSpecs.push(spec);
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
      });
    }

    // Only seated advisors and this send's draft picks can be addressed.
    const participants = [
      ...[...(aside?.agents.values() ?? [])].map(({ info }) => ({
        ...info,
        presetName: aside?.aside?.advisors[info.id]?.presetName,
      })),
      ...newSpecs.map((spec, index) => ({ ...spec, index })),
    ];
    const mentionedExistingAgentIds = new Set<string>();
    const mentionedNewSpecIndices = new Set<number>();
    if (!params.retryTargetsOnly) {
      for (const { agent } of asideMentions(content, participants)) {
        if ("index" in agent) mentionedNewSpecIndices.add(agent.index);
        else mentionedExistingAgentIds.add(agent.id);
      }
    }

    // Validate fallback targets before mutation; a resolved @mention ignores stale ids.
    let validatedTargetIds: string[] | undefined;
    if (
      !mentionedExistingAgentIds.size &&
      !mentionedNewSpecIndices.size &&
      params.targetAgentIds?.length
    ) {
      validatedTargetIds = [];
      for (const id of params.targetAgentIds) {
        if (!aside?.agents.has(id)) throw new Error(`Advisor not found: ${id}`);
        if (!validatedTargetIds.includes(id)) validatedTargetIds.push(id);
      }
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
          advisors: {},
        },
      );
      this.deps.attachEvents?.(aside);
      // Registered only after all advisors/branches succeed; failures leave no discoverable aside.
    }
    // Existing aside stays archived untouched until advisors below succeed.

    const priorCount = countAsideTurns(aside.messages);
    const hadPrior = aside.agents.size > 0 || priorCount > 0;
    const addedAgents: AgentInfo[] = [];
    const targets = [];
    const resolvedQuote = params.quote
      ? this.resolveAsideQuote(parent, aside, params.quote)
      : undefined;
    try {
      for (const spec of newSpecs) {
        addedAgents.push(this.addReadOnlyAdvisor(aside, parentWorkspaceId, spec));
      }
      const mentionedAddedIds = addedAgents
        .filter((_, i) => mentionedNewSpecIndices.has(i))
        .map((a) => a.id);
      const resolvedMentionIds = [
        ...new Set([...mentionedExistingAgentIds, ...mentionedAddedIds]),
      ].filter((id) => aside.agents.has(id));
      let targetIds = resolvedMentionIds.length
        ? resolvedMentionIds
        : validatedTargetIds?.length
          ? validatedTargetIds
          : addedAgents.map((a) => a.id);
      if (!targetIds.length) {
        const recent = defaultAsideTargetId(
          aside.messages,
          [...aside.agents.values()].map((e) => e.info),
        );
        targetIds = recent ? [recent] : [];
      }

      if (!targetIds.length) throw new Error("No target advisor in aside");
      for (const agentId of targetIds) {
        targets.push({
          agentId,
          ...this.buildAsideDispatchPrompt(
            aside,
            agentId,
            params,
            undefined,
            resolvedQuote?.quoteBlock,
          ),
        });
      }
    } catch (error) {
      await this.cleanupDetachedAdvisors(
        aside.hostId,
        this.detachAddedAdvisors(aside, addedAgents),
      );
      throw error;
    }

    if (created) {
      this.deps.registry.add(aside);
      this.deps.residency.saveIndex();
      if (!this.deps.unarchiveWorkspace(parent))
        throw new Error("Parent workspace could not be loaded");
      this.deps.wsHub.broadcastUI({
        type: "aside_created",
        aside: this.deps.listInfo(aside),
      });
    } else {
      if (!this.deps.unarchiveWorkspace(parent))
        throw new Error("Parent workspace could not be loaded");
      this.unarchiveAsideIfNeeded(aside);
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

    const formatResult = (failed: Array<{ agentId: string; error: string }>) => ({
      aside,
      created,
      ...(failed.length > 0 && {
        failedAgentIds: failed.map((t) => t.agentId),
        failedTargets: failed,
      }),
    });
    const publishAdmitted = (admittedFailures: Array<{ agentId: string; error: string }>) => {
      const nextParentActivity = Math.max(parent.lastActivityAt, aside.lastActivityAt, Date.now());
      if (nextParentActivity > parent.lastActivityAt) {
        parent.lastActivityAt = nextParentActivity;
        this.deps.residency.schedule(parent.id);
      }
      this.deps.residency.schedule(aside.id);
      this.deps.wsHub.broadcastUI({
        type: "workspace_updated",
        workspace: this.deps.listInfo(aside),
      });
      params.onAdmitted?.(formatResult(admittedFailures));
    };

    const { failedTargets } = await aside.sendAsideFanout(content, targets, publishAdmitted, {
      images: params.images,
      files: params.files,
      forwardRef: resolvedQuote?.forwardRef,
      quote: resolvedQuote?.quote,
    });
    return formatResult(failedTargets);
  }

  async inviteAdvisor(
    asideId: string,
    advisor: AsideAdvisorSpec,
  ): Promise<{ aside: Workspace; agent: AgentInfo }> {
    const aside = this.deps.registry.aside(asideId);
    if (!aside?.aside) throw new Error("Aside not found");
    const parent = this.deps.registry.parentOf(aside);
    if (!parent) throw new Error("Parent workspace not found");
    if (this.deps.isProjectSealed(parent)) throw new Error("Project is sealed");
    if (!this.deps.residency.load(aside)) throw new Error("Aside could not be loaded");

    const modelKey = advisor.model.trim();
    if (!modelKey) throw new Error("Advisor model is required");
    this.assertValidContextMode(advisor);
    // Validate before duplicate shortcut/unarchive; invalid effort must not mutate.
    this.assertValidSpecEffort({ ...advisor, model: modelKey });
    let forkAuthorId: string | undefined;
    if (advisor.contextMode === "fork") {
      if (!this.deps.residency.load(parent))
        throw new Error("Parent workspace could not be loaded");
      const anchorMsg = parent.findMessage(aside.aside.anchorMessageId);
      if (!anchorMsg) throw new Error("Fork aside anchor message not found");
      const fork = parent.preparePiFork(anchorMsg, modelKey);
      forkAuthorId = fork.author.id;
      const seated = findAdvisorByModel(aside, modelKey);
      if (seated) {
        throw new Error(
          `Aside already has a ${modelKey} advisor (${seated.info.name}); fork into a new aside instead`,
        );
      }
    }
    const existingByModel = findAdvisorByModel(aside, modelKey);
    if (existingByModel) {
      this.unarchiveAsideIfNeeded(aside);
      return { aside, agent: existingByModel.info };
    }

    const presets = uniquePresets([...this.deps.config().presets, ...AGENT_PRESETS]);
    const resolved = this.specForModel(
      parent,
      modelKey,
      presets,
      aside,
      undefined,
      [],
      forkAuthorId ?? aside.aside?.anchor.agentId ?? undefined,
    );
    const spec: AsideAdvisorSpec = {
      ...resolved,
      ...(advisor.effort !== undefined ? { effort: advisor.effort } : {}),
      ...(advisor.carryForward !== undefined ? { carryForward: advisor.carryForward } : {}),
      ...(advisor.contextMode !== undefined ? { contextMode: advisor.contextMode } : {}),
    };
    this.assertValidSpecEffort(spec);
    const priorCount = countAsideTurns(aside.messages);
    const hadPrior = aside.agents.size > 0 || priorCount > 0;
    const info = this.addReadOnlyAdvisor(aside, aside.aside.parentWorkspaceId, spec);
    this.unarchiveAsideIfNeeded(aside);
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

  async sealChildrenOf(parentWorkspaceId: string): Promise<void> {
    for (const aside of this.childrenOf(parentWorkspaceId)) {
      this.deps.residency.cancel(aside.id);
      this.deps.cancelRetries(aside);
      this.deps.clearRuntimeCaches(aside);
      await aside.seal();
    }
  }

  deleteChildrenOf(parentWorkspaceId: string): void {
    const children = this.childrenOf(parentWorkspaceId);
    for (const aside of children) {
      this.deps.cancelRetries(aside);
      this.deps.clearRuntimeCaches(aside);
      void aside.dispose();
      this.deps.residency.cancel(aside.id);
      this.deps.registry.delete(aside.id);
      this.deps.residency.removeState(aside.id);
      this.deps.wsHub.broadcastUI({ type: "workspace_deleted", workspaceId: aside.id });
    }
    if (children.length) this.deps.residency.saveIndex();
  }
}
