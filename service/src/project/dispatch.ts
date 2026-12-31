import { sameLogicalModel, splitAcpEffortModel } from "../../../shared/models";
import * as os from "os";
import * as path from "path";
import {
  AGENT_PRESETS,
  MODEL_OPTIONS,
  effortLevelsForModel,
  type AgentPreset,
} from "../config/presets";
import { resolveWorkspacePath } from "../repo/dirs";
import { gitHeadFullSync } from "../repo/git";
import {
  ModelSelectionError,
  canonicalizeModelId,
  invalidExplicitModel,
  noModelsAvailable,
  projectModelCatalog,
  projectModelDisabled,
} from "../session/model-selection";
import { randomUUID } from "node:crypto";
import type { ReportJournalEntry, ReportJournalStore, WorkAction } from "./report-journal";
import { WorkContext } from "./work-context";
import {
  applyWorkAction,
  describeWork,
  isInspection,
  planAssignment,
  planVerdict,
  reviewableReports,
} from "./work";
import type {
  Assignment,
  MessageOrigin,
  ReviewBinding,
  ReviewRouteContext,
} from "../workspace/types";
import type { Workspace } from "../workspace/workspace";
import type { ProjectBoard } from "./board";
import type { ProjectHost } from "./host";
import { oneLine, projectLead, projectMembers } from "./session-view";
import type { Project, ProjectStore } from "./store";
import {
  WORKER_REPORT_NOTICE,
  selectablePresetNames,
  type ManageWork,
  type PanelCaller,
  type ReviewDispatchArgs,
  type StartSessionArgs,
} from "./domain";

// A lead asked to start everything at once must not spawn a burst of CLI
// sessions on the user's account: worker tasks go out this far apart.
export const START_SPACING_MS = 15_000;

// Two peers can keep answering each other with nobody watching; past this
// many messages between two workspaces within the window, message_project is
// refused until it calms down.
const PEER_LIMIT = 6;
const PEER_WINDOW_MS = 10 * 60_000;

export interface ProjectDispatchDeps {
  baseDir: string;
  store: ProjectStore;
  board: ProjectBoard;
  journal(id: string): ReportJournalStore;
  host: ProjectHost;
  requireActive(id: string): Project;
  onQueuedMessage(w: Workspace): void;
  onStopWorker(w: Workspace): void;
  onSessionUnavailable?(projectId: string, sessionId: string): void;
}

interface ScheduledTimer {
  projectId: string;
  label?: string;
  dueAt: number;
}

export class ProjectDispatch {
  // Times handed out by takeStartSlot that are not long past.
  private slots: number[] = [];
  private readonly peerLog = new Map<string, number[]>();
  private readonly timers = new Map<ReturnType<typeof setTimeout>, ScheduledTimer>();
  private closed = false;

  readonly context: WorkContext;
  constructor(private readonly deps: ProjectDispatchDeps) {
    this.context = new WorkContext(deps);
  }

  get timerCount(): number {
    return this.timers.size;
  }

  timerDetails(limit = 10): string[] {
    const now = Date.now();
    return [...this.timers.values()]
      .sort((a, b) => a.dueAt - b.dueAt)
      .slice(0, limit)
      .map((meta) => {
        const remainingSec = Math.max(0, Math.ceil((meta.dueAt - now) / 1000));
        const desc = meta.label ?? `Scheduled project timer (${meta.projectId})`;
        return `${desc} (~${remainingSec}s left)`;
      });
  }

  close(): void {
    this.closed = true;
    for (const t of this.timers.keys()) clearTimeout(t);
    this.timers.clear();
  }

  cancelTimer(timer: ReturnType<typeof setTimeout>): void {
    clearTimeout(timer);
    this.timers.delete(timer);
  }

  cancelProjectTimers(projectId: string): void {
    for (const [timer, meta] of this.timers) {
      if (meta.projectId !== projectId) continue;
      clearTimeout(timer);
      this.timers.delete(timer);
    }
  }

  // A throw in a timer would take the server down.
  later(
    projectId: string,
    ms: number,
    fn: () => void,
    label?: string,
  ): ReturnType<typeof setTimeout> | undefined {
    if (this.closed || this.deps.store.get(projectId)?.status !== "active") return undefined;
    const dueAt = Date.now() + Math.max(0, ms);
    const t = setTimeout(() => {
      this.timers.delete(t);
      try {
        if (this.deps.store.get(projectId)?.status === "active") fn();
      } catch (e) {
        console.error("[projects]", e);
      }
    }, ms);
    this.timers.set(t, { projectId, label, dueAt });
    return t;
  }

  assertDispatchAllowed(): void {
    if (this.deps.host.dispatchAllowed?.() === false)
      throw new Error("Deployment is sealing this server. Retry shortly.");
  }

