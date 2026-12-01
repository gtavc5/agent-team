import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import * as states from "../../../shared/subagent-status";
const isLive = states.isOutstandingSubagentStatus;
type Status = states.SubagentStatus;
import type { SessionState, StreamEvent, SubAgentInfo } from "./types";
import { readBounded } from "../storage/regular";
import { childContext, PiChildTrace } from "./pi-subagent-trace";

type Target = NonNullable<SessionState["asyncTasks"]>[number];
type Request = (method: string, params?: object) => Promise<unknown>;
import { childKey, childTokens, count, optional, row, rows, string, type Row } from "./pi-values";
const text = (v: unknown) => string(v) || undefined;

const human = (v: unknown) => {
  const value = text(v)?.trim();
  return value && value !== "[prompt redacted]" ? value : undefined;
};

type Seed = {
  label?: string;
  agent?: string;
  task?: string;
  context?: ReturnType<typeof childContext>;
};

function launchSeeds(args: Row): Map<string, Seed> {
  const seeds = new Map<string, Seed>();
  const context = childContext(args.context);
  if (context) seeds.set("", { context }); // Custom workflow keys are unknown at launch.
  const set = (id: string, data: Row) =>
    seeds.set(id, {
      label: human(data.label),
      agent: human(data.agent),
      task: human(data.task),
      context: childContext(context, data.context),
    });
  const tasks = rows(args.workflow === "parallel" ? row(args.args).tasks : args.tasks);
  const chain = rows(args.chain);
  let index = 0;
  const child = (key: string, data: Row) => {
    set(key, data);
    set(`step:${index++}`, data);
  };
  if (tasks.length) tasks.forEach((task, i) => child(`task-${i + 1}`, task));
  else if (chain.length)
    chain.forEach((step, i) => {
      const parallel = rows(step.parallel);
      if (parallel.length) parallel.forEach((task, j) => child(`step-${i + 1}-${j + 1}`, task));
      else child(`step-${i + 1}`, step);
    });
  else if (!args.workflow && human(args.agent)) set("step:0", args);
  return seeds;
}

const key = (run: string, child: string) =>
  `pi:${encodeURIComponent(run)}/${encodeURIComponent(child)}`;

function statusOf(value: unknown) {
  if (value === "pending") return "queued";
  if (value === "complete") return "completed";
  return states.isSubagentStatus(value) ? value : undefined;
}

type Card = {
  info: SubAgentInfo;
  since: number;
  trace?: PiChildTrace;
  label?: string;
  sessionName?: string;
  // True until an authoritative final output arrives (tail snapshots can still be replaced).
  provisional?: boolean;
};

type Run = { asyncDir: string; callId?: string; seeds?: Map<string, Seed> };

export class PiSubagents {
  private cards = new Map<string, Card>();
  private runs = new Map<string, Run>();
  private seeds = new Map<string, Map<string, Seed>>();
  private active: Map<string, Target>;
  private dirty = false;
  private refreshing?: Promise<void>;
  closed = false;

  constructor(
    private emit: (event: StreamEvent) => void,
    private request: Request,
    targets: Target[] = [],
    private owner: () => string | null = () => null,
  ) {
    this.active = new Map(targets.map((t) => [t.taskId, t]));
    for (const { runId, asyncDir } of targets) this.runs.set(runId, { asyncDir });
  }

  start(callId: string, args: Row) {
    if (args.action != null) return;
    const seeds = launchSeeds(args);
    if (seeds.size) this.seeds.set(callId, seeds);
  }

  // Non-cancellable cards belong to synchronous foreground tool calls and die with the parent process.
  endForeground() {
    this.seeds.clear();
    for (const card of this.cards.values()) {
      const { info } = card;
      if (isLive(info.status) && !info.cancellable) {
        card.info = { ...info, status: "stopped" };
        card.trace = undefined;
        this.show("subagent_done", card.info);
      }
    }
  }

  get targets(): Target[] {
    return [...this.active.values()];
  }

  get tasks() {
    return [...this.cards.values()]
      .filter((c) => isLive(c.info.status))
      .map(({ info, since }) => {
        const { taskId: id, description, status, cancellable } = info;
        return { id, description, status, cancellable, since, type: "local_agent" };
      });
  }

  private show(kind: StreamEvent["kind"], subagent: SubAgentInfo, toolUseId?: string) {
    this.emit({ kind, subagent, toolUseId, content: subagent.summary ?? subagent.description });
  }

