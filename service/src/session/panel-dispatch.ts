import type { QuestionDialogs } from "./questions";
import { z } from "zod";
import { row, string, type Row } from "./lf-json";
import type { PanelTool, PanelToolset, MemoryRequest } from "./panel-tools";
import type { QuotaSnapshot } from "../quota/schema";
import { normalizePanelToolArgs, panelToolJsonSchema } from "./panel-schema";

export const childKey = ({ childId, workflowKey, runId }: Row, index: number) =>
  string(childId) || string(workflowKey) || string(runId) || `step:${index}`;

const names = z.array(z.string().min(1).max(256)).max(2048);
export const readySchema = z.object({
  instanceId: z.uuid().optional(),
  ownerToolNames: names,
  requiredExtensionsRegistered: z.boolean(),
  subagentsSessionId: z.string().nullable(),
});
export type PanelReadyReport = z.infer<typeof readySchema>;
// Bound the serialized notification, not just string length: JSON escaping may expand each byte.
export function childCompletion(value: unknown) {
  const data = row(value);
  if (data.awaitedByWorkflow === true) return;
  const { runId, results } = data;
  if (typeof runId !== "string" || !runId || !Array.isArray(results)) return;
  let remaining = 120 * 1024;
  const children = results.slice(0, 128).map((item: unknown, i: number) => {
    const child = row(item);
    const index = Number.isSafeInteger(child.index) ? Number(child.index) : i;
    const raw = child.output ?? child.finalOutput;
    let output: string | undefined;
    if (typeof raw === "string" && remaining > 0) {
      const bytes = Buffer.from(raw.slice(0, remaining + 1));
      const kept = bytes.subarray(0, remaining);
      output = kept.toString() + (kept.length < bytes.length ? "\n[output truncated]" : "");
      remaining -= kept.length;
    }
    const status =
      child.detached === true
        ? "detached"
        : (string(child.status)?.slice(0, 32) ?? string(child.state)?.slice(0, 32));
    return {
      index,
      workflowKey: childKey(child, index).slice(0, 256),
      agent: string(child.agent)?.slice(0, 128),
      status,
      finalOutput: output,
    };
  });
  return { runId: runId.slice(0, 256), results: children };
}

export function childStarted(value: unknown) {
  const data = row(value);
  if (data.parentWorkflowRunId != null) return;
  const runId = string(data.id)?.slice(0, 256);
  const asyncDir = string(data.asyncDir)?.slice(0, 4096);
  if (!runId || !asyncDir) return;
  const toolCallId = string(data.toolCallId)?.slice(0, 256);
  return {
    runId,
    asyncDir,
    ...(toolCallId ? { toolCallId } : {}),
  };
}

export function foregroundCompletion(value: unknown) {
  const { runId, state, summary, sessionFile, taskIndex } = row(value);
  if (typeof runId !== "string" || !runId || typeof state !== "string") return;
  const output = string(summary);
  const limit = 120 * 1024;
  return {
    runId,
    state,
    taskIndex: typeof taskIndex === "number" ? taskIndex : undefined,
    sessionFile: string(sessionFile),
    summary:
      output && output.length > limit ? output.slice(0, limit) + "\n[output truncated]" : output,
  };
}

export type PanelEvent =
  | { kind: "quota"; snapshot: QuotaSnapshot }
  | {
      kind: "jobs_changed";
      id?: string;
      foreground?: ReturnType<typeof foregroundCompletion>;
      completion?: ReturnType<typeof childCompletion>;
      started?: ReturnType<typeof childStarted>;
    };
type Call = { kind: "call"; name: string; params: unknown; callId: string };
export type PanelOp =
  | PanelEvent
  | { kind: "memory"; id: string; request: MemoryRequest }
  | { kind: "continuity"; id: string; keys: string[]; task: boolean }
  | (Call & { id: string })
  | { kind: "ready"; report: PanelReadyReport }
  | { kind: "reply"; id: string; result: unknown; error?: string }
  | { kind: "steer"; id: string; until: number };
export type PanelRequest =
  | { kind: "subagents"; method: string; params?: unknown }
  | { kind: "replay_check"; target: string; pending?: string[]; timeoutMs?: number };

export function panelToolset(version: number, tools: PanelToolset | null) {
  return {
    kind: "toolset" as const,
    version,
    ...(tools?.memory && { memory: true }),
    instructions: tools?.instructions ?? "",
    tools: (tools?.tools ?? []).map((tool) => ({
      tier: tool.tier,
      access: tool.access,
      name: tool.name,
      description: tool.description,
      schema: panelToolJsonSchema(tool, { omitEmptyStringEnums: true }),
    })),
  };
}
export type PanelToolsetFrame = ReturnType<typeof panelToolset>;

export function parsePanelToolArgs(tool: PanelTool, args: unknown) {
  const schema = z.object(tool.shape);
  const normalized = z.util.isObject(args)
    ? normalizePanelToolArgs(tool.shape, args)
    : (args ?? {});
  return (tool.strictArgs ? schema.strict() : schema).safeParse(normalized);
}

export async function dispatchPanelTool(
  tools: PanelToolset | null,
  input: Call,
  signal: AbortSignal,
  dialogs?: QuestionDialogs,
) {
  const tool = tools?.tools.find(({ name }) => name === input.name);
  if (!tool || typeof input.callId !== "string" || !input.callId) return;
  const parsed = parsePanelToolArgs(tool, input.params);
  if (!parsed.success) return { text: z.prettifyError(parsed.error), isError: true };
  try {
    const text = await tool.handler(parsed.data, signal, input.callId, dialogs);
    return { text, isError: false };
  } catch (error) {
    return { text: error instanceof Error ? error.message : String(error), isError: true };
  }
}