  modelCatalog() {
    const options = this.deps.host.modelOptions?.();
    const config = this.deps.host.projectDefaults?.();
    const ids = (options ?? MODEL_OPTIONS).map((model) => model.id);
    return { options, config, ...projectModelCatalog(ids, config) };
  }

  // Lead and worker launch share catalog validation, but a worker can take
  // its explicit model from a named preset (and gets that error source).
  resolveModel(requestModel?: string, presetModel?: string) {
    const { options, models, config, defaultModel, configuredModel, allExcluded } =
      this.modelCatalog();
    const explicit = requestModel ?? presetModel;
    if (projectModelDisabled(explicit, config))
      throw new Error("Model disabled for project dispatch");
    let model: string | undefined;
    if (explicit !== undefined) {
      model = canonicalizeModelId(models, explicit);
      if (!model) {
        throw invalidExplicitModel(
          requestModel !== undefined ? "request.model" : "agent_presets.model",
        );
      }
      if (projectModelDisabled(model, config))
        throw new Error("Model disabled for project dispatch");
    } else {
      model = defaultModel;
    }
    if (model === undefined) {
      if (allExcluded) throw new Error("All models disabled for project dispatch");
      const issue = this.deps.host.modelDiscoveryIssue?.();
      throw issue ? new ModelSelectionError(issue) : noModelsAvailable();
    }
    const levels = effortLevelsForModel(model, options);
    const supported = (effort: string | undefined) =>
      effort !== undefined && levels?.includes(effort) !== false ? effort : undefined;
    const impliedEffort =
      explicit !== undefined && model !== explicit
        ? supported(splitAcpEffortModel(explicit)?.effort)
        : undefined;
    const configuredImplied =
      (explicit === undefined || model === configuredModel) &&
      configuredModel !== undefined &&
      config?.model !== undefined &&
      configuredModel !== config.model
        ? supported(splitAcpEffortModel(config.model)?.effort)
        : undefined;
    const configuredEffort =
      configuredModel !== undefined && model === configuredModel
        ? supported(config?.effort)
        : undefined;
    const presetImpliedEffort =
      presetModel !== undefined &&
      model !== presetModel &&
      model === canonicalizeModelId(models, presetModel)
        ? supported(splitAcpEffortModel(presetModel)?.effort)
        : undefined;
    const defaultEffort = configuredEffort ?? configuredImplied;
    return { model, levels, defaultEffort, impliedEffort, presetImpliedEffort };
  }

  agentPresets(builtIn = false): AgentPreset[] {
    const config = this.deps.host.projectDefaults?.();
    const configured = this.deps.host.agentPresets?.() ?? AGENT_PRESETS;
    const excluded = new Set(config?.disabled_presets);
    for (const preset of configured) {
      if (projectModelDisabled(preset.model, config)) excluded.add(preset.name);
    }
    return (builtIn ? AGENT_PRESETS : configured).filter((p) => !excluded.has(p.name));
  }

  // The first time `earliest` ms from now or later that is START_SPACING_MS
  // clear of every other start: worker tasks, the lead's messages that wake
  // a worker, rate-limit retries and a restart's queued messages each take
  // one, so no two sessions start together. Returns its delay.
  takeStartSlot(earliest = 0): number {
    const now = Date.now();
    this.slots = this.slots.filter((t) => t > now - START_SPACING_MS).sort((a, b) => a - b);
    let at = now + earliest;
    for (const t of this.slots) {
      if (at <= t - START_SPACING_MS) break;
      if (at < t + START_SPACING_MS) at = t + START_SPACING_MS;
    }
    this.slots.push(at);
    return at - now;
  }

  // `text` is what the panel shows, `prompt` what the model reads. Throws
  // when the target cannot take it, so the tool reports the failure.
  deliver(
    target: Workspace,
    text: string,
    from: MessageOrigin,
    prompt: string,
    assignment?: Assignment,
    deliveryId?: string,
  ): "sent" | "queued" | "steered" {
    this.prepareDelivery(target);
    return this.deliverPrepared(target, text, from, prompt, assignment, deliveryId);
  }

  private prepareDelivery(target: Workspace): void {
    this.assertDispatchAllowed();
    if (!target.resolveAgent()) throw new Error(`"${target.name}" has no agent`);
    target.assertWritable();
    if (!this.deps.host.restoreWorkspace(target))
      throw new Error(`"${target.name}" cannot be loaded`);
  }

  private deliverPrepared(
    target: Workspace,
    text: string,
    from: MessageOrigin,
    prompt: string,
    assignment?: Assignment,
    deliveryId?: string,
  ) {
    // A waiting notice may be saved in the lead before the worker's answer marker.
    const existing = deliveryId ? target.findMessage(deliveryId) : undefined;
    if (existing)
      return existing.status === "queued" ? (existing.steering ? "steered" : "queued") : "sent";
    const outcome = target.deliver(text, from, prompt, assignment, deliveryId);
    this.deps.host.persistWorkspace(target);
    return outcome;
  }

