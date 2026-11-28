import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import * as states from "../../../shared/subagent-status";
const isLive = states.isOutstandingSubagentStatus;
type Status = states.SubagentStatus;
import type { SessionState, StreamEvent, SubAgentInfo } from "./types";
import { readBounded } from "../storage/regular";

type Target = NonNullable<SessionState["asyncTasks"]>[number];
type Request = (method: string, params?: object) => Promise<unknown>;
import { childKey, optional, row, rows, string, type Row } from "./pi-values";
const text = (v: unknown) => string(v) || undefined;
const key = (run: string, child: string) =>
  `pi:${encodeURIComponent(run)}/${encodeURIComponent(child)}`;
function statusOf(value: unknown) {
  if (value === "pending") return "queued";
  if (value === "complete") return "completed";
  return states.isSubagentStatus(value) ? value : undefined;
}
type Card = { info: SubAgentInfo; since: number; line?: string; provisional?: boolean };

export class PiSubagents {
  private cards = new Map<string, Card>();
  private runs = new Map<string, { asyncDir: string; callId?: string }>();
  private active: Map<string, Target>;
  private dirty = false;
  private refreshing?: Promise<void>;
  closed = false;
  constructor(
    private emit: (event: StreamEvent) => void,
    private request: Request,
    targets: Target[] = [],
  ) {
    this.active = new Map(targets.map((t) => [t.taskId, t]));
    for (const { runId, asyncDir } of targets) this.runs.set(runId, { asyncDir });
  }
  endForeground() {
    for (const { info } of this.cards.values())
      if (isLive(info.status) && !info.cancellable) {
        info.status = "stopped";
        this.show("subagent_done", info);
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
  private project(run: string, child: string, data: Row, status: Status, output?: string) {
    if (this.closed) return;
    const taskId = key(run, child);
    let card = this.cards.get(taskId);
    const previous = card?.info;
    if (previous && !isLive(previous.status) && !(output && card?.provisional)) return;
    const background = this.runs.get(run);
    const progress = text(data.progressText);
    const currentTool = text(row(data.activity).currentTool ?? data.currentTool);
    const info: SubAgentInfo = {
      ...previous,
      taskId,
      description:
        text(data.label ?? data.task ?? data.agent) ?? previous?.description ?? "Subagent",
      agentType: text(data.agent) ?? previous?.agentType,
      prompt: text(data.task) ?? previous?.prompt,
      model: text(data.model) ?? previous?.model,
      effort: text(data.thinking) ?? previous?.effort,
      lastTool: currentTool ?? previous?.lastTool,
      summary: output ?? progress ?? text(data.summary) ?? previous?.summary,
      status,
      cancellable: !!background && isLive(status),
    };
    if (!card) {
      card = { info, since: Number(data.startedAt) || Date.now() };
      this.cards.set(taskId, card);
      if (!this.active.has(taskId))
        this.show("subagent_start", { ...info, status: "running" }, background?.callId);
    }
    if (background && isLive(status))
      this.active.set(taskId, { taskId, asyncDir: background.asyncDir, runId: run });
    else this.active.delete(taskId);
    card.info = info;
    card.provisional = !output || output.startsWith("Transcript tail:\n");
    const line = [currentTool, progress].filter(Boolean).join(" — ");
    const inner = (value: string) =>
      this.show("subagent_progress", { ...info, _innerEvent: { kind: "text", content: value } });
    if (line && line !== card.line) {
      inner(line);
      this.show("subagent_enrichment", info);
    }
    card.line = line;
    if (output && output !== line) inner(output);
    if (JSON.stringify(previous) !== JSON.stringify(info))
      this.show(isLive(status) ? "subagent_progress" : "subagent_done", info);
  }
  tool(callId: string, value: unknown, done: boolean) {
    const details = row(value);
    const run = text(details.runId) ?? callId;
    const asyncDir = text(details.asyncDir);
    if (asyncDir) {
      this.runs.set(run, { asyncDir, callId });
      return void this.refresh();
    }
    const progress = rows(row(details.workflowChildren).children ?? details.progress);
    const results = rows(details.results);
    for (const [i, item] of (results.length ? results : progress).entries()) {
      const index = typeof item.index === "number" ? item.index : i;
      const child = childKey(item, index);
      const data = { ...progress.find((p, i) => childKey(p, i) === child), ...item };
      const exit = item.stopped ? "stopped" : item.exitCode === 0 ? "completed" : "failed";
      const status = done ? (statusOf(item.status) ?? exit) : "running";
      const output = done ? text(item.finalOutput ?? item.error) : undefined;
      this.project(run, child, data, status, output);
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
        for (const [index, node] of rows(root.children).entries()) {
          const id = text(node.id),
            status = statusOf(node.state);
          if (node.kind !== "step" || !id || !status) continue;
          if (!isLive(status) && this.cards.get(key(run, id))?.info.status === status) continue;
          const output =
            isLive(status) || status === "stopped" ? undefined : await this.tail(run, index);
          this.project(run, id, node, status, output);
        }
      }
    }
  }
  private async tail(id: string, index: number) {
    const params = { id, index, view: "transcript", lines: 500 };
    const reply = row(await this.request("status", params).catch(() => null));
    return typeof reply.text === "string" ? `Transcript tail:\n${reply.text}` : undefined;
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
      const id = text(step.runId);
      if (!id || !/^[\w-]+$/.test(id)) throw Error("Invalid workflow child");
      dir = path.join(path.dirname(dir), id);
      const own = ownedStatus(dir, id, owner);
      const single = own.mode === "single" && isLive(statusOf(own.state));
      if (!single || own.parentWorkflowRunId !== target.runId)
        throw Error("Invalid workflow child");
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
          if (!output && connected) output = await this.tail(target.runId, index);
          if (!output) continue;
        }
        this.project(target.runId, child, step, status, output);
      } catch {
        /* Unreadable or foreign status does not prove termination. */
      }
    }
  }
}
const childOf = (t: Target) => decodeURIComponent(t.taskId.slice(key(t.runId, "").length));
function ownedStatus(dir: string, id: string, owner: string | null) {
  const file = path.join(dir, "status.json");
  const { bytes } = readBounded(file, 1024 * 1024, "Oversized async status");
  const status = row(JSON.parse(bytes.toString()));
  if (!owner || status.sessionId !== owner || status.runId !== id)
    throw new Error("Async run owner mismatch");
  return status;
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