  private project(
    run: string,
    child: string,
    data: Row,
    status: Status,
    output?: string,
    callId?: string,
    seed?: Seed,
  ) {
    if (this.closed) return;
    const taskId = key(run, child);
    const card = this.cards.get(taskId);
    const previous = card?.info;
    if (previous && !isLive(previous.status) && !(output && card?.provisional)) return;

    const background = this.runs.get(run);
    seed ??= background?.seeds?.get(child) ?? background?.seeds?.get("");
    const label = (data.label !== child ? human(data.label) : undefined) ?? card?.label;
    const sessionName = human(data.sessionName) ?? card?.sessionName;
    const agentType = human(data.agent) ?? previous?.agentType ?? seed?.agent;
    const live = isLive(status);
    const trace =
      card?.trace ?? (!previous || isLive(previous.status) ? new PiChildTrace() : undefined);
    const updatedTrace = trace?.update(
      this.owner(),
      data,
      !live,
      childContext(seed?.context, data.context, data.resolvedContext),
    );

    const activity = row(data.activity),
      usage = row(data.usage);
    // Status and JSONL can be published in either order. Both counters are cumulative.
    const complete = (progress: Row) =>
      count(progress.inputTokens) != null && count(progress.outputTokens) != null;
    // Foreground progress starts at zero and can stay there without provider usage.
    // Unlike the disk step counter, that zero needs a measured input/output pair.
    const observed = (value: unknown, allowZero: boolean) =>
      value === 0 && !allowZero ? undefined : count(value);
    const counts = [
      observed(childTokens(usage), usage.turns == null || complete(data) || complete(activity)),
      observed(data.tokens, !!background || complete(data)),
      count(row(data.tokens).total),
      observed(activity.tokens, complete(activity)),
      trace?.tokens,
    ].filter((n): n is number => n != null);
    const reported = counts.length
      ? Math.max(...counts)
      : count(usage.totalTokens ?? data.totalTokens);
    const prior = previous?.usage?.totalTokens;
    const tokens = reported == null ? prior : Math.max(prior ?? 0, reported);
    const toolUses = count(usage.toolUses ?? data.toolUses ?? data.toolCount ?? activity.toolCount);
    const duration = count(data.durationMs ?? activity.durationMs);
    const since = card?.since ?? (count(data.startedAt) || Date.now());
    const elapsed = duration ?? previous?.usage?.durationMs;
    const provisional = !output || output.startsWith("Transcript tail:\n");

    const info: SubAgentInfo = {
      ...previous,
      taskId,
      agentType,
      description:
        label ?? sessionName ?? seed?.label ?? agentType ?? previous?.description ?? "Subagent",
      prompt: seed?.task ?? human(data.task) ?? previous?.prompt,
      model: text(data.model) ?? previous?.model,
      effort: text(data.thinking) ?? previous?.effort,
      lastTool:
        trace?.lastTool ?? text(activity.currentTool ?? data.currentTool) ?? previous?.lastTool,
      summary: live
        ? (text(data.progressText) ?? text(data.summary) ?? previous?.summary)
        : ((provisional ? trace?.finalText : output) ??
          output ??
          text(data.summary) ??
          previous?.summary),
      usage:
        tokens == null && toolUses == null && !previous?.usage
          ? undefined
          : {
              totalTokens: tokens,
              toolUses: toolUses ?? previous?.usage?.toolUses ?? 0,
              durationMs: elapsed ?? previous?.usage?.durationMs ?? 0,
            },
      durationMs: live ? undefined : (duration ?? previous?.durationMs),
      status,
      cancellable: !!background && live,
    };

    const events = live ? updatedTrace : trace?.withoutFinalAnswer(info.summary, updatedTrace);
    const restored = this.active.has(taskId);
    if (background && live)
      this.active.set(taskId, { taskId, asyncDir: background.asyncDir, runId: run });
    else this.active.delete(taskId);

    this.cards.set(taskId, {
      info,
      since,
      label,
      sessionName,
      provisional,
      trace: live || provisional ? trace : undefined,
    });

    if (!previous && !restored)
      this.show("subagent_start", { ...info, status: "running" }, background?.callId ?? callId);
    const changed = JSON.stringify(previous) !== JSON.stringify(info);
    if (events || ((previous || restored) && changed))
      this.show("subagent_enrichment", {
        ...info,
        description: agentType || label || sessionName || seed?.label ? info.description : "",
        events,
      });
    if (changed) this.show(live ? "subagent_progress" : "subagent_done", info);
  }