  private deliverFromLead(
    projectId: string,
    target: Workspace,
    text: string,
    assignment?: Assignment,
    prompt?: string,
  ) {
    const delay = this.spaceStart(target);
    const lead = projectLead(this.deps.host, this.deps.store.get(projectId));
    const outcome = this.deliverPrepared(
      target,
      text,
      { workspaceId: lead?.id ?? "", name: "lead", role: "lead" },
      prompt ?? `[From the project lead]\n\n${text}`,
      assignment,
    );
    return { delay, outcome };
  }

  // A lead's message that starts a worker's turn goes out spaced from the
  // others: it waits as a queued message (saved, shown, ahead of any
  // follow-up) behind a pause on the worker's agent; after a restart the
  // server's spaced dequeue sends it. Returns the wait.
  private spaceStart(w: Workspace): number {
    const agent = w.resolveAgent();
    const now = Date.now();
    if (!agent || w.isAgentOccupied(agent.info.id, now)) return 0;
    const delay = this.takeStartSlot();
    if (delay > 0) {
      const agentId = agent.info.id;
      w.pauseAgent(agentId, now + delay);
      this.later(
        w.projectLink!.projectId,
        delay,
        () => {
          if (this.deps.host.workspace(w.id) === w) w.endPause(agentId);
        },
        `Worker start stagger pause: "${oneLine(w.name, 80) || w.id}"`,
      );
    }
    return delay;
  }

  private workerPreset(
    projectId: string,
    presets: AgentPreset[],
    model: string,
    effort?: string,
  ): AgentPreset {
    const modelMatches = presets.filter(
      (p) => p.model !== undefined && sameLogicalModel(p.model, model),
    );
    let candidates =
      effort === undefined
        ? []
        : modelMatches.filter(
            (p) => (p.effort ?? splitAcpEffortModel(p.model!)?.effort) === effort,
          );
    if (!candidates.length) candidates = modelMatches;
    if (!candidates.length) candidates = presets.filter((p) => !p.model);
    if (!candidates.length) candidates = this.agentPresets(true);
    if (!candidates.length) return { name: "Worker", avatar: "W", color: "#8AB4F8" };
    if (candidates.length === 1) return candidates[0];

    const workers = projectMembers(this.deps.host.workspaces(), projectId).filter(
      (w) => w.projectLink?.role === "worker",
    );
    const identities = workers.map((w) => w.resolveAgent()?.info);
    let picked = candidates[0];
    let fewest = Infinity;
    for (const candidate of candidates) {
      const count = identities.filter(
        (info) => info?.name === candidate.name && info.avatar === candidate.avatar,
      ).length;
      if (count < fewest) {
        picked = candidate;
        fewest = count;
      }
    }
    return picked;
  }

  // A session the lead may send work to, stop or archive.
  private managed(projectId: string, sessionId: string): Workspace {
    this.deps.requireActive(projectId);
    const w = this.deps.host.workspace(sessionId);
    if (
      !w ||
      w.aside ||
      w.projectLink?.projectId !== projectId ||
      w.projectLink.role !== "worker"
    ) {
      throw new Error(`No session ${sessionId} in this project`);
    }
    if (w.projectLink.unreported) throw new Error(unreportedError(w));
    return w;
  }

  resolveReviewBinding(
    projectId: string,
    workerId: string | undefined,
    args: ReviewDispatchArgs & { inspectReportId?: string },
  ): ReviewBinding | undefined {
    if (args.reviewSessionId === undefined) {
      if (args.reviewMode !== undefined || args.maxRounds !== undefined)
        throw new Error("review_mode and max_rounds require review_session_id");
      return undefined;
    }
    if (args.inspectReportId !== undefined)
      throw new Error("review_session_id cannot be combined with inspect_report_id");
    this.managed(projectId, args.reviewSessionId);
    if (workerId !== undefined && args.reviewSessionId === workerId)
      throw new Error("review_session_id must be a different worker session");
    const mode = args.reviewMode ?? "report_challenge";
    const maxRounds = args.maxRounds ?? (mode === "code_blind" ? 2 : 4);
    if (!Number.isInteger(maxRounds) || maxRounds < 1 || maxRounds > 10)
      throw new Error("max_rounds must be an integer between 1 and 10");
    return { sessionId: args.reviewSessionId, mode, maxRounds };
  }

