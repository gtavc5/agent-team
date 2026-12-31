import type { PiContinuity } from "./acp/capabilities";
import type { z } from "zod";
import type { QuestionItem } from "../../../shared/questions";
export interface PanelTool {
  tier: "core" | "deferred";
  access: "read" | "write";
  name: string;
  description: string;
  shape: z.ZodRawShape;
  strictArgs?: boolean;
  handler: (
    args: Record<string, unknown>,
    signal?: AbortSignal,
    callId?: string,
    dialogs?: {
      ask(questions: QuestionItem[], signal: AbortSignal, timeoutMs?: number): Promise<string>;
    },
  ) => Promise<string>;
  // Refused to the session's subagents, which inherit its tools, with this
  // as the reason: the call speaks for the session itself.
  subagentRefusal?: string;
}

export type MemoryRequest =
  | { kind: "core" }
  | {
      kind: "delivered";
      traceId: string;
      epoch: string;
      injected: boolean;
      /** On partial ACP delivery, only these invalidations reached the prompt. */
      invalidationsOnly?: string[];
      stablePrefixBytes?: number | null;
      cacheRead?: number | null;
      uncachedInput?: number | null;
    }
  | {
      kind: "plan";
      epoch?: string;
      compacted: boolean;
      availableTokens: number;
    }
  | {
      kind: "metrics";
      traceId: string;
      injected: boolean;
      stablePrefixBytes: number | null;
      requestBytes: number | null;
      cacheRead: number | null;
      uncachedInput: number | null;
    };
export interface MemoryPlan {
  traceId: string;
  prefix: string;
  tail: string;
  invalidations?: { id: string; text: string }[];
}

export interface PanelToolset {
  memory?: (request: MemoryRequest, agentId: string) => Promise<MemoryPlan | undefined>;
  instructions: string;
  tools: PanelTool[];
  continuity?: (
    agentId: string,
    keys: string[],
    task: boolean,
    excludeInput?: string,
  ) => Promise<Pick<PiContinuity, "activeWork" | "references">>;
}
