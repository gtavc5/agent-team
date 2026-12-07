import type { QuestionDialogs } from "./questions";
import { z } from "zod";
import { row, string, childKey } from "./pi-values";
import type { PanelTool, PanelToolset } from "./panel-tools";
import type { QuotaSnapshot } from "../quota/schema";
// Gemini rejects empty-string enum values. Preserve the guidance on the wire;
// execution below still validates against the original Zod enum.
function parameters(shape: z.ZodRawShape) {
  return z.toJSONSchema(z.object(shape).strict(), {
    io: "input",
    override: ({ jsonSchema: s }) => {
      if (!Array.isArray(s.enum) || !s.enum.includes("")) return;
      s.description = [s.description, `One of ${s.enum.map((v) => JSON.stringify(v)).join(", ")}`]
        .filter(Boolean)
        .join(". ");
      delete s.enum;
    },
  });
}

const names = z.array(z.string().min(1).max(256)).max(2048);
export const readySchema = z.object({
  ownerToolNames: names,
  quotaProviders: names,
  requiredExtensionsRegistered: z.boolean(),
  subagentsSessionId: z.string().nullable(),
});
export type PanelReadyReport = z.infer<typeof readySchema>;
// Bound the serialized notification, not just string length: JSON escaping may expand each byte.
export function childCompletion(value: unknown) {
  const { runId, results } = row(value);
  if (typeof runId !== "string" || !Array.isArray(results)) return;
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
    return {
      index,
      workflowKey: childKey(child, index).slice(0, 256),
      agent: string(child.agent)?.slice(0, 128),
      status:
        string(child.status)?.slice(0, 32) ?? (child.success === false ? "failed" : "completed"),
      finalOutput: output,
    };
  });
  return { runId: runId.slice(0, 256), results: children };
}

export type PanelEvent =
  | { kind: "quota"; snapshot: QuotaSnapshot }
  | { kind: "jobs_changed"; completion?: ReturnType<typeof childCompletion> };
type Call = { kind: "call"; name: string; params: unknown; callId: string };
export type PanelOp =
  | PanelEvent
  | (Call & { id: string })
  | { kind: "ready"; report: PanelReadyReport }
  | { kind: "reply"; id: string; result: unknown; error?: string }
  | { kind: "steer"; id: string; until: number };
export type PanelRequest =
  | { kind: "quota"; provider: string; force: boolean }
  | { kind: "subagents"; method: string; params?: unknown };

export function panelToolset(version: number, tools: PanelToolset | null) {
  return {
    kind: "toolset" as const,
    version,
    instructions: tools?.instructions ?? "",
    tools: (tools?.tools ?? []).map(({ name, description, shape, tier, access }) => ({
      tier,
      access,
      name,
      description,
      schema: parameters(shape),
    })),
  };
}
export type PanelToolsetFrame = ReturnType<typeof panelToolset>;

export function parsePanelToolArgs(tool: PanelTool, args: unknown) {
  const schema = z.object(tool.shape);
  return (tool.strictArgs ? schema.strict() : schema).safeParse(args ?? {});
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