  startSession(projectId: string, a: StartSessionArgs, callId: string = randomUUID()): string {
    const saved = this.retry(projectId, callId, "start");
    if (saved) return saved;
    this.assertDispatchAllowed();
    const project = this.deps.store.require(projectId);
    const input =
      a.cwd === "~" || a.cwd.startsWith("~/") ? path.join(os.homedir(), a.cwd.slice(1)) : a.cwd;
    const lead = projectLead(this.deps.host, project);
    const cwd = resolveWorkspacePath(
      path.resolve(project.root ?? lead?.cwd ?? this.deps.baseDir, input),
    );
    if (!cwd) {
      throw new Error(
        `Not a directory: ${a.cwd}. Create it first${project.root ? ` (a worktree: git -C ${project.root} worktree add <path> -b <branch>)` : ""}.`,
      );
    }
    const presets = this.agentPresets();
    const matches = a.preset === undefined ? [] : presets.filter((p) => p.name === a.preset);
    const [chosen] = matches;
    if (a.preset !== undefined && !chosen) {
      const names = selectablePresetNames(presets.map((p) => p.name));
      throw new Error(`Unknown preset ${JSON.stringify(a.preset)}; one of: ${names || "(none)"}`);
    }
    if (matches.length > 1)
      throw new Error(
        `Ambiguous preset ${JSON.stringify(a.preset)}; ${matches.length} presets have this name`,
      );
    const { model, levels, defaultEffort, impliedEffort, presetImpliedEffort } = this.resolveModel(
      a.model,
      chosen?.model,
    );
    if (a.effort && levels && !levels.includes(a.effort)) {
      throw new Error(
        levels.length
          ? `${model} has no effort ${a.effort}; one of: ${levels.join(", ")}`
          : `${model} takes no effort level`,
      );
    }
    if (a.taskId !== undefined && a.taskIds !== undefined)
      throw new Error("Use task_id or task_ids");
    const scope = planAssignment(this.deps.board, projectId, {
      ...a,
      taskIds: a.taskId === undefined ? a.taskIds : [a.taskId],
    });
    if (a.inspectReportId !== undefined) this.context.resolve(projectId, a.inspectReportId);
    const review = this.resolveReviewBinding(projectId, undefined, a);
    // A named preset's effort prevails over the project default; a model
    // override with a preset does not implicitly inherit the project's effort.
    // A legacy effort-qualified ACP model supplies its implied effort when no
    // higher-precedence explicit effort is set.
    const presetEffort =
      chosen?.effort !== undefined && levels?.includes(chosen.effort) ? chosen.effort : undefined;
    let effort: string | undefined;
    if (a.effort != null) {
      effort = a.effort;
    } else if (presetEffort !== undefined) {
      effort = presetEffort;
    } else if (impliedEffort !== undefined) {
      effort = impliedEffort;
    } else if (presetImpliedEffort !== undefined) {
      effort = presetImpliedEffort;
    } else if (chosen?.effort === undefined && (!chosen || a.model === undefined)) {
      effort = defaultEffort;
    }
    const preset = chosen ?? this.workerPreset(projectId, presets, model, effort);
    const w = this.deps.host.createWorkspace(a.title, cwd, {
      projectId,
      role: "worker",
      ...(a.isolated && { isolated: true }),
    });
    try {
      this.deps.host.addAgent(w, preset.name, model, preset.avatar, preset.color, effort);
    } catch (e) {
      this.deps.host.removeWorkspace(w.id);
      throw e;
    }
    const { delay, warning } = this.dispatchWork(
      projectId,
      w,
      {
        ...scope,
        action: "start",
        inspectReportId: a.inspectReportId,
        review,
        workerWsId: w.id,
        callId,
        leadWsId: lead!.id,
        inputId: randomUUID(),
        state: "pending",
      },
      a.task,
    );
    const started = `Started session ${w.id} ("${a.title}") in ${cwd} on ${model}.`;
    const spacing =
      delay > 0 ? ` Its task goes out in ${Math.ceil(delay / 1000)} s: starts are spaced out.` : "";
    return `${started}${spacing} ${WORKER_REPORT_NOTICE}${warning}`;
  }

  private retry(id: string, callId: string, action: WorkAction["action"], sid?: string) {
    const journal = this.deps.journal(id);
    const saved = journal.workActions().find((a) => a.callId === callId);
    if (!saved) return;
    if (
      saved.action !== action ||
      (sid && saved.workerWsId !== sid) ||
      saved.leadWsId !== projectLead(this.deps.host, this.deps.store.get(id))?.id
    )
      throw new Error("Call ID already used for different work");
    const w = this.managed(id, saved.workerWsId);
    if (saved.inputId && !this.deps.host.loadWorkspace(w))
      throw new Error("Worker history unavailable");
    const state =
      saved.state === "pending" || saved.state === "waiting"
        ? applyWorkAction(this.deps.board, journal, id, w, saved)
        : saved.state;
    const status = saved.inputId && w.findMessage(saved.inputId)?.status;
    const delivery = !saved.inputId
      ? "silent"
      : status === "done"
        ? "delivered"
        : status === "error"
          ? "rejected"
          : (status ?? "cancelled or unavailable");
    return `Already recorded ${action} for ${w.id} ${saved.reportId ?? ""} (${describeWork(saved)}). ${delivery}. Board: ${state}.${this.remainingReview(id, saved)}`;
  }

