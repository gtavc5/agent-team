// The capture scripts load this tape schema under plain Node.
import type { QuestionAnswer } from "../../../shared/questions";
import type { Message } from "../../src/workspace/types";
import type { CcpaObservation } from "../../src/acp-proxy/limit-evidence";
import type { PromptEnvelope, StreamEvent, UsageStats } from "../../src/session/types";
import type { RpcMessage } from "../../src/session/codex-rpc";
import type { PanelToolset } from "../../src/session/panel-tools";
import { z } from "zod";

export type Backend = "codex" | "pi";

export type Step =
  | { op: "send"; text: string; requeued?: true }
  | { op: "wait"; for: "result" | "idle" | number | { frame: string } }
  | { op: "end" | "abort" | "interrupt" | "compact" }
  | { op: "model"; model: string; effort?: string }
  | { op: "effort"; level: string }
  | { op: "image"; text: string; seed: number }
  | { op: "uiDialogResponse"; requestId: string; confirmed: boolean }
  | { op: "answerQuestions"; answers: QuestionAnswer[] }
  | { op: "panelTools"; tools: CodexTool[]; instructions: string }
  | { op: "panelCall"; callId: string }
  | { op: "check"; name: string };

export interface Replay {
  messages: Message[];
  events: StreamEvent[];
  states: string[];
  // What the sessions reported as usage limits (the server's rateLimit).
  limits: { rateLimitType?: string; resetsAt?: number }[];
  // Every session handle the workspace created, in order (a restart adds one).
  sessions: {
    sessionId: string | null;
    usage: UsageStats;
    runState?: string;
    backgroundTaskList?: { id: string }[];
  }[];
  // Every message the sessions wrote to the backend process.
  sent: RpcMessage[];
  pi?: {
    sent: PiFrame[];
    checkpoints: Record<string, PiCheckpoint>;
    connections: Array<{ restored: boolean }>;
    dialogs: Array<{ kind: "request" | "resolved"; id: string }>;
  };
}

export type PiFrame = { type: string; [key: string]: unknown };

export interface PiCheckpoint {
  steerTurnId?: string | null;
  runState: string;
  dispatchBlocked: boolean;
  connections: Array<{ restored: boolean }>;
  userStatuses: string[];
  prompts: string[];
  terminalCount: number;
  retryBanner: string | null;
  thinkingClosed: boolean;
  pendingDialogIds: string[];
  contextUsage: Record<string, unknown> | null;
  backgroundTasks: { id: string; cancellable?: boolean }[];
  lastEnvelope?: PromptEnvelope;
  generation?: number;
}

export interface ToolReversePair {
  /** Only wait when the incoming call's arguments match this; otherwise any non-peer call waits. */
  argMatch?: Record<string, unknown>;
  /** Wait for a concurrent peer call matching these arguments to complete first. */
  peerArgMatch: Record<string, unknown>;
  timeoutMs?: number;
}

// A tool the client defines (thread/start dynamicTools) and answers itself
// when the model calls it (item/tool/call).
export interface CodexTool {
  namespace?: string;
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  reply?: string;
  replyFor?: (args: Record<string, unknown>) => { text: string; success?: boolean } | string;
  success?: boolean;
  deferLoading?: boolean;
  delayMs?: number;
  reversePair?: ToolReversePair;
}

export type ToolSpec = CodexTool;

export interface Fixture {
  description: string;
  model?: string;
  effort?: string;
  // Extra codex thread/start params for the recording.
  options?: Record<string, unknown>;
  // The panel's tools, and the instructions that go with them.
  tools?: CodexTool[];
  instructions?: string;
  // Files materialised in the recording cwd (skills, images).
  files?: Record<string, string | { base64: string }>;
  // The backend's API calls go to a local stand-in instead of Anthropic or
  // OpenAI. "usage-limit" refuses each one as a spent usage limit does, so a
  // limit is recorded without spending the account's.
  api?: "usage-limit";
  // Capture and sanitize paired rollout sidecar alongside the RPC tape.
  pairedRollout?: boolean;
  steps: Step[];
  // Runs real project tools over panel RPC at the tape's tool anchors.
  piProject?: true;
  piLead?: true;
  verify?: (replay: Replay) => void;
}

