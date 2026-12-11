import type { DiscussionRounds } from "../../../shared/room-targets";
import * as path from "path";
import type { AppConfig } from "../config/config";
import {
  MODEL_OPTIONS,
  backendForModel,
  effortLevelsForModel,
  type Backend,
  type ModelOption,
} from "../config/presets";
import type { ProjectHost, ProjectManager } from "../project/manager";
import type { PushCues } from "../push/cues";
import type { GitScanner } from "../repo/scanner";
import type { HostRegistry } from "../session/host";
import type { CommandInfo } from "../session/types";
import type { HistoryResidency } from "../workspace/history-residency";
import type { ScheduleStore } from "../workspace/schedule-store";
import type {
  WorkspaceInfo,
  MessageQuote,
  ProjectLink,
  QuoteSource,
  AgentInfo,
} from "../workspace/types";
import { Workspace, type WorkspaceCallbacks } from "../workspace/workspace";
import type { AsideHub } from "./aside-hub";
import { mergeLocalCommands } from "./commands";
import { DEPLOY_RETRY } from "./deploy-control";
import { piSessionConfig, type ModelCatalog, type ModelDiscoverySnapshot } from "./model-discovery";
import type { ServerQuotaService } from "./quota-service";
import type { RateLimitRetryScheduler } from "./retry-scheduler";
import { scheduleAction } from "./schedule-actions";
import type { TranscriptWire } from "./transcript-wire";
import type { WsClientHub } from "./ws-hub";

export interface WorkspaceHubDeps {
  baseDir: string;
  uploadsDir: string;
  workspaces: Map<string, Workspace>;
  asides?: Map<string, Workspace>;
  asideHub?: () => AsideHub;
  config: () => AppConfig;
  startupPiAcp: NonNullable<AppConfig["pi"]>["acp"];
  hostRegistry: HostRegistry;
  residency: HistoryResidency;
  transcript: TranscriptWire;
  schedules: ScheduleStore;
  git: GitScanner<Workspace>;
  catalog: ModelCatalog;
  cues: PushCues;
  wsHub: WsClientHub;
  quotaService: ServerQuotaService;
  retries: RateLimitRetryScheduler;
  projects: () => ProjectManager;
  dispatchAllowed: () => boolean;
  isRestored: () => boolean;
  isRecoveryReady: () => boolean;
  observeDeployActivity: () => void;
  track: <T>(work: Promise<T>) => Promise<T>;
}

export class WorkspaceHub {
  private readonly commandsByAgent = new Map<string, Map<string, CommandInfo[]>>();
  private readonly staleLeadToolWorkspaces = new Set<string>();

  constructor(private readonly deps: WorkspaceHubDeps) {}

  isProjectSealed(w: Workspace): boolean {
    return (
      !!w.projectLink && this.deps.projects().get(w.projectLink.projectId)?.status === "sealed"
    );
  }

  private findAny(id: string): Workspace | undefined {
    return this.deps.workspaces.get(id) ?? this.deps.asides?.get(id);
  }

  // A workspace as the list shows it: no history.
  listInfo(w: Workspace): WorkspaceInfo {
    const info = w.getInfo(false);
    if (w.aside) return info;
    info.schedules = this.deps.schedules.list(w.id);
    const projects = this.deps.projects();
    if (projects.awaitsUser(w)) {
      info.awaitsUser = true;
      info.awaitsUserPrompt = projects.awaitsUserPrompt(w);
    }
    return info;
  }

  refreshCommandLanguage(): void {
    const userLanguage = this.deps.config().user.language;
    this.deps.wsHub.broadcastUI({
      type: "commands_update",
      commands: mergeLocalCommands([], userLanguage),
    });
    for (const w of this.deps.workspaces.values()) {
      if (this.isProjectSealed(w)) continue;
      const byAgent = this.commandsByAgent.get(w.id);
      for (const agentId of w.agents.keys()) {
        const existing = byAgent?.get(agentId);
        const commands = mergeLocalCommands(
          existing?.filter((c) => c.source !== "panel") ?? [],
          userLanguage,
        );
        if (existing) byAgent?.set(agentId, commands);
        this.deps.wsHub.broadcastAgentCommands(w.id, agentId, commands);
      }
    }
  }