  private remainingReview(id: string, action: WorkAction) {
    if (action.action !== "accept") return "";
    const [rest] = reviewableReports(
      this.deps.board,
      id,
      this.deps.journal(id),
      action.workerWsId,
      action.reportId,
    );
    return rest ? ` Still pending Lead review: ${describeWork(rest)}.` : "";
  }

  private dispatchWork(
    id: string,
    w: Workspace,
    action: WorkAction,
    text?: string,
    extra?: {
      reviewRoute?: ReviewRouteContext;
      reviewRound?: number;
      reviewProxy?: Assignment["reviewProxy"];
    },
  ) {
    const { inputId, objectiveId, taskIds, issueIds, reportId } = action;
    if (inputId) {
      this.assertDispatchAllowed();
      if (w.hasPendingDialogs) throw new Error(`"${w.name}" is waiting for the user in a dialog`);
      if (!w.resolveAgent() || !this.deps.host.loadWorkspace(w))
        throw new Error("Worker unavailable");
    }
    const journal = this.deps.journal(id);
    const assignment: Assignment | undefined = inputId
      ? {
          assignmentId: inputId,
          objectiveId,
          taskIds,
          issueIds,
          objectiveInstanceId: action.objectiveInstanceId,
          issueInstances: action.issueInstances,
          reviewedReportId: reportId,
          inspectReportId: action.inspectReportId,
          evidenceReportId: action.evidenceReportId,
          startSha: action.inspectReportId
            ? undefined
            : action.reportId
              ? journal.getByReportId(action.reportId)?.assignment?.startSha
              : gitHeadFullSync(w.cwd),
          review: action.review,
          reviewProxy: extra?.reviewProxy,
          reviewRoute: extra?.reviewRoute,
          reviewRound: extra?.reviewRound,
        }
      : undefined;
    if (
      action.evidenceReportId !== undefined &&
      (!action.evidenceReportId || action.evidenceReportId === reportId)
    )
      throw new Error("evidence_report_id must cite another report");
    if (action.inspectReportId !== undefined && !action.inspectReportId)
      throw new Error("inspect_report_id is required");
    if (!assignment && action.evidenceReportId) this.context.resolve(id, action.evidenceReportId);
    const prompt = assignment
      ? this.context.prompt(w, w.resolveAgent()!.info.id, assignment, text!)
      : undefined;
    if (assignment) this.prepareDelivery(w);
    journal.saveAction(action);
    let delay = 0;
    if (assignment) {
      const sent = this.deliverFromLead(id, w, text!, assignment, prompt);
      delay = sent.delay;
      if (sent.outcome === "queued") this.deps.onQueuedMessage(w);
    }
    try {
      const state = applyWorkAction(this.deps.board, journal, id, w, action);
      return {
        delay,
        state,
        warning:
          state === "skipped"
            ? " Board update skipped. Check the worker input and board separately."
            : "",
      };
    } catch (error) {
      return {
        delay,
        state: "pending",
        warning: ` Action recorded, board update pending: ${String(error)}. Do not resend.`,
      };
    }
  }

