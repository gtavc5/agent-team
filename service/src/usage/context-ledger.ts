import {
  OBSERVATION_SELECT,
  observationFromRow,
  readOnlyUsageSnapshot,
  type ObservationRow,
} from "./ledger";
import type { UsageObservation } from "../../../shared/usage";
import { bundledProvider } from "../session/acp/capabilities";
import { isTokenCount } from "../session/usage-observation";
const LEDGER_SESSION_SQL =
  "SELECT 1 FROM observations WHERE session = ? AND (source = 'acp' OR channel = ?) LIMIT 1";
const LEDGER_PI_SESSION_SQL =
  "SELECT 1 FROM observations WHERE pi_session_id = ? AND source = 'acp' LIMIT 1";

export function findAcpSession(baseDir: string, sessionId: string) {
  return readOnlyUsageSnapshot(
    baseDir,
    (db) =>
      Boolean(db.prepare(LEDGER_SESSION_SQL).get(sessionId, bundledProvider.id)) ||
      Boolean(db.prepare(LEDGER_PI_SESSION_SQL).get(sessionId)),
  );
}
export function readAcpInferences(
  baseDir: string,
  acpSessionId: string | null,
  piSessionId: string,
) {
  return readOnlyUsageSnapshot(baseDir, (db) => {
    const qBySession = `SELECT ${OBSERVATION_SELECT} FROM observations WHERE source = 'acp' AND session = ? AND unit = 'inference' ORDER BY timestamp, rowid`;
    const qImporter = `SELECT ${OBSERVATION_SELECT} FROM observations WHERE source = 'acp' AND unit = 'inference' AND pi_session_id = ? AND session != ? ORDER BY timestamp, rowid`;
    const batches = [
      ...(acpSessionId ? [db.prepare(qBySession).all(acpSessionId) as ObservationRow[]] : []),
      db.prepare(qImporter).all(piSessionId, piSessionId) as ObservationRow[],
      db.prepare(qBySession).all(piSessionId) as ObservationRow[],
    ];

    let partial = false;
    let observations: UsageObservation[] = [];
    for (const rows of batches) {
      observations = [];
      for (const row of rows) {
        let obs: UsageObservation;
        try {
          obs = observationFromRow(row);
        } catch {
          partial = true;
          continue;
        }
        if ([obs.input, obs.cacheRead, obs.cacheWrite, obs.output].every(isTokenCount)) {
          observations.push(obs);
        } else {
          partial = true;
        }
      }
      if (observations.length > 0) break;
    }

    return { observations, partial };
  });
}