  initPayload(buildId: string, telemetryEnabled: boolean) {
    const config = this.deps.config();
    const commandsByAgent = Object.fromEntries(
      [...this.deps.workspaces.values()].map((w) => [
        w.id,
        Object.fromEntries(
          (this.isProjectSealed(w) ? [] : [...w.agents.keys()]).map((id) => [
            id,
            this.commandsByAgent.get(w.id)?.get(id) ?? mergeLocalCommands([], config.user.language),
          ]),
        ),
      ]),
    );
    const commands = mergeLocalCommands([], config.user.language);
    const allWorkspaces = [...this.deps.workspaces.values(), ...(this.deps.asides?.values() ?? [])];
    return {
      type: "init",
      sendReceipt: true,
      quota: this.deps.quotaService.state(),
      // Identifies the served bundle; a client that reconnects and sees a
      // different id reloads itself (home-screen apps never reload on their own).
      buildId,
      workspaces: [...this.deps.workspaces.values()].map((w) => this.listInfo(w)),
      asides: [...(this.deps.asides?.values() ?? [])].map((w) => this.listInfo(w)),
      models: this.deps.catalog.models,
      codexAuth: this.deps.catalog.auth,
      commands,
      commandsByAgent,
      extensionUi: allWorkspaces.flatMap((w) => w.getExtensionUi()),
      pendingDialogs: allWorkspaces.flatMap((w) => w.getPendingDialogs()),
      config: {
        presets: config.presets,
        user: config.user,
        models: this.deps.catalog.models,
        codexAuth: this.deps.catalog.auth,
        commands,
        hosts: config.hosts,
        archiveAfterDays: config.workspace.archive_after_days,
        telemetryEnabled,
      },
      hosts: this.deps.hostRegistry.getAllInfo(),
      projects: this.deps.projects().list(),
      issues: this.deps.projects().issueSets(),
    };
  }

  wakeDueSchedules(w: Workspace): void {
    if (
      !this.deps.dispatchAllowed() ||
      this.deps.workspaces.get(w.id) !== w ||
      w.isArchived ||
      this.isProjectSealed(w)
    )
      return;
    const due = this.deps.schedules.list(w.id).filter((s) => s.status === "due_waiting");
    if (!due.length || !this.deps.residency.load(w)) return;
    for (const id of new Set(due.map((s) => s.agentId ?? w.resolveAgent()?.info.id))) {
      if (id) w.dequeueNext(id);
    }
  }

  manageSchedule(
    w: Workspace | undefined,
    action: string,
    args: Parameters<typeof scheduleAction>[3],
    by: "user" | "agent",
  ) {
    if (!w || this.deps.workspaces.get(w.id) !== w) throw new Error("Workspace not found");
    if (!this.deps.dispatchAllowed()) throw new Error(DEPLOY_RETRY);
    if (this.isProjectSealed(w)) throw new Error("Project is sealed");
    return scheduleAction(this.deps.schedules, w, action, args, by);
  }

  makeWorkspace(name: string, cwd: string, hostId?: string, projectLink?: ProjectLink): Workspace {
    const resolvedHostId = hostId || this.deps.hostRegistry.getDefault()?.id || "local";
    const id = genId("ws");
    const workspace = new Workspace(
      id,
      name,
      path.basename(cwd),
      resolvedHostId,
      cwd,
      this.deps.hostRegistry,
      this.makeCallbacks(id),
      { dataDir: this.deps.baseDir, uploadsDir: this.deps.uploadsDir },
    );

    // Same-folder workspaces share the scanner's cache; seed from it so the
    // header has branch/PR info from the first frame.
    const cached = this.deps.git.cached(cwd);
    if (cached) {
      workspace.git = cached.git;
      workspace.pr = cached.pr;
    }
    workspace.projectLink = projectLink;
    this.deps.workspaces.set(id, workspace);
    try {
      this.deps.residency.flush(id);
      this.deps.residency.saveIndex();
    } catch (e) {
      this.deps.workspaces.delete(id);
      void workspace.dispose();
      throw e;
    }
    this.deps.wsHub.broadcastUI({ type: "workspace_created", workspace: workspace.getInfo() });
    return workspace;
  }

  // Deleting a project's lead deletes the project; a worker leaves its
  // objectives.
  deleteWorkspace(workspaceId: string): void {
    const ws = this.deps.workspaces.get(workspaceId);
    if (!ws) return;
    const link = ws.projectLink;
    if (link?.role === "lead" && this.deps.projects().get(link.projectId)) {
      this.deps.projects().delete(link.projectId);
      return;
    }
    if (link && this.deps.projects().get(link.projectId)?.status === "sealed")
      throw new Error("Project is sealed");
    void this.deps.projects().forget(ws);
    this.removeWorkspace(workspaceId);
  }