  dispatchProxyInspect(projectId: string, authorReport: ReportJournalEntry): { inputId: string } {
    const route = authorReport.reviewRoute;
    if (!route || route.role !== "author") throw new Error("Not a routed author report");
    const journal = this.deps.journal(projectId);
    const lead = projectLead(this.deps.host, this.deps.store.require(projectId));
    if (!lead) throw new Error("Project lead unavailable");
    const reviewer = this.managed(projectId, route.binding.sessionId);
    const callId = `review-inspect:${route.commissionId ?? authorReport.reportId}`;
    const existing = journal.workActions().find((a) => a.callId === callId);
    if (existing) {
      if (!this.deps.host.loadWorkspace(reviewer)) throw new Error("Reviewer history unavailable");
      const row = existing.inputId ? reviewer.findMessage(existing.inputId) : undefined;
      if (existing.state !== "skipped" && row && row.status !== "error") {
        return { inputId: existing.inputId! };
      }
      throw new Error("Prior proxy inspect delivery did not persist on reviewer");
    }
    const inputId = randomUUID();
    const action: WorkAction = {
      objectiveId: undefined,
      taskIds: [],
      issueIds: [],
      action: "message",
      inspectReportId: authorReport.reportId,
      workerWsId: reviewer.id,
      leadWsId: lead.id,
      callId,
      inputId,
      by: { reviewWsId: reviewer.id, round: route.round },
      state: "pending",
    };
    const text =
      route.binding.mode === "code_blind"
        ? `Code blind review (round ${route.round}/${route.binding.maxRounds}) of "${authorReport.workerName}".`
        : `Acceptance review (round ${route.round}/${route.binding.maxRounds}) of "${authorReport.workerName}".`;
    this.dispatchWork(projectId, reviewer, action, text, {
      reviewProxy: {
        projectId,
        role: "author",
        workerId: authorReport.workerWsId,
        workerName: authorReport.workerName,
        round: route.round,
        mode: route.binding.mode,
        maxRounds: route.binding.maxRounds,
        ...(route.binding.mode === "code_blind" && route.round === 1
          ? {}
          : { reportId: authorReport.reportId }),
      },
      reviewRoute: {
        candidate: route.candidate,
        priorEvidenceReportId: authorReport.assignment?.evidenceReportId,
        reportId: authorReport.reportId,
        authorWsId: authorReport.workerWsId,
        authorName: authorReport.workerName,
        mode: route.binding.mode,
        round: route.round,
        maxRounds: route.binding.maxRounds,
        ...(route.git && { git: route.git }),
      },
    });
    return { inputId };
  }

  dispatchProxyRework(
    projectId: string,
    authorReport: ReportJournalEntry,
    evidenceReport: ReportJournalEntry,
  ): void {
    const route = authorReport.reviewRoute;
    if (!route || route.role !== "author") throw new Error("Not a routed author report");
    const journal = this.deps.journal(projectId);
    const lead = projectLead(this.deps.host, this.deps.store.require(projectId));
    if (!lead) throw new Error("Project lead unavailable");
    const author = this.managed(projectId, authorReport.workerWsId);
    const callId = `review-rework:${evidenceReport.reportId}`;
    const existing = journal.workActions().find((a) => a.callId === callId);
    if (existing) {
      if (!this.deps.host.loadWorkspace(author)) throw new Error("Author history unavailable");
      const row = existing.inputId ? author.findMessage(existing.inputId) : undefined;
      if (existing.state !== "skipped" && row && row.status !== "error") return;
      throw new Error("Prior proxy rework delivery did not persist on author");
    }
    const reviewable = reviewableReports(
      this.deps.board,
      projectId,
      journal,
      author.id,
      authorReport.reportId,
      true,
    );
    if (!coversSubmission(authorReport, reviewable[0])) throw new Error("Reviewed scope changed");
    const scope = reviewable.length
      ? planVerdict(
          this.deps.board,
          projectId,
          journal,
          lead,
          author.id,
          { action: "rework", reportId: authorReport.reportId },
          true,
        )
      : {
          objectiveId: authorReport.assignment?.objectiveId,
          objectiveInstanceId: authorReport.assignment?.objectiveInstanceId,
          taskIds: [],
          issueIds: [],
          reportId: authorReport.reportId,
        };
    const action: WorkAction = {
      ...scope,
      action: "rework",
      evidenceReportId: evidenceReport.reportId,
      review: route.binding,
      workerWsId: author.id,
      leadWsId: lead.id,
      callId,
      inputId: randomUUID(),
      by: { reviewWsId: evidenceReport.workerWsId, round: route.round },
      state: "pending",
    };
    const text = `Review round ${route.round}/${route.binding.maxRounds} from "${evidenceReport.workerName}" requested rework.`;
    const { state } = this.dispatchWork(projectId, author, action, text, {
      reviewRound: route.round,
      reviewProxy: {
        projectId,
        role: "reviewer",
        workerId: evidenceReport.workerWsId,
        workerName: evidenceReport.workerName,
        reportId: evidenceReport.reportId,
        mode: route.binding.mode,
        round: route.round,
        maxRounds: route.binding.maxRounds,
      },
    });
    if (state === "skipped") throw new Error("Rework delivery or board update skipped");
  }