  tool(callId: string, value: unknown, done: boolean) {
    const details = row(value);
    const run = text(details.runId) ?? callId;
    const seeds = this.seeds.get(callId);
    if (done) this.seeds.delete(callId);
    if (details.mode === "management") return;

    const asyncDir = text(details.asyncDir);
    if (asyncDir) {
      this.runs.set(run, { asyncDir, callId, seeds });
      return void this.refresh();
    }

    const progress = rows(details.progress);
    const workflow = rows(row(details.workflowChildren).children);
    const results = rows(details.results);
    const disk = results.length && this.runs.has(run) ? this.diskSteps(run) : undefined;
    const children = new Map<string, Row>();
    const merge = (item: Row, i: number) => {
      const index = count(item.index) ?? i;
      const id = childKey(item, index);
      const earlier = children.get(id);
      const stored = disk?.get(id);
      children.set(id, {
        ...earlier,
        ...stored,
        ...row(item.progressSummary),
        ...row(item.progress),
        ...item,
        context: childContext(
          earlier?.context,
          stored?.context,
          row(item.progress).context,
          item.context,
          item.resolvedContext,
          details.context,
        ),
      });
    };

    if (workflow.length) workflow.forEach(merge);
    else progress.forEach(merge);
    results.forEach(merge);

    for (const [child, data] of children) {
      const exit = data.stopped ? "stopped" : data.exitCode === 0 ? "completed" : "failed";
      const state = statusOf(data.state ?? data.status);
      const terminal = [statusOf(data.status), state].find((s) => s && !isLive(s));
      const status = done ? (terminal ?? exit) : state === "queued" ? "queued" : "running";
      const output = done ? text(data.finalOutput ?? data.error) : undefined;
      this.project(run, child, data, status, output, callId, seeds?.get(child) ?? seeds?.get(""));
    }
  }

  refresh(): Promise<void> {
    this.dirty = true;
    return (this.refreshing ??= this.refreshLoop().finally(() => {
      this.refreshing = undefined;
    }));
  }

  private async refreshLoop() {
    while (!this.closed && this.dirty) {
      this.dirty = false;
      const reply = await this.request("status").catch(() => null);
      for (const root of rows(row(row(reply).asyncSnapshot).runs)) {
        const run = text(root.id);
        if (!run || !this.runs.has(run)) continue;
        const disk = this.diskSteps(run);
        for (const [index, node] of rows(root.children).entries()) {
          const id = text(node.id),
            status = statusOf(node.state);
          if (node.kind !== "step" || !id || !status) continue;
          if (!isLive(status) && this.cards.get(key(run, id))?.info.status === status) continue;
          const step = disk?.get(id);
          const output =
            isLive(status) || status === "stopped"
              ? undefined
              : (text(step?.error) ?? (await this.tail(run, index)));
          // Bridge disconnected mid-tail: skip rather than sealing terminal state with missing output.
          if (output === null) continue;
          this.project(
            run,
            id,
            {
              ...node,
              ...step,
              label: step?.label ?? node.label,
              context: childContext(node.context, step?.context),
            },
            status,
            output,
          );
        }
      }
    }
  }

  private diskSteps(run: string) {
    const dir = this.runs.get(run)?.asyncDir;
    const owner = this.owner();
    if (!dir || !owner || !path.isAbsolute(dir) || path.basename(dir) !== run) return;
    return optional(() => {
      if (!fs.lstatSync(dir).isDirectory()) return;
      const disk = ownedStatus(dir, run, owner);
      const summary = new Map(
        rows(row(disk.workflowChildren).children).map((child, i) => [childKey(child, i), child]),
      );
      return new Map(
        rows(disk.steps).map((step, i) => {
          const id = childKey(step, i);
          const meta = summary.get(id);
          return [
            id,
            liveStep(
              dir,
              disk,
              { ...meta, ...step, context: childContext(meta?.context, step.context) },
              owner,
            ),
          ];
        }),
      );
    });
  }

  private async tail(id: string, index: number): Promise<string | null | undefined> {
    const params = { id, index, view: "transcript", lines: 500 };
    try {
      const reply = row(await this.request("status", params));
      return typeof reply.text === "string" ? `Transcript tail:\n${reply.text}` : undefined;
    } catch (error) {
      return isDisconnectError(error) ? null : undefined;
    }
  }

  async stop(taskId: string, owner: string | null, root?: string, live = true) {
    const target = this.active.get(taskId);
    if (!target) throw new Error("Subagent is not cancellable");
    if (live) return this.request("stop", { id: target.runId, childId: childOf(target) });
    if (!root) throw new Error("Child stop unavailable");
    const { index, step, child, disk } = ownedStep(target, owner);
    if (![disk.state, step?.status].every((v) => isLive(statusOf(v))))
      throw Error("Child is not running");
    let dir = target.asyncDir,
      scope: { targetIndex?: number; childId?: string } = {};
    if (disk.mode === "workflow") {
      const child = ownedWorkflowChild(dir, target.runId, step.runId, owner);
      if (!isLive(statusOf(child.disk.state))) throw Error("Invalid workflow child");
      dir = child.dir;
    } else scope = { targetIndex: index, childId: child };
    const channel = pathToFileURL(path.join(root, "bundle/control-channel.js"));
    const payload = { ...scope, source: "panel-host-fallback" };
    type Stop = (dir: string, request: typeof payload) => string;
    const { requestAsyncStop } = (await import(channel.href)) as { requestAsyncStop: Stop };
    requestAsyncStop(dir, payload);
  }