  removeWorkspace(workspaceId: string): void {
    const ws = this.deps.workspaces.get(workspaceId);
    if (!ws) return;
    this.deps.asideHub?.().deleteChildrenOf(workspaceId);
    this.deps.schedules.invalidate(workspaceId);
    this.deps.projects().recovery.cancel(ws);
    this.deps.retries.cancelWorkspace(ws);
    void ws.dispose();
    this.deps.residency.cancel(workspaceId);
    this.deps.workspaces.delete(workspaceId);
    this.staleLeadToolWorkspaces.delete(workspaceId);
    this.commandsByAgent.delete(workspaceId);
    this.deps.catalog.refresh();
    this.deps.residency.remove(workspaceId);
    this.deps.wsHub.broadcastUI({ type: "workspace_deleted", workspaceId });
  }

  finishAgentAdded(workspace: Workspace, agent: AgentInfo): void {
    const entry = workspace.agents.get(agent.id);
    entry?.session.setPanelTools?.(this.deps.projects().toolsFor(workspace));
    this.deps.residency.flush(workspace.id);
    // With its runtime state (effort, the levels it takes), as agent_updated sends it.
    this.agentCommands(workspace.id, agent.id, []);
    this.deps.wsHub.broadcastUI({
      type: "agent_added",
      workspaceId: workspace.id,
      agent: entry ? workspace.agentInfo(entry) : agent,
    });
    this.deps.projects().leadAgentsChanged(workspace);
  }

  addAgentTo(
    workspace: Workspace,
    name: string,
    model: string,
    avatar: string,
    color: string,
    permissionMode?: string,
    effort?: string,
  ): void {
    const preset = MODEL_OPTIONS.find((m) => m.id === model);
    const backend = backendForModel(model);
    const agent = workspace.addAgent(name, model, avatar, color, {
      backend,
      effort: effort ?? preset?.effort,
      permissionMode,
      ...(backend === "pi" && this.piConfig()),
    });
    this.finishAgentAdded(workspace, agent);
  }

  async sendMessage(
    workspaceId: string,
    content: string,
    target?: string,
    images?: Array<{ name: string; url: string; path: string }>,
    quote?: MessageQuote,
    onAccepted?: () => void,
    rounds?: DiscussionRounds,
  ): Promise<void> {
    const workspace = this.deps.workspaces.get(workspaceId);
    if (!workspace) throw new Error("Workspace not found");
    if (!this.unarchiveWorkspace(workspace)) throw new Error("Workspace could not be loaded");
    const resolvedQuote = quote ? this.hydrateAsideQuote(quote) : undefined;
    const quoteSource =
      resolvedQuote?.workspaceId && resolvedQuote.workspaceId !== workspaceId
        ? this.quoteSource(resolvedQuote)
        : undefined;
    await workspace.sendMessage(
      content,
      target,
      images,
      resolvedQuote,
      onAccepted,
      quoteSource,
      rounds,
    );
    this.deps.residency.schedule(workspaceId);
  }

  private hydrateAsideQuote(quote: MessageQuote): MessageQuote {
    if (!quote.sources?.length) return quote;
    let changed = false;
    const sources = quote.sources.map((source) => {
      const asideId = source.workspaceId || quote.asideId;
      const aside = asideId ? this.deps.asides?.get(asideId) : undefined;
      if (!aside || !this.deps.residency.load(aside)) return source;
      const fullContent = aside.findMessage(source.messageId)?.content;
      if (fullContent && fullContent !== source.content) {
        changed = true;
        return { ...source, content: fullContent };
      }
      return source;
    });
    if (!changed) return quote;
    return {
      ...quote,
      sources,
      content: sources[0]?.content ?? quote.content,
    };
  }

  private quoteSource(quote: MessageQuote): QuoteSource | undefined {
    const source = quote.workspaceId && this.findAny(quote.workspaceId);
    if (!source) return;
    return {
      sessionName: source.name,
      projectName:
        source.projectLink && this.deps.projects().get(source.projectLink.projectId)?.name,
      cwd: source.cwd,
      agent: quote.agentId ? source.agents.get(quote.agentId)?.info : undefined,
    };
  }