  applyProxyAccept(
    projectId: string,
    authorReport: ReportJournalEntry,
    evidenceReport: ReportJournalEntry,
  ): "applied" | "pending" | "skipped" {
    const route = authorReport.reviewRoute;
    if (!route || route.role !== "author") throw new Error("Not a routed author report");
    const journal = this.deps.journal(projectId);
    const lead = projectLead(this.deps.host, this.deps.store.require(projectId));
    if (!lead) throw new Error("Project lead unavailable");
    const author = this.managed(projectId, authorReport.workerWsId);
    const callId = `review-accept:${evidenceReport.reportId}`;
    const existing = journal.workActions().find((a) => a.callId === callId);
    if (existing) {
      if (existing.state === "applied" || existing.state === "skipped") return existing.state;
      try {
        const next = applyWorkAction(this.deps.board, journal, projectId, author, existing);
        return next === "applied" ? "applied" : next === "skipped" ? "skipped" : "pending";
      } catch {
        return "pending";
      }
    }
    const reviewable = reviewableReports(
      this.deps.board,
      projectId,
      journal,
      author.id,
      authorReport.reportId,
      true,
    );
    if (!coversSubmission(authorReport, reviewable[0])) return "skipped";
    if (!reviewable.length) {
      journal.saveAction({
        objectiveId: authorReport.assignment?.objectiveId,
        objectiveInstanceId: authorReport.assignment?.objectiveInstanceId,
        taskIds: [],
        issueIds: [],
        action: "accept",
        reportId: authorReport.reportId,
        evidenceReportId: evidenceReport.reportId,
        workerWsId: author.id,
        leadWsId: lead.id,
        callId,
        by: { reviewWsId: evidenceReport.workerWsId, round: route.round },
        state: "applied",
      });
      return "applied";
    }
    const scope = planVerdict(
      this.deps.board,
      projectId,
      journal,
      lead,
      author.id,
      { action: "accept", reportId: authorReport.reportId },
      true,
    );
    const action: WorkAction = {
      ...scope,
      action: "accept",
      evidenceReportId: evidenceReport.reportId,
      workerWsId: author.id,
      leadWsId: lead.id,
      callId,
      by: { reviewWsId: evidenceReport.workerWsId, round: route.round },
      state: "pending",
    };
    this.dispatchWork(projectId, author, action);
    const saved = journal.workActions().find((a) => a.callId === callId);
    if (saved?.state === "applied") return "applied";
    if (saved?.state === "skipped") return "skipped";
    return "pending";
  }

  manageWork(id: string, sid: string, args: ManageWork, callId: string = randomUUID()): string {
    const w = this.managed(id, sid);
    const saved = this.retry(id, callId, args.action, sid);
    if (saved) return saved;
    const lead = projectLead(this.deps.host, this.deps.store.get(id));
    if (!lead) throw new Error("Project lead unavailable");
    if (args.action === "message" && !w.messagesLoaded && !this.deps.host.loadWorkspace(w))
      throw new Error("Worker history unavailable");
    if (
      args.action === "accept" &&
      (args.reviewSessionId !== undefined ||
        args.reviewMode !== undefined ||
        args.maxRounds !== undefined)
    )
      throw new Error("accept does not take review binding parameters");
    const review = args.action === "accept" ? undefined : this.resolveReviewBinding(id, sid, args);
    const scope =
      args.action === "message"
        ? planAssignment(this.deps.board, id, args, w)
        : planVerdict(this.deps.board, id, this.deps.journal(id), lead, sid, args);
    const action: WorkAction = {
      ...scope,
      action: args.action,
      inspectReportId: args.inspectReportId,
      evidenceReportId: args.evidenceReportId,
      review,
      workerWsId: sid,
      leadWsId: lead.id,
      callId,
      inputId: args.action === "accept" ? undefined : randomUUID(),
      state: "pending",
    };
    const journal = this.deps.journal(id);
    if (
      review &&
      action.reportId &&
      isInspection(journal.getByReportId(action.reportId)?.assignment, journal)
    )
      throw new Error("Cannot bind a reviewer to an inspection");
    const { warning } = this.dispatchWork(id, w, action, args.message);
    return `Recorded ${action.action} for ${sid} ${action.reportId ?? ""} (${describeWork(action)}).${warning}${this.remainingReview(id, action)}${action.inputId ? " " + WORKER_REPORT_NOTICE : ""}`;
  }

  messageSession(projectId: string, sessionId: string, text: string): string {
    this.assertDispatchAllowed();
    const w = this.managed(projectId, sessionId);
    // A real dialog blocks new messages; the inferred “Your turn” badge does not.
    if (w.hasPendingDialogs) throw new Error(`"${w.name}" is waiting for the user in a dialog`);
    this.prepareDelivery(w);
    const { delay, outcome } = this.deliverFromLead(projectId, w, text);
    // A queued follow-up clears “Your turn” before the agent starts its next turn.
    if (outcome === "queued") this.deps.onQueuedMessage(w);
    if (delay > 0) {
      return `Sent to "${w.name}"; it goes out in ${Math.ceil(delay / 1000)} s: starts are spaced out. ${WORKER_REPORT_NOTICE}`;
    }
    const note =
      outcome === "queued"
        ? " (queued: it is busy)"
        : outcome === "steered"
          ? " (it is working: the message goes into its running turn)"
          : "";
    return `Sent to "${w.name}"${note}. ${WORKER_REPORT_NOTICE}`;
  }