export function resolveToolReply(
  tool: CodexTool,
  args: Record<string, unknown>,
): { text: string; success: boolean } {
  if (tool.replyFor) {
    const res = tool.replyFor(args);
    if (typeof res === "string") {
      return { text: res, success: tool.success ?? true };
    }
    return { text: res.text, success: res.success ?? tool.success ?? true };
  }
  return { text: tool.reply ?? "unknown tool", success: tool.success ?? true };
}

// A fixture's tools as the panel's: JSON Schema properties of strings,
// numbers, and booleans.
export function panelTools(tools: CodexTool[], instructions?: string): PanelToolset {
  return {
    instructions: instructions ?? "Panel tools of a recorded fixture.",
    tools: tools.map((t) => {
      const props = (t.inputSchema.properties ?? {}) as Record<string, { type: string }>;
      const required = new Set((t.inputSchema.required ?? []) as string[]);
      const shape: Record<string, z.ZodType> = {};
      for (const [k, p] of Object.entries(props)) {
        const type =
          p.type === "number" || p.type === "integer"
            ? z.number()
            : p.type === "boolean"
              ? z.boolean()
              : z.string();
        shape[k] = required.has(k) ? type : type.optional();
      }
      return {
        tier: t.deferLoading ? "deferred" : "core",
        access: "write",
        name: t.name,
        description: t.description,
        shape,
        handler: (args) => {
          const { text, success } = resolveToolReply(t, args);
          return success ? Promise.resolve(text) : Promise.reject(new Error(text));
        },
      };
    }),
  };
}

// What a tape keeps of a frame or a request: strings cut at 400
// characters, base64 payloads replaced (scripts/dev/capture-sdk.ts). A replay
// compares what the session writes the same way.
export function tapeTrim(v: unknown): unknown {
  if (typeof v === "string") return v.length > 400 ? v.slice(0, 400) + `…(+${v.length - 400})` : v;
  if (Array.isArray(v)) return v.map(tapeTrim);
  if (v && typeof v === "object") {
    const o: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v)) {
      if (k === "data" && typeof val === "string" && val.length > 100)
        o[k] = `<base64 ${val.length}>`;
      else o[k] = tapeTrim(val);
    }
    return o;
  }
  return v;
}

export const fixture = (f: Fixture): Fixture => f;
export const send = (text: string): Step => ({ op: "send", text });
export const requeued = (text: string): Step => ({ op: "send", text, requeued: true });
export const wait = (until: "result" | "idle" | number | { frame: string }): Step => ({
  op: "wait",
  for: until,
});
export const end = (): Step => ({ op: "end" });
export const abort = (): Step => ({ op: "abort" });
export const interrupt = (): Step => ({ op: "interrupt" });
export const compact = (): Step => ({ op: "compact" });
export const switchModel = (model: string, effort?: string): Step => ({
  op: "model",
  model,
  ...(effort !== undefined && { effort }),
});
export const effort = (level: string): Step => ({ op: "effort", level });

export const DEFAULT_MODEL: Record<Backend, string> = {
  codex: "gpt-6-luna",
  pi: "pi-e2e/scenario",
};
export const RECORD_CWD = "/tmp/sdk-capture";
export const PAIRED_RECORD_CWD = "/tmp/yaat-codex-capture";

export interface Header {
  backend: Backend;
  fixture: string;
  description: string;
  model: string;
  cli?: string;
  source?: string;
  recordedAt: string;
}

export type Entry = { t: number } & (
  | { step: Step & { i: number } }
  | { frame: unknown }
  | {
      panel:
        | { kind: "status"; result: unknown }
        | Extract<import("../../src/session/panel-dispatch").PanelEvent, { kind: "jobs_changed" }>;
    }
  | {
      acpFault: {
        observation: Extract<CcpaObservation, { kind: "interrupted" }>;
        isolationError:
          "Could not identify the attached ACP harness" | "ACP process tree still running";
      };
    }
  | { sent: unknown }
  | { error: string }
  | { close: true }
  | { control: { op: string; taskId?: string; response?: unknown; error?: string } }
);

export interface Recording {
  header: Header;
  entries: Entry[];
}

// Card lifecycle events fold into their start; the kinds a reader sees.
export const kinds = (evs: StreamEvent[]): string[] =>
  evs
    .filter((e) => e.kind !== "subagent_done" && e.kind !== "subagent_progress")
    .map((e) => e.kind);

export const agentMessages = (r: Replay): Message[] => r.messages.filter((m) => m.kind === "agent");
