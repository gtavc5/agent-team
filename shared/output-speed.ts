export type OutputSpeedBasis = "decode" | "model";

export interface OutputSpeed {
  tps: number;
  outputTokens: number;
  decodeMs: number;
  basis: OutputSpeedBasis;
  ttftMs?: number;
}

export interface OutputSpeedStepInput {
  outputTokens: unknown;
  stepStartAt?: number;
  firstDeltaAt?: number;
  stepEndAt: number;
  /** Non-model pause duration (tool execution / compaction) before firstDeltaAt. */
  pausedBeforeFirstDeltaMs?: number;
  /** Non-model pause duration (tool execution / compaction) after firstDeltaAt. */
  pausedAfterFirstDeltaMs?: number;
}

export function isOutputSpeed(value: unknown): value is OutputSpeed {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.tps === "number" &&
    Number.isFinite(v.tps) &&
    v.tps > 0 &&
    typeof v.outputTokens === "number" &&
    Number.isFinite(v.outputTokens) &&
    v.outputTokens > 0 &&
    typeof v.decodeMs === "number" &&
    Number.isFinite(v.decodeMs) &&
    v.decodeMs > 0 &&
    (v.basis === "decode" || v.basis === "model") &&
    (v.ttftMs === undefined ||
      (typeof v.ttftMs === "number" && Number.isFinite(v.ttftMs) && v.ttftMs >= 0))
  );
}

/** Format tokens/second matching DeepSeek Harness: integer >= 10, 1 decimal below 10. */
export function formatTokensPerSecond(tps: number): string {
  const clamped = Number.isFinite(tps) ? Math.max(0, tps) : 0;
  return clamped >= 10 ? String(Math.round(clamped)) : String(Math.round(clamped * 10) / 10);
}

/** Accumulates real provider output tokens and decode duration across model steps in a turn. */
export class TurnOutputSpeed {
  private outputTokens = 0;
  private decodeMs = 0;
  private basis: OutputSpeedBasis = "decode";
  private ttftMs = 0;
  private ttftSteps = 0;

  reset(): void {
    this.outputTokens = 0;
    this.decodeMs = 0;
    this.basis = "decode";
    this.ttftMs = 0;
    this.ttftSteps = 0;
  }

  recordStep(step: OutputSpeedStepInput): OutputSpeed | null {
    const tokens = step.outputTokens;
    if (typeof tokens !== "number" || !Number.isFinite(tokens) || tokens <= 0) return null;
    if (!Number.isFinite(step.stepEndAt)) return null;

    const pauseBefore =
      typeof step.pausedBeforeFirstDeltaMs === "number" &&
      Number.isFinite(step.pausedBeforeFirstDeltaMs)
        ? Math.max(0, step.pausedBeforeFirstDeltaMs)
        : 0;
    const pauseAfter =
      typeof step.pausedAfterFirstDeltaMs === "number" &&
      Number.isFinite(step.pausedAfterFirstDeltaMs)
        ? Math.max(0, step.pausedAfterFirstDeltaMs)
        : 0;

    const hasStart = typeof step.stepStartAt === "number" && Number.isFinite(step.stepStartAt);
    const hasFirstDelta =
      typeof step.firstDeltaAt === "number" && Number.isFinite(step.firstDeltaAt);

    let stepDuration = 0;
    let usedModelFallback = false;
    let stepTtft: number | undefined;

    if (hasFirstDelta) {
      const decodeDuration = Math.max(0, step.stepEndAt - step.firstDeltaAt! - pauseAfter);
      if (hasStart) {
        stepTtft = Math.max(0, step.firstDeltaAt! - step.stepStartAt! - pauseBefore);
      }
      if (decodeDuration > 0) {
        stepDuration = decodeDuration;
      } else if (hasStart) {
        const modelDuration = Math.max(
          0,
          step.stepEndAt - step.stepStartAt! - pauseBefore - pauseAfter,
        );
        if (modelDuration > 0) {
          stepDuration = modelDuration;
          usedModelFallback = true;
        }
      }
    } else if (hasStart) {
      const modelDuration = Math.max(
        0,
        step.stepEndAt - step.stepStartAt! - pauseBefore - pauseAfter,
      );
      if (modelDuration > 0) {
        stepDuration = modelDuration;
        usedModelFallback = true;
      }
    }

    if (stepDuration <= 0) return null;

    this.outputTokens += tokens;
    this.decodeMs += stepDuration;
    if (usedModelFallback) this.basis = "model";
    if (stepTtft !== undefined) {
      this.ttftMs += stepTtft;
      this.ttftSteps += 1;
    }

    return this.snapshot();
  }

  snapshot(): OutputSpeed | null {
    if (this.outputTokens <= 0 || this.decodeMs <= 0) return null;
    const tps = this.outputTokens / (this.decodeMs / 1000);
    if (!Number.isFinite(tps) || tps <= 0) return null;
    return {
      tps,
      outputTokens: Math.round(this.outputTokens),
      decodeMs: Math.round(this.decodeMs),
      basis: this.basis,
      ...(this.ttftSteps > 0 ? { ttftMs: Math.round(this.ttftMs / this.ttftSteps) } : {}),
    };
  }
}