  stopSession(projectId: string, sessionId: string): string {
    const w = this.managed(projectId, sessionId);
    this.deps.onStopWorker(w);
    w.abortAll("lead");
    this.deps.host.saveWorkspaceNow(w);
    return `Stopped "${w.name}".`;
  }

  archiveSession(projectId: string, sessionId: string): string {
    const w = this.managed(projectId, sessionId);
    if (w.isArchived) return `"${w.name}" is already archived.`;
    if (
      w.hasPendingDialogs ||
      [...(this.deps.host.asidesOf?.(w.id) ?? [])].some((aside) => aside.hasPendingDialogs)
    )
      throw new Error(`"${w.name}" is waiting for the user in a dialog. Leave it open.`);
    if (!this.deps.host.archiveWorkspace(w, "lead")) {
      throw new Error(`"${w.name}" is still working or has queued messages; stop it first`);
    }
    this.deps.onSessionUnavailable?.(projectId, sessionId);
    return `Archived "${w.name}".`;
  }

  messageProject(caller: PanelCaller, targetId: string, text: string): string {
    this.assertDispatchAllowed();
    const { host, store } = this.deps;
    if (targetId === caller)
      throw new Error("That is this project; use manage_session with action message");

    const self = typeof caller === "string" ? this.deps.requireActive(caller) : undefined;
    const sender =
      typeof caller === "string" ? projectLead(host, self) : host.workspace(caller.workspaceId);
    if (!sender || (!self && (sender.projectLink || sender.aside || sender.isArchived)))
      throw new Error("Peer sender is unavailable");

    const other = store.get(targetId) && this.deps.requireActive(targetId);
    const target = other ? projectLead(host, other) : host.workspace(targetId);
    if (other) {
      if (!target) throw new Error(`Project "${other.name}" has no lead`);
      if (!self && (other.archivedAt || target.isArchived))
        throw new Error(`Project "${other.name}" is archived`);
    } else {
      if (!target || target.projectLink || target.aside)
        throw new Error(`Project or Chat "${targetId}" not found`);
      if (target.isArchived) throw new Error(`Chat "${target.name}" is archived`);
      // The lead's own transcript is the reply grant, including queued inputs
      // and messages reloaded after restart. Do not infer it from prompt text.
      if (
        !self ||
        !host.loadWorkspace(sender) ||
        !sender
          .getMessages()
          .some(({ from }) => from?.role === "peer" && from.chat && from.workspaceId === targetId)
      )
        throw new Error(
          "Only a project lead replying to a Chat that contacted it can message that Chat",
        );
    }
    const pair = [sender.id, target.id].sort().join(" ");
    const now = Date.now();
    const recent = (this.peerLog.get(pair) ?? []).filter((t) => now - t < PEER_WINDOW_MS);
    if (recent.length >= PEER_LIMIT) {
      throw new Error(
        `${recent.length} messages with "${other?.name ?? target.name}" in the last ${PEER_WINDOW_MS / 60_000} minutes; stop here and tell the user`,
      );
    }
    const header = self
      ? `From the lead of project "${self.name}" (${self.id}). If they ask for something, answer with message_project; otherwise no reply is needed.`
      : `From Chat agent "${sender.name}" (${sender.id}), relaying on behalf of the user. Investigate read-only requests and bug lookups directly. Reply with message_project(project_id="${sender.id}", message=...). For code changes or design handoffs, first verify against this project's actual code and constraints. This relay does not authorize risky changes. Surface findings and trade-offs in a reply or confirm with the user before writing code or dispatching workers for unverified changes.`;
    this.deliver(
      target,
      text,
      {
        workspaceId: sender.id,
        name: self?.name ?? sender.name,
        role: "peer",
        ...(self ? { projectId: self.id } : { chat: true }),
      },
      `[${header}]\n\n${text}`,
    );
    this.peerLog.set(pair, [...recent, now]);
    return other
      ? `Sent to the lead of "${other.name}". An answer, if any, arrives later as a message from that project.`
      : `Sent reply to Chat "${target.name}".`;
  }
}

function unreportedError(w: Workspace): string {
  return `"${w.name}" does not report to the lead: it is the user's own session, not yours to message, stop or archive`;
}

// Automatic verdicts cover the whole submission. An empty remaining scope
// can mean a stale task, as well as a genuine free-form delivery.
function coversSubmission(
  report: ReportJournalEntry,
  remaining: ReturnType<typeof reviewableReports>[number] | undefined,
) {
  return (
    (report.assignment?.taskIds.length ?? 0) === (remaining?.taskIds.length ?? 0) &&
    (report.assignment?.issueIds.length ?? 0) === (remaining?.issueIds.length ?? 0)
  );
}