  // ---- Archiving -------------------------------------------------------
  // An archived workspace stays in the list but costs nothing: its history
  // is on disk only, its idle CLI child processes are gone, and the branch
  // scanner skips it. Any interaction that needs the history restores it.

  archive(ws: Workspace): void {
    this.deps.asideHub?.().archiveChildrenOf(ws.id);
    this.deps.schedules.invalidate(ws.id);
    const archivedAt = this.deps.residency.archive(ws);
    this.deps.wsHub.broadcastUI({ type: "workspace_archived", workspaceId: ws.id, archivedAt });
  }

  unarchiveWorkspace(ws: Workspace): boolean {
    if (!this.deps.residency.load(ws)) return false;
    if (!ws.isArchived) return true;
    this.deps.residency.unarchive(ws);
    this.deps.wsHub.broadcastUI({ type: "workspace_unarchived", workspaceId: ws.id });
    // Loading history can change both backend switching and occupancy.
    for (const entry of ws.agents.values())
      this.deps.wsHub.broadcastAgentUpdated(ws.id, ws.agentInfo(entry));
    try {
      this.deps.projects().restored(ws);
    } catch (e) {
      console.error(`[projects] ${ws.id} stays outside a project`, e);
    }
    this.deps.projects().showAwaiting(ws);
    return true;
  }

  sweepArchives(): void {
    if (!this.deps.dispatchAllowed()) return;
    this.deps.residency.sweepArchives(this.deps.config().workspace.archive_after_days, (ws) =>
      this.archive(ws),
    );
  }

  piConfig() {
    const { proxy: _proxy, ...acp } = this.deps.startupPiAcp ?? {};
    return {
      ...piSessionConfig(this.deps.config()),
      piAcp: this.deps.startupPiAcp ? acp : undefined,
    };
  }

  modelDiscoverySnapshot(): ModelDiscoverySnapshot {
    const liveBackends = new Set<Backend>();
    for (const workspace of this.deps.workspaces.values()) {
      if (workspace.isArchived) continue;
      for (const { session } of workspace.agents.values()) {
        const backend = session.getState().config.backend;
        if (backend === "pi" || backend === "codex") liveBackends.add(backend);
      }
    }
    return this.deps.catalog.snapshot(this.deps.config(), liveBackends);
  }

  refreshLeadTools(workspace: Workspace): void {
    if (workspace.projectLink?.role !== "lead" || this.isProjectSealed(workspace)) {
      this.staleLeadToolWorkspaces.delete(workspace.id);
      return;
    }
    // Never mutate panel tools on an active/busy Lead mid-conversation so prompt cache is preserved.
    if (!workspace.isIdle) {
      this.staleLeadToolWorkspaces.add(workspace.id);
      return;
    }
    this.staleLeadToolWorkspaces.delete(workspace.id);
    this.applyPanelTools(workspace);
  }

  applyPanelTools(workspace: Workspace): void {
    if (workspace.aside) return;
    const tools = this.deps.projects().toolsFor(workspace);
    for (const agent of workspace.agents.values()) agent.session.setPanelTools?.(tools);
  }

  flushPendingLeadTools(workspace: Workspace): void {
    if (!this.staleLeadToolWorkspaces.has(workspace.id)) return;
    this.refreshLeadTools(workspace);
  }

  modelsChanged(previous: ModelOption[], models: ModelOption[]): void {
    this.deps.wsHub.broadcastUI({ type: "models_update", models });
    for (const workspace of this.deps.workspaces.values()) {
      for (const agent of workspace.agents.values()) {
        const id = agent.info.model;
        if (
          JSON.stringify(effortLevelsForModel(id, previous)) !==
          JSON.stringify(effortLevelsForModel(id, models))
        )
          this.deps.wsHub.broadcastAgentUpdated(workspace.id, workspace.agentInfo(agent));
      }
      if (workspace.projectLink?.role === "lead") this.refreshLeadTools(workspace);
    }
  }

  removeProjectRuntimeCaches(projectId: string): void {
    for (const workspace of this.deps.workspaces.values()) {
      if (workspace.projectLink?.projectId !== projectId) continue;
      this.deps.schedules.invalidate(workspace.id);
      this.commandsByAgent.delete(workspace.id);
      for (const agentId of workspace.agents.keys())
        this.deps.wsHub.broadcastAgentCommands(workspace.id, agentId, []);
    }
    this.deps.catalog.refresh();
  }

