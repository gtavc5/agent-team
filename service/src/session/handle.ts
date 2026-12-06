import type { EventEmitter } from "events";
import type {
  BackgroundTask,
  CommandInfo,
  UiDialogRequest,
  UiDialogResponse,
  UiDialogResult,
  PromptEnvelope,
  InputTrigger,
  RunState,
  SendHooks,
  SendReceipt,
  SessionConfig,
  SessionState,
  UsageStats,
} from "./types";
import type { PiAvailableModel } from "../config/presets";
import type { PanelToolset } from "./panel-tools";

// Claim/finish contract for turn-boundary steering: explicit rejection requeues the item, while
// an unconfirmed write after a crash surfaces `outcome_unknown` without automatic replay.
export interface BoundarySteer {
  envelope: PromptEnvelope;
  claim(): boolean;
  finish(outcome: "read" | "handled" | "rejected" | "outcome_unknown"): void;
}

export interface HostSessionHandle extends EventEmitter {
  sessionId: string | null;
  usage: UsageStats;
  readonly isCompacting?: boolean;
  readonly isRunning: boolean;
  readonly dispatchBlocked?: boolean;
  readonly runState?: RunState;
  readonly effectiveEffort?: string | null;
  readonly backgroundTaskList?: BackgroundTask[];
  readonly nextTurnOptions?: { model?: string; effort?: string; fast?: boolean };
  readonly optionsPending?: boolean;
  send(input: string | PromptEnvelope, hooks?: SendHooks): Promise<SendReceipt | void>;
  steer?(
    message: string,
    inputId: string,
    trigger?: InputTrigger,
    expectedTurnId?: string,
  ): Promise<boolean>;
  readonly steerTurnId?: string | null;
  readonly canSteer?: boolean;
  setBoundarySteerSource?(source: (explicitOnly: boolean) => BoundarySteer | undefined): void;
  abort(): void;
  resetContext?(): void;
  dispose?(): Promise<void>;
  deployBusy?: boolean;
  retireIdleProcess?(signal: AbortSignal): Promise<void>;
  setEffort?(level: string): void;
  setFastMode?(on: boolean): void;
  setModel?(model: string, effort: string | undefined, fast: boolean): void;
  setGoal?(goal: string | null): void;
  interrupt?(): Promise<boolean>;
  readonly interruptPending?: boolean;
  cancelWake?(): string | null;
  readonly wake?: { at: number; reason: string } | null;
  readonly wakeDue?: boolean;
  takeWake?(): { prompt: string; reason: string } | null;
  setPanelTools?(tools: PanelToolset | null): void;
  setPiConfig?(
    config: Pick<SessionConfig, "piPackages" | "piExcludePackages" | "piOffline" | "piAcp">,
  ): void;
  stopTask?(taskId: string): Promise<void>;
  simulateRateLimit?(info: { rateLimitType?: string; resetsAt?: number }): void;
  getState(): SessionState;
  getContextUsage?(): Promise<Record<string, unknown> | null>;
  getUsageInfo?(): Promise<Record<string, unknown> | null>;
  readonly pendingUiDialogs?: UiDialogRequest[];
  respondToUiDialog?(
    requestId: string,
    response: UiDialogResponse,
  ): UiDialogResult | Promise<UiDialogResult>;
  getAvailableModels?(): PiAvailableModel[];
  getAvailableThinkingLevels?(model: string): string[] | undefined;
  getCommands?(): CommandInfo[];
}