  async recover(owner: string | null, connected = false) {
    for (const target of this.targets) {
      try {
        const { disk, child, index, step } = ownedStep(target, owner);
        let status = statusOf(step.status) ?? statusOf(disk.state);
        if (!status) continue;
        let output = text(step.error);
        if (isLive(status) && runnerExited(disk.pid ?? disk.runnerPid)) {
          status = "failed";
          output ??= "Subagent runner exited";
        }
        if (!isLive(status) && !output) {
          const file = step.savedOutputPath ?? row(step.artifactPaths).outputPath;
          output = artifact(target.asyncDir, file);
          if (!output && connected) output = (await this.tail(target.runId, index)) ?? undefined;
          if (!output) continue;
        }
        this.project(
          target.runId,
          child,
          liveStep(target.asyncDir, disk, step, owner),
          status,
          output,
        );
      } catch {
        /* Unreadable or foreign status does not prove termination. */
      }
    }
  }
}

const childOf = (t: Target) => decodeURIComponent(t.taskId.slice(key(t.runId, "").length));

function isDisconnectError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (/^Panel connection (closed|unavailable)$/.test(error.message)) return true;
  return error.name === "AbortError" && isDisconnectError(error.cause);
}

function ownedStatus(dir: string, id: string, owner: string | null) {
  const file = path.join(dir, "status.json");
  const { bytes } = readBounded(file, 1024 * 1024, "Oversized async status");
  const status = row(JSON.parse(bytes.toString()));
  if (!owner || status.sessionId !== owner || status.runId !== id)
    throw new Error("Async run owner mismatch");
  return status;
}

function ownedWorkflowChild(
  workflowDir: string,
  run: string,
  childId: unknown,
  owner: string | null,
) {
  const id = text(childId);
  if (!id || !/^[\w-]+$/.test(id)) throw Error("Invalid workflow child");
  const dir = path.join(path.dirname(workflowDir), id);
  if (!fs.lstatSync(dir).isDirectory()) throw Error("Invalid workflow child directory");
  const disk = ownedStatus(dir, id, owner);
  if (disk.mode !== "single" || disk.parentWorkflowRunId !== run)
    throw Error("Invalid workflow child");
  return { dir, disk };
}

function liveStep(dir: string, disk: Row, step: Row, owner: string | null): Row {
  if (disk.mode !== "workflow" || !step.runId) return step;
  const child = optional(() =>
    ownedWorkflowChild(dir, String(disk.runId), step.runId, owner),
  )?.disk;
  if (!child) return step;
  const steps = rows(child.steps);
  if (steps.length !== 1) return step;
  const live = steps[0];
  // Keep identity, lifecycle and artifact paths on the workflow step.
  const merged = { ...step };
  for (const field of [
    "tokens",
    "recentTools",
    "toolCount",
    "currentTool",
    "currentToolArgs",
    "currentToolStartedAt",
    "progressText",
    "model",
    "thinking",
    "durationMs",
  ]) {
    if (live[field] != null) merged[field] = live[field];
  }
  merged.context = childContext(step.context, child.context, live.context);
  merged.sessionFile ??= live.sessionFile;
  return merged;
}

function ownedStep(target: Target, owner: string | null) {
  const disk = ownedStatus(target.asyncDir, target.runId, owner);
  const steps = rows(disk.steps),
    ids = steps.map(childKey);
  const child = childOf(target),
    index = ids.indexOf(child);
  if (index < 0 || ids.lastIndexOf(child) !== index) throw Error("Missing or ambiguous child");
  return { disk, child, index, step: steps[index] };
}

// `kill(pid, 0)` returning EPERM means a live process exists; only ESRCH proves absence.
function runnerExited(pid: unknown) {
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid < 2) return false;
  return (
    optional(
      () => process.kill(pid, 0),
      (e) => e.code,
    ) === "ESRCH"
  );
}

function artifact(dir: string, name: unknown): string | undefined {
  if (typeof name !== "string") return;
  return optional(() => {
    const root = fs.realpathSync(dir);
    const file = fs.realpathSync(path.resolve(root, name));
    if (!file.startsWith(root + path.sep)) return;
    const { bytes, truncated } = readBounded(file, 120 * 1024);
    return bytes.toString() + (truncated ? "\n[output truncated]" : "");
  });
}