  private workspaceTurnIdle(workspace: Workspace): void {
    this.deps.projects().workerIdle(workspace);
    this.flushPendingLeadTools(workspace);
  }

  private agentCommands(wsId: string, agentId: string, list: CommandInfo[]): void {
    let workspace = this.commandsByAgent.get(wsId);
    const current = this.findAny(wsId);
    if (!current?.agents.has(agentId)) {
      workspace?.delete(agentId);
      if (workspace?.size === 0) this.commandsByAgent.delete(wsId);
      if (current) this.deps.wsHub.broadcastAgentCommands(wsId, agentId, []);
      this.deps.catalog.refresh();
      return;
    }
    if (!workspace) this.commandsByAgent.set(wsId, (workspace = new Map<string, CommandInfo[]>()));
    const commands = mergeLocalCommands(list, this.deps.config().user.language);
    workspace.set(agentId, commands);
    this.deps.wsHub.broadcastAgentCommands(wsId, agentId, commands);
  }

  projectHost(): ProjectHost {
    return {
      dispatchAllowed: () => this.deps.dispatchAllowed(),
      agentScheduleEnabled: () => this.deps.config().workspace.agent_schedule,
      scheduleAction: (w, action, args) =>
        JSON.stringify(this.manageSchedule(w, action, args, "agent")),
      recoveryReady: () => this.deps.isRecoveryReady(),
      quotaState: () => this.deps.quotaService.state(),
      workspaces: () => this.deps.workspaces.values(),
      workspace: (id) => this.deps.workspaces.get(id),
      createWorkspace: (name, cwd, link) => this.makeWorkspace(name, cwd, undefined, link),
      addAgent: (w, name, model, avatar, color, effort) =>
        this.addAgentTo(w, name, model, avatar, color, undefined, effort),
      agentPresets: () => this.deps.config().presets,
      userLanguage: () => this.deps.config().user.language,
      projectDefaults: () => {
        const config = this.deps.config();
        return {
          ...config.projects,
          ...(!config.projects.model && {
            model: config.pi?.default_model,
            effort: config.pi?.default_effort,
          }),
        };
      },
      modelOptions: () => this.deps.catalog.models,
      modelDiscoveryIssue: () => this.deps.catalog.issue(this.deps.config()),
      isLeadOnline: (project) =>
        Boolean(project.lead && this.deps.hostRegistry.get(project.lead.hostId)?.connected),
      removeWorkspace: (id) => this.removeWorkspace(id),
      archiveWorkspace: (w) => {
        if (!w.isIdle) return false;
        if (!w.isArchived) this.archive(w);
        return true;
      },
      restoreWorkspace: (w) => this.unarchiveWorkspace(w),
      loadWorkspace: (w) => this.deps.residency.load(w),
      history: this.deps.residency.searchIndex,
      persistWorkspace: (w) => this.deps.residency.schedule(w.id),
      saveWorkspaceNow: (w) => this.deps.residency.flush(w.id),
      cancelWorkspaceTimers: (w) => this.deps.retries.cancelWorkspace(w),
      onWorkerWaiting: (w) => this.deps.cues.waiting(w),
      onWorkersSettling: (w) => this.deps.cues.flush(w),
      onRecoveredReply: (w, agentId, reply, direct, ids) =>
        this.deps.cues.conclusion(w, agentId, reply, direct, ids),
      onRecoveryExhausted: (w) => {
        if (w.leadOutage) this.deps.cues.failure(w, w.leadOutage.agentId);
      },
      workspaceChanged: (w) =>
        this.deps.wsHub.broadcastUI({ type: "workspace_updated", workspace: this.listInfo(w) }),
      broadcast: (msg) => this.deps.wsHub.broadcastUI(msg),
    };
  }

