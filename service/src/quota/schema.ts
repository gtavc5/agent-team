import { z } from "zod";
import type { QuotaSnapshot } from "../../../shared/quota";

export type * from "../../../shared/quota";

export const NATIVE_CODEX = "native-codex";
export const QUOTA_AUTO_REFRESH_INTERVAL = 60_000;
export const QUOTA_MANUAL_REFRESH_THROTTLE = 5_000;
export type QuotaReadOptions = { force?: boolean };

// Rounding must not turn any non-zero remainder into a confirmed exhausted pool.
export function roundedUsedPct(usedFraction: number, exhausted: boolean): number {
  return exhausted ? 100 : Math.min(99, Math.round(100 * usedFraction));
}

export const providerId = z.string().regex(/^[a-zA-Z0-9_.-]{1,80}$/);
const printableLabel = /^[^\x00-\x1f\x7f]{1,100}$/;
export const label = z.string().trim().regex(printableLabel);

// Allow 1s clock skew from child extension processes.
const recent = (n: number) => n <= Date.now() + 1_000;
export const observedAt = z.int().positive().refine(recent);

const windowSchema = z.strictObject({
  label,
  usedPct: z.number().min(0).max(100),
  resetsAt: z.number().int().positive().max(8.64e15).optional(),
});

function distinct<T>(key: (v: T) => string) {
  return (items: T[]) => new Set(items.map(key)).size === items.length;
}
const uniqueLabels = distinct((w: { label: string }) => w.label);
const uniqueNames = distinct((g: { name: string }) => g.name);

const group = z.strictObject({
  name: label,
  windows: z.array(windowSchema).min(1).max(16).refine(uniqueLabels),
});

export const snapshotSchema = z
  .strictObject({
    provider: providerId,
    observedAt,
    availability: z.enum(["available", "unavailable", "unsupported"]),
    reason: z
      .enum([
        "not configured",
        "waiting for ACP setup",
        "waiting for Pi session",
        "checking usage",
        "usage unavailable",
        "no quota adapter",
      ])
      .optional(),
    groups: z.array(group).max(32).refine(uniqueNames),
  })
  .refine((s) => s.groups.length > 0 === (s.availability === "available"));

export function unavailable(provider: string, at = Date.now()): QuotaSnapshot {
  return { provider, observedAt: at, availability: "unavailable", groups: [] };
}
