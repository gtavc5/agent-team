import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { stringify as stringifyToml } from "smol-toml";
import type { UsageObservation } from "../../shared/usage";
import { emptyUsage } from "../src/session/types";
import type { AgentState, WorkspaceState } from "../src/workspace/types";
import { yaatLayout } from "../src/storage/layout";
import {
  OBSERVATION_SELECT,
  maintainUsageLedger,
  observationFromRow,
  withUsageSnapshot,
  type ObservationRow,
} from "../src/usage/ledger";

export function usageWorkspace(
  id: string,
  archivedAt: number | null,
  agents: AgentState[] = [],
): WorkspaceState {
  return {
    id,
    name: id,
    project: "usage",
    hostId: "local",
    cwd: "/same-cwd",
    createdAt: 1,
    archivedAt,
    agents,
  };
}

export function usageAgent(sessionId: string, backend: "pi" | "codex"): AgentState {
  return {
    id: sessionId,
    name: "Agent",
    avatar: "",
    color: "",
    isDefault: false,
    model: "",
    session: { sessionId, config: { cwd: "/same-cwd", backend }, usage: emptyUsage() },
  };
}

export const usageObservation: UsageObservation = {
  source: "pi",
  sessionId: "example",
  unit: "inference",
  id: "response-1",
  model: null,
  timestamp: Date.UTC(2026, 3, 10),
  channel: "gateway",
  input: 1000,
  cacheRead: 8000,
  cacheWrite: 0,
  output: 25,
  price: { kind: "unpriced", usd: null },
};

export function withCompetingWriter(baseDir: string, write: () => void) {
  using lock = new DatabaseSync(join(baseDir, "state", "usage.sqlite"));
  lock.exec("BEGIN IMMEDIATE");
  write();
}

export type TomlTable = Record<string, unknown>;

export function writeConfig(baseDir: string, config: TomlTable | string) {
  const toml = typeof config === "string" ? config : stringifyToml(config);
  writeFileSync(yaatLayout(baseDir).configFile, toml);
  return baseDir;
}

export function writePricing(baseDir: string, pricing: TomlTable) {
  return writeConfig(baseDir, { usage: { pricing } });
}

// Fixture assertions inspect an entire scratch ledger, including undated facts.
export function queryUsage(baseDir: string): UsageObservation[] {
  maintainUsageLedger(baseDir);
  return readUsage(baseDir);
}

export function readUsage(baseDir: string): UsageObservation[] {
  return withUsageSnapshot(baseDir, (db) =>
    (
      db
        .prepare(
          `SELECT ${OBSERVATION_SELECT}, receipts.dated, receipts.usd
           FROM observations LEFT JOIN receipts USING(source,session,id)
           ORDER BY observations.rowid`,
        )
        .all() as ObservationRow[]
    ).map((row) => observationFromRow(row)),
  );
}
