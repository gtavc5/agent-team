import * as path from "node:path";
import type { EventEmitter } from "events";
import type {
  BackgroundTask,
  CommandInfo,
  ContextUsage,
  DispatchAttempt,
  UiDialogRequest,
  UiDialogResponder,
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
import type { TurnLimit } from "../quota/reset";
import type { PanelToolset } from "./panel-tools";
import { hasPersistedPiReport, validatePiAttachments } from "./pi-storage";

export const CODEX_COMPACT_ARGS_ERROR =
  "Codex /compact does not support custom instructions. Send /compact with no arguments.";

export function hasCompactArguments(text: string): boolean {
  return /^\/compact\s+\S/.test(text.trim());
}

// Explicit backend capability contract so Workspace / WorkspaceDispatcher never inspect
// concrete backend names or import backend-specific storage modules.
export interface SessionCapabilities {
  readonly acceptsEnvelope: boolean;
  readonly nativeAttachments: boolean;
  readonly explicitSettlement: boolean;
  readonly preWriteWarningIsSystemNotice: boolean;
  readonly materializesEmptyOpeningResult: boolean;
  readonly standaloneCompactPreservesFailure: boolean;
  readonly subagentEventsAdvanceStreamClock: boolean;
}

const DEFAULT_CAPABILITIES: SessionCapabilities = Object.freeze({
  acceptsEnvelope: false,
  nativeAttachments: false,
  explicitSettlement: false,
  preWriteWarningIsSystemNotice: false,
  materializesEmptyOpeningResult: false,
  standaloneCompactPreservesFailure: false,
  subagentEventsAdvanceStreamClock: true,
});

function capabilities(overrides: Partial<SessionCapabilities>): SessionCapabilities {
  return Object.freeze({ ...DEFAULT_CAPABILITIES, ...overrides });
}

export const CODEX_CAPABILITIES = capabilities({
  acceptsEnvelope: true,
  materializesEmptyOpeningResult: true,
});

export const PI_CAPABILITIES = capabilities({
  acceptsEnvelope: true,
  nativeAttachments: true,
  explicitSettlement: true,
  preWriteWarningIsSystemNotice: true,
  standaloneCompactPreservesFailure: true,
  subagentEventsAdvanceStreamClock: false,
});

export function sessionCapabilities(session: HostSessionHandle): SessionCapabilities {
  if (session.capabilities) return session.capabilities;
  const backend = session.getState().config.backend;
  if (backend === "pi") return PI_CAPABILITIES;
  if (backend === "codex") return CODEX_CAPABILITIES;
  return DEFAULT_CAPABILITIES;
}

// Backend-initiated process isolation handoff: workspace holds the queue until `isolated`
// settles and optionally runs a single retry/continuation once isolation is confirmed.
export interface ProcessIsolation {
  readonly isolated: Promise<void>;
  readonly retry?: PromptEnvelope;
  readonly refusalText: string;
  readonly source: string;
}

// Structured sideband metadata emitted alongside a terminal StreamEvent.
export interface SessionEventMeta {
  readonly contextPending?: Promise<ContextUsage | null>;
  readonly limit?: TurnLimit & { readonly rateLimitType?: "ultra_cooldown" };
  readonly rateLimit?: { readonly rateLimitType: "ultra_unavailable"; readonly turnFinal: true };
  // No reset evidence. Protect queued inputs without authorizing a retry.
  readonly queueCooldown?: { readonly refusalText: string };
  readonly isolation?: ProcessIsolation;
}

export interface AttachedImage {
  name: string;
  url: string;
  path: string;
}

export interface PreparedAttachments {
  attachmentIds?: string[];
  promptPrefix?: string;
}

export function prepareSessionAttachments(
  session: HostSessionHandle,
  images: ReadonlyArray<AttachedImage>,
  uploadsDir?: string,
): PreparedAttachments {
  if (!images.length) return {};
  if (session.prepareAttachments) return session.prepareAttachments(images, uploadsDir);
  if (sessionCapabilities(session).nativeAttachments) {
    const attachmentIds = images.map((img) => path.basename(img.url));
    validatePiAttachments(uploadsDir ?? session.getState().config.uploadsDir, attachmentIds);
    return { attachmentIds };
  }
  const refs = images.map((img) => img.path).join("\n");
  return {
    promptPrefix: `[User attached image(s). Use the Read tool to view:\n${refs}]\n\n`,
  };
}

// Encapsulates native session persistence probing for crash-recovery of in-flight reports.
export function probePersistedDispatch(attempt: DispatchAttempt, normalizedCwd: string): boolean {
  return hasPersistedPiReport(attempt, normalizedCwd);
}

// Claim/finish contract for turn-boundary steering: explicit rejection requeues the item, while
// an unconfirmed write after a crash surfaces `outcome_unknown` without automatic replay.
export interface BoundarySteer {
  envelope: PromptEnvelope;
  claim(): boolean;
  finish(outcome: "read" | "handled" | "rejected" | "outcome_unknown"): void;
}

export interface HostSessionHandle extends EventEmitter<{ context: [ContextUsage] }> {
  readonly effectiveModel?: string;
  readonly capabilities?: SessionCapabilities;
  sessionId: string | null;
  usage: UsageStats;
  readonly isCompacting?: boolean;
  readonly isRunning: boolean;
  readonly dispatchBlocked?: boolean;
  recheckIsolation?(): Promise<boolean>;
  releaseUnverifiedIsolation?(): boolean;
  readonly runState?: RunState;
  readonly effectiveEffort?: string | null;
  readonly backgroundTaskList?: BackgroundTask[];
  readonly goalActive?: boolean;
  readonly nextTurnOptions?: { model?: string; effort?: string; fast?: boolean };
  readonly optionsPending?: boolean;
  readonly modelConfirmed?: boolean;
  send(input: string | PromptEnvelope, hooks?: SendHooks): Promise<SendReceipt | void>;
  prepareAttachments?(
    images: ReadonlyArray<AttachedImage>,
    uploadsDir?: string,
  ): PreparedAttachments;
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
  setGlobalFastSource?(active: () => boolean): void;
  setModel?(model: string, effort: string | undefined, fast: boolean): void;
  ensureStarted?(): Promise<void>;
  reload?(): Promise<void>;
  readonly routedModel?: string;
  setRoutedModel?(model: string, effort?: string): Promise<void>;
  setGoal?(goal: string | null): void;
  interrupt?(): Promise<boolean>;
  readonly interruptPending?: boolean;
  setPanelTools?(tools: PanelToolset | null): void;
  setIdleRetireSeconds?(seconds: number): void;
  setPiConfig?(
    config: Pick<
      SessionConfig,
      | "piPackages"
      | "piExcludePackages"
      | "piOffline"
      | "piWebResearch"
      | "piSubagents"
      | "piPresetModels"
      | "piAcpBindingIdleMs"
    >,
  ): void;
  stopTask?(taskId: string): Promise<void>;
  getState(): SessionState;
  getContextUsage?(): Promise<Record<string, unknown> | null>;
  getUsageInfo?(): Promise<Record<string, unknown> | null>;
  readonly pendingUiDialogs?: UiDialogRequest[];
  respondToUiDialog?(
    requestId: string,
    response: UiDialogResponse,
    actor?: UiDialogResponder,
  ): UiDialogResult | Promise<UiDialogResult>;
  getAvailableModels?(): PiAvailableModel[];
  getAvailableThinkingLevels?(model: string): string[] | undefined;
  getCommands?(): CommandInfo[];
}
