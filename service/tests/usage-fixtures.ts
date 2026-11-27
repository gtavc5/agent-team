import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { UsageObservation, JourneyEvent } from "../../shared/usage";
import { maintainUsageLedger, observationFromRow, withUsageSnapshot } from "../src/usage/ledger";

export function withCompetingWriter(baseDir: string, write: () => void) {
  using lock = new DatabaseSync(join(baseDir, ".agent-team", "usage.sqlite"));
  lock.exec("BEGIN IMMEDIATE");
  write();
}

export function writePricing(baseDir: string, config: object) {
  writeFileSync(join(baseDir, "usage-pricing.json"), JSON.stringify(config));
}

// Fixture assertions inspect an entire scratch ledger, including undated facts.
export function queryUsage(baseDir: string): UsageObservation[] {
  maintainUsageLedger(baseDir);
  return withUsageSnapshot(baseDir, (db) =>
    db
      .prepare(
        "SELECT fact, dated, usd FROM observations LEFT JOIN receipts USING(source,session,id) ORDER BY observations.rowid",
      )
      .all()
      .map(({ fact, dated, usd }) => observationFromRow({ fact, dated, usd })),
  );
}

export function queryJourney(baseDir: string): JourneyEvent[] {
  maintainUsageLedger(baseDir);
  return withUsageSnapshot(baseDir, (db) =>
    db
      .prepare("SELECT fact FROM journey ORDER BY rowid")
      .all()
      .map((row) => JSON.parse(String(row.fact)) as JourneyEvent),
  );
}