  makeCallbacks(id: string): WorkspaceCallbacks {
    return {
      ...this.deps.transcript.callbacks((frame) => this.deps.wsHub.broadcastUI(frame)),
      schedules: this.deps.schedules,

      onAgentBusy: (wsId, agentId, streamAt) => {
        this.deps.wsHub.broadcastUI({ type: "agent_busy", workspaceId: wsId, agentId, streamAt });
        const ws = this.deps.workspaces.get(wsId);
        if (ws) this.deps.projects().showAwaiting(ws);
      },
      onAgentIdle: (wsId, agentId) => {
        this.deps.wsHub.broadcastUI({ type: "agent_idle", workspaceId: wsId, agentId });
        // A finished turn is the moment a PR is likely to have appeared or
        // moved; refresh it on the next scan instead of waiting a minute.
        const ws = this.deps.workspaces.get(wsId);
        if (!ws) return;
        this.deps.git.requestPrRefresh(ws.cwd);
        this.workspaceTurnIdle(ws);
        const agent = ws.agents.get(agentId);
        const provider = agent && this.deps.quotaService.providerForModel(agent.info.model);
        if (provider && this.deps.wsHub.size > 0)
          this.deps.quotaService.refresh({ force: false, providers: [provider] });
      },
      onAgentState: (wsId, agentId, state) => {
        this.deps.wsHub.broadcastUI({ type: "agent_state", workspaceId: wsId, agentId, state });
        const ws = this.deps.workspaces.get(wsId);
        if (ws) this.deps.projects().showAwaiting(ws, true);
        if (ws && state === "idle") this.workspaceTurnIdle(ws);
      },
      onLeadTerminal: (w, agentId, reply, interrupted, liveTurn) => {
        if (w.aside) return;
        this.deps.projects().recovery.terminal(w, agentId, reply, interrupted);
        if (liveTurn) this.deps.cues.terminal(w, agentId, reply, interrupted);
      },
      onLeadStop: (w, agentId) => {
        if (!w.aside) this.deps.projects().recovery.stop(w, agentId);
      },
      prepareManualInput: (w, agentId, pair) =>
        w.aside ? undefined : this.deps.projects().recovery.manual(w, agentId, pair),
      onSaveNow: () => this.deps.residency.flush(id),
      canDequeue: () => this.deps.isRestored(),
      canDispatch: (w) => {
        if (!this.deps.dispatchAllowed()) return false;
        if (w.aside) {
          const parent = this.deps.workspaces.get(w.aside.parentWorkspaceId);
          return !parent || !this.isProjectSealed(parent);
        }
        return !this.isProjectSealed(w);
      },
      onDeployActivity: () => this.deps.observeDeployActivity(),
      trackCleanup: (work) => this.deps.track(work),
      ensureLoaded: (w) => this.deps.residency.load(w),
      onReportDeliveryState: (reportId, state, meta) => {
        const w = this.deps.workspaces.get(id);
        if (w) this.deps.projects().mirrorReportDelivery(w, reportId, state, meta);
      },
      onExtensionUi: (event) => this.deps.wsHub.broadcastUI({ type: "extension_ui", event }),
      onUiDialogRequest: (dialog) => {
        this.deps.observeDeployActivity();
        this.deps.wsHub.broadcastUI({ type: "ui_dialog_request", dialog });
        const w = this.deps.workspaces.get(id);
        if (w) this.deps.projects().showAwaiting(w, true);
      },
      onUiDialogResolved: (dialog) => {
        this.deps.wsHub.broadcastUI({ type: "ui_dialog_resolved", ...dialog });
        const w = this.deps.workspaces.get(id);
        if (w) this.deps.projects().showAwaiting(w);
      },
      onCommandsUpdate: (agentId, commands) => this.agentCommands(id, agentId, commands),
      onSessionCapabilities: (wsId, agentId) => {
        this.deps.catalog.refresh();
        const w = this.findAny(wsId);
        const agent = w?.agents.get(agentId);
        if (w && agent) this.deps.wsHub.broadcastAgentUpdated(wsId, w.agentInfo(agent));
      },
      onRateLimit: (wsId, agentId, info) => this.deps.retries.handleRateLimit(wsId, agentId, info),
      onMessageRemoved: (wsId, messageId) =>
        this.deps.wsHub.broadcastMessageRemoved(
          wsId,
          messageId,
          this.findAny(wsId)?.hasQueuedInput,
        ),
      onAgentUpdated: (wsId, agent, transient) => {
        this.deps.wsHub.broadcastAgentUpdated(wsId, agent);
        if (!transient) this.deps.residency.schedule(wsId);
      },
      onAgentActivity: (wsId, agentId, activity) => {
        this.deps.wsHub.broadcastUI({
          type: "agent_activity",
          workspaceId: wsId,
          agentId,
          activity,
        });
      },
      modelOptions: () => this.deps.catalog.models,
      piConfig: () => this.piConfig(),
      userLanguage: () => this.deps.config().user.language,
      onSessionReplaced: (workspace, session) => {
        if (!workspace.aside) session.setPanelTools?.(this.deps.projects().toolsFor(workspace));
      },
    };
  }
}

function genId(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}
