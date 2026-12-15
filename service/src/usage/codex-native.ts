import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { codexRolloutBinding, hostPaths, isCodexThreadUuid } from "../storage/host-paths";
import { withReadOnlySqliteUnderRoot } from "../storage/regular";
import { isRecord, nonEmptyTrimmedString as trimmed, scanCompleteLines } from "./context-shared";

type ThreadState = { rollout?: string; model?: string; provider?: string };
type Resolved = { model: string | null; channel: string | null };
type Resolver = (turnId: string | null) => Resolved;

export function lookupCodexRollout(root: string, thread: string): string | undefined {
  return withReadOnlySqliteUnderRoot(root, join(root, "state_5.sqlite"), (db) => {
    const rows = db.prepare("SELECT rollout_path FROM threads WHERE id = ? LIMIT 2").all(thread);
    if (rows.length === 1) return codexRolloutBinding(thread, rows[0].rollout_path);
  });
}

function readThreadStates(root: string, ids: readonly string[]): Map<string, ThreadState> {
  const out = new Map<string, ThreadState>();
  try {
    withReadOnlySqliteUnderRoot(root, join(root, "state_5.sqlite"), (db) => {
      const cols = new Set(
        db
          .prepare("PRAGMA table_info(threads)")
          .all()
          .map((c) => String(c.name)),
      );
      const wanted = ["rollout_path", "model", "model_provider"].filter((c) => cols.has(c));
      if (!cols.has("id") || !wanted.length) return;
      const seen = new Set<string>();
      for (let i = 0; i < ids.length; i += 500) {
        const chunk = ids.slice(i, i + 500);
        const rows = db
          .prepare(
            `SELECT id,${wanted.join(",")} FROM threads WHERE id IN (${chunk.map(() => "?").join(",")})`,
          )
          .all(...chunk);
        for (const row of rows) {
          const id = typeof row.id === "string" ? row.id : "";
          if (!isCodexThreadUuid(id)) continue;
          if (seen.has(id)) {
            out.delete(id);
            continue;
          }
          seen.add(id);
          let rollout: string | undefined;
          if (row.rollout_path != null) {
            if (typeof row.rollout_path !== "string") continue;
            const raw = row.rollout_path.trim();
            if (raw) {
              rollout = codexRolloutBinding(id, raw);
              if (!rollout) continue;
            }
          }
          out.set(id, {
            rollout,
            model: trimmed(row.model) ?? undefined,
            provider: trimmed(row.model_provider) ?? undefined,
          });
        }
      }
    });
  } catch {
    return new Map();
  }
  return out;
}

const putUnique = (map: Map<string, string | null>, key: string, val: string) =>
  map.set(key, !map.has(key) || map.get(key) === val ? val : null);

function buildThreadResolver(root: string, threadId: string, state: ThreadState): Resolver | null {
  if (!state.rollout)
    return () => ({ model: state.model ?? null, channel: state.provider ?? null });
  if (codexRolloutBinding(threadId, state.rollout) !== state.rollout) return null;

  let verified = false;
  let channel: string | null = null;
  let foreignMeta = false;
  let malformed = false;
  const usageTurns = new Map<string, string | null>();
  const contextTurns = new Map<string, string | null>();
  const ownUsageModels = new Set<string>();
  const contextModels = new Set<string>();
  try {
    const scan = scanCompleteLines(
      join(root, state.rollout),
      root,
      (line) => {
        let row: unknown;
        try {
          row = JSON.parse(line) as unknown;
        } catch {
          row = null;
        }
        if (!isRecord(row) || !isRecord(row.payload)) {
          if (!verified) return false;
          malformed = true;
          return;
        }
        const p = row.payload;
        if (!verified) {
          if (row.type !== "session_meta" || p.id !== threadId) return false;
          verified = true;
          channel = trimmed(p.model_provider);
          return;
        }
        if (row.type === "session_meta") {
          if (p.id !== threadId) foreignMeta = true;
        } else if (
          row.type === "turn_context" ||
          (row.type === "token_usage_record" && p.thread_id === threadId)
        ) {
          const model = trimmed(p.model);
          if (!model) return;
          const turnId = trimmed(p.turn_id);
          const own = row.type === "token_usage_record";
          if (turnId) putUnique(own ? usageTurns : contextTurns, turnId, model);
          (own ? ownUsageModels : contextModels).add(model);
        }
      },
      { stopOnOversizedLine: false },
    );
    if (!verified) return null;
    const truncated =
      malformed || scan.partial || scan.budgetExceeded || scan.incomplete || scan.oversized;
    const singleModel = (() => {
      if (truncated) return null;
      const models = foreignMeta ? ownUsageModels : new Set([...ownUsageModels, ...contextModels]);
      return models.size === 1 ? [...models][0] : null;
    })();
    const resolvedChannel = channel ?? state.provider ?? null;
    return (turnId) => {
      const model =
        turnId && usageTurns.has(turnId)
          ? (usageTurns.get(turnId) ?? null)
          : turnId && contextTurns.has(turnId)
            ? (contextTurns.get(turnId) ?? null)
            : singleModel;
      return { model, channel: resolvedChannel };
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
      return () => ({ model: state.model ?? null, channel: state.provider ?? null });
    }
    return null;
  }
}

// Reconcile missing Codex model/channel columns from verified native Codex state/rollouts.
// Performs zero Codex host I/O when no incomplete Codex rows exist.
export function reconcileCodexUsage(db: DatabaseSync): number {
  const rows = db
    .prepare(
      `SELECT rowid, session, turn_id, model, channel FROM observations
       WHERE source = 'codex' AND (NULLIF(TRIM(model), '') IS NULL OR NULLIF(TRIM(channel), '') IS NULL)`,
    )
    .all();
  if (!rows.length) return 0;

  const ids = [...new Set(rows.map((r) => String(r.session)).filter(isCodexThreadUuid))];
  if (!ids.length) return 0;

  const root = hostPaths().codex;
  const states = readThreadStates(root, ids);
  if (!states.size) return 0;

  const resolvers = new Map<string, Resolver | null>();
  const updates: Array<[string | null, string | null, number | bigint]> = [];
  for (const row of rows) {
    const id = String(row.session);
    const state = states.get(id);
    if (!state) continue;
    if (!resolvers.has(id)) resolvers.set(id, buildThreadResolver(root, id, state));
    const resolve = resolvers.get(id);
    if (!resolve) continue;
    const { model: m, channel: c } = resolve(trimmed(row.turn_id));
    const model = trimmed(row.model) ? null : m;
    const channel = trimmed(row.channel) ? null : c;
    if (model || channel) updates.push([model, channel, row.rowid as number | bigint]);
  }
  if (!updates.length) return 0;

  const stmt = db.prepare(
    `UPDATE observations
     SET model = CASE WHEN NULLIF(TRIM(model), '') IS NULL AND ? IS NOT NULL THEN ? ELSE model END,
         channel = CASE WHEN NULLIF(TRIM(channel), '') IS NULL AND ? IS NOT NULL THEN ? ELSE channel END
     WHERE rowid = ? AND source = 'codex'`,
  );
  let updated = 0;
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const [model, channel, rowid] of updates) {
      updated += Number(stmt.run(model, model, channel, channel, rowid).changes);
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  return updated;
}
