import { EventEmitter } from "node:events";
import type { HostSessionHandle, SessionCapabilities, SessionEventMeta } from "./handle";
import {
  emptyUsage,
  type ContextUsage,
  type PromptEnvelope,
  type RunState,
  type SendHooks,
  type SendReceipt,
  type SessionState,
  type StreamEvent,
  type UsageStats,
} from "./types";

// Shared lifecycle invariants across active session backends: monotonic process/turn
// generation guards, deduplicated runState / steer_turn_changed publishing, turn usage
// accounting, context usage snapshots, and typed terminal event emission.
export abstract class HostSessionBase extends EventEmitter implements HostSessionHandle {
  abstract readonly capabilities: SessionCapabilities;
  sessionId: string | null = null;
  usage: UsageStats = emptyUsage();

  protected generation = 0;
  private lastRunState: RunState = "idle";
  private lastSteerTurnId: string | null = null;

  abstract get isRunning(): boolean;
  abstract get runState(): RunState;
  abstract get steerTurnId(): string | null;
  abstract send(input: string | PromptEnvelope, hooks?: SendHooks): Promise<SendReceipt | void>;
  abstract abort(): void;
  abstract getState(): SessionState;

  protected initSyncedState(): void {
    this.lastRunState = this.runState;
    this.lastSteerTurnId = this.steerTurnId;
  }

  protected advanceGeneration(): number {
    return ++this.generation;
  }

  protected syncRunState(): void {
    const state = this.runState;
    if (state === this.lastRunState) return;
    this.lastRunState = state;
    this.emit("runState", state);
  }

  protected syncSteerTurn(): void {
    const id = this.steerTurnId;
    if (id === this.lastSteerTurnId) return;
    this.lastSteerTurnId = id;
    this.emit("steer_turn_changed", id);
  }

  protected recordTurnUsage(startedAt: number): void {
    this.usage.turns++;
    this.usage.duration_ms += Date.now() - startedAt;
  }

  protected emitEvent(event: StreamEvent, meta?: SessionEventMeta): void {
    if (meta) this.emit("event", event, meta);
    else this.emit("event", event);
  }

  protected formatContextUsage(
    context: ContextUsage | null,
    model: string | undefined,
  ): Record<string, unknown> | null {
    if (!context) return null;
    const { tokens: totalTokens, window: maxTokens, estimated } = context;
    return {
      totalTokens,
      maxTokens,
      percentage: (100 * totalTokens) / maxTokens,
      model,
      estimated,
    };
  }
}
