import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import {
  CODEX_CLI_CHANNEL,
  MEMORY_USAGE_ROLES,
  type MemoryUsageByRole,
  type MemoryUsageFilters,
  type MemoryUsageOverview,
  type MemoryUsageRole,
  type UsageFilters,
  type UsageObservation,
  type UsageOverview,
} from "../../../shared/usage";
import { readWorkspaceMetadata } from "../workspace/state";
import { withUsageSnapshot } from "./ledger";
import { modelFamily } from "./pricing";
import { isValidUsageFilterValue, validateUsageChannels } from "./request";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

function validateWindow({ since, until }: Pick<UsageFilters, "since" | "until">) {
  const valid = [since, until].every(
    (value) => Number.isSafeInteger(value) && Number.isFinite(new Date(value).getTime()),
  );
  if (!valid || since >= until) throw new RangeError("Invalid usage window");
}

const legacyCodex = "(u.source = 'codex' AND (u.channel IS NULL OR u.channel = ''))";

function filter(q: UsageFilters) {
  // A NULL timestamp has no position in a dated view and is excluded by the range.
  const where = ["u.timestamp < ?", "u.timestamp >= ?", "u.unit = 'inference'"];
  const args: (number | string)[] = [q.until, q.since];
  const match = (expression: string, value: string | undefined) => {
    if (value === undefined) return;
    where.push(`${expression} = ?`);
    args.push(value);
  };
  const contains = (value: string | undefined, ...expressions: string[]) => {
    if (value === undefined) return;
    where.push(`(${expressions.join(" OR ")})`);
    args.push(...expressions.map(() => value.toLowerCase()));
  };
  contains(q.model, "usage_contains(u.model, ?)");
  if (q.channels !== undefined) {
    if (q.channel !== undefined) throw new RangeError("Conflicting channel filters");
    validateUsageChannels(q.channels);
  }
  if (q.channel !== undefined && !isValidUsageFilterValue(q.channel))
    throw new RangeError("Invalid channel filter");
  const channels = q.channels ?? (q.channel === undefined ? undefined : [q.channel]);
  if (channels) {
    const exact = `u.channel IN (${channels.map(() => "?").join(", ")})`;
    where.push(channels.includes(CODEX_CLI_CHANNEL) ? `(${exact} OR ${legacyCodex})` : exact);
    args.push(...channels);
  }
  match("u.source", q.source);
  contains(q.session, "usage_contains(u.session, ?)", "usage_contains(u.pi_session_id, ?)");
  match("u.turn_id", q.turn);
  match(resolvedWorkspace, q.workspaceId);
  contains(
    q.workspace,
    "usage_workspace_matches(u.workspace_id, ?)",
    `EXISTS (
    SELECT 1 FROM usage_workspace w WHERE ${workspaceBinding} AND usage_workspace_matches(w.workspace, ?)
  )`,
  );
  return { where, args, needsWorkspaceJoin: q.workspaceId !== undefined };
}

// SQLite can use the chronological index or the narrower session/time index.
const observations = "observations AS u";
const receipts =
  "LEFT JOIN receipts AS r ON r.source=u.source AND r.session=u.session AND r.id=u.id";
const workspaceBinding = "w.source=u.source AND w.session=u.session";
// Explicit ownership wins. Only a unique native binding can attribute an otherwise unlinked fact.
const uniqueWorkspaceJoin = `LEFT JOIN (
  SELECT source, session, min(workspace) AS workspace
  FROM usage_workspace
  GROUP BY source, session
  HAVING count(*) = 1
) AS uw ON uw.source=u.source AND uw.session=u.session`;
const resolvedWorkspace = "coalesce(u.workspace_id, uw.workspace)";

export function availableChannels(db: DatabaseSync): string[] {
  return db
    .prepare(
      `SELECT channel FROM (
         SELECT u.channel, count(*) AS facts FROM ${observations}
         WHERE u.unit = 'inference' AND u.channel IS NOT NULL AND u.channel != ''
         GROUP BY u.channel
         UNION ALL
         SELECT ?, count(*) FROM ${observations}
         WHERE u.unit = 'inference' AND ${legacyCodex}
         HAVING count(*) > 0
       ) GROUP BY channel ORDER BY sum(facts) DESC, channel ASC`,
    )
    .all(CODEX_CLI_CHANNEL)
    .map((row) => String(row.channel))
    .filter(isValidUsageFilterValue);
}

function registerFilters(db: DatabaseSync, workspaceNames: ReadonlyMap<string, string>) {
  const contains = (value: SQLOutputValue, needle: SQLOutputValue) =>
    typeof value === "string" && value.toLowerCase().includes(String(needle));
  db.function("usage_contains", { deterministic: true }, (value, needle) =>
    Number(contains(value, needle)),
  );
  db.function("usage_workspace_matches", { deterministic: true }, (id, needle) =>
    Number(
      contains(id, needle) ||
        (typeof id === "string" && contains(workspaceNames.get(id) ?? null, needle)),
    ),
  );
}

function readWorkspaceNames(baseDir: string): Map<string, string> {
  const names = new Map<string, string>();
  for (const { id, name } of readWorkspaceMetadata(baseDir)) {
    if (typeof name === "string" && name) names.set(id, name);
  }
  return names;
}

const prompt = "(u.input + u.cache_read + u.cache_write)";
const sums = `total(u.input) AS input, total(u.cache_read) AS cacheRead,
  total(u.cache_write) AS cacheWrite, total(u.output) AS output`;

const rankSums = `total(${prompt} + u.output) AS tokens, count(*) AS calls,
  total(u.cache_read) AS cacheRead, total(${prompt}) AS prompt`;
const rankTotals = (row: Record<string, SQLOutputValue>) => ({
  tokens: Number(row.tokens),
  calls: Number(row.calls),
  cacheRead: Number(row.cacheRead),
  prompt: Number(row.prompt),
});

function compareModelAsc(a: string | null, b: string | null): number {
  if (a === b) return 0;
  if (a === null) return -1;
  if (b === null) return 1;
  return Buffer.compare(Buffer.from(a), Buffer.from(b));
}

export function overview(baseDir: string, q: UsageFilters): UsageOverview {
  validateWindow(q);
  const { where, args, needsWorkspaceJoin } = filter(q);
  const workspaceNames = readWorkspaceNames(baseDir);
  return withUsageSnapshot(baseDir, (db) => {
    registerFilters(db, workspaceNames);
    const bucketMs = q.granularity === "hour" ? HOUR : DAY;
    const selection = `WHERE ${where.join(" AND ")}`;
    const filterJoin = needsWorkspaceJoin ? uniqueWorkspaceJoin : "";
    const totals = db
      .prepare(
        `
      SELECT count(*) AS count, ${sums}, count(*) FILTER (WHERE ${prompt} > 0) AS promptBearing,
        count(*) FILTER (WHERE r.dated IS NULL AND (u.price_kind='unpriced' OR u.price_usd IS NULL)) AS unpriced,
        sum(CASE WHEN r.dated IS NOT NULL THEN r.usd WHEN u.price_kind='reported' THEN u.price_usd END) AS reported,
        sum(u.price_usd) FILTER (WHERE r.dated IS NULL AND u.price_kind='channel-estimate') AS channelEstimate,
        sum(u.price_usd) FILTER (WHERE r.dated IS NULL AND u.price_kind='api-equivalent') AS apiEquivalent
      FROM ${observations} ${filterJoin} ${receipts} ${selection}
    `,
      )
      .get(...args)!;

    const sessionRanking: UsageOverview["sessionRanking"] = [];
    const otherSessions: UsageOverview["otherSessions"] = { count: 0, tokens: 0 };
    const unattributed: UsageOverview["unattributed"] = { tokens: 0, calls: 0, sources: {} };
    const sessionRows = db.prepare(`
      SELECT ${resolvedWorkspace} AS workspaceId,
        CASE WHEN ${resolvedWorkspace} IS NULL THEN u.source END AS missingSource,
        ${rankSums}
      FROM ${observations} ${uniqueWorkspaceJoin} ${selection}
      GROUP BY workspaceId, missingSource
      ORDER BY tokens DESC, workspaceId, missingSource
    `);
    for (const row of sessionRows.iterate(...args)) {
      if (row.workspaceId === null) {
        const calls = Number(row.calls);
        const tokens = Number(row.tokens);
        const source = String(row.missingSource) as UsageObservation["source"];
        unattributed.calls += calls;
        unattributed.tokens += tokens;
        const prev = unattributed.sources[source];
        unattributed.sources[source] = {
          calls: (prev?.calls ?? 0) + calls,
          tokens: (prev?.tokens ?? 0) + tokens,
        };
      } else if (sessionRanking.length < 6) {
        const workspaceId = String(row.workspaceId);
        const workspaceName = workspaceNames.get(workspaceId);
        sessionRanking.push({ workspaceId, workspaceName, ...rankTotals(row) });
      } else {
        otherSessions.count += 1;
        otherSessions.tokens += Number(row.tokens);
      }
    }

    // Fold model families in JS from SQL (bucket, model) aggregates to avoid per-row JS UDF calls
    // and compute both top-6 ranking and trend in one pass.
    const familyTotals = new Map<
      string | null,
      { model: string | null; tokens: number; calls: number; cacheRead: number; prompt: number }
    >();
    const buckets = new Map<
      number,
      {
        day: string;
        input: number;
        cacheRead: number;
        cacheWrite: number;
        output: number;
        familyTokens: Map<string | null, number>;
      }
    >();
    const grouped = db.prepare(`
      SELECT floor(u.timestamp / ${bucketMs}.0) * ${bucketMs} AS bucket,
        u.model AS model, count(*) AS calls, ${sums}
      FROM ${observations} ${filterJoin} ${selection}
      GROUP BY bucket, u.model
      ORDER BY bucket
    `);
    for (const row of grouped.iterate(...args)) {
      const start = Number(row.bucket);
      let bucket = buckets.get(start);
      if (!bucket) {
        const iso = new Date(start).toISOString();
        bucket = {
          day: q.granularity === "hour" ? iso.replace(".000Z", "Z") : iso.split("T")[0],
          input: 0,
          cacheRead: 0,
          cacheWrite: 0,
          output: 0,
          familyTokens: new Map(),
        };
        buckets.set(start, bucket);
      }
      const family = row.model === null ? null : modelFamily(String(row.model));
      const input = Number(row.input);
      const cacheRead = Number(row.cacheRead);
      const cacheWrite = Number(row.cacheWrite);
      const output = Number(row.output);
      const rowPrompt = input + cacheRead + cacheWrite;
      const tokens = rowPrompt + output;
      const calls = Number(row.calls);

      bucket.input += input;
      bucket.cacheRead += cacheRead;
      bucket.cacheWrite += cacheWrite;
      bucket.output += output;
      bucket.familyTokens.set(family, (bucket.familyTokens.get(family) ?? 0) + tokens);

      const rank = familyTotals.get(family);
      if (rank) {
        rank.tokens += tokens;
        rank.calls += calls;
        rank.cacheRead += cacheRead;
        rank.prompt += rowPrompt;
      } else {
        familyTotals.set(family, { model: family, tokens, calls, cacheRead, prompt: rowPrompt });
      }
    }

    const ranking = [...familyTotals.values()]
      .sort((a, b) => b.tokens - a.tokens || compareModelAsc(a.model, b.model))
      .slice(0, 6);
    const families = new Set(ranking.map(({ model }) => model));
    const trend: UsageOverview["trend"] = [];
    for (const b of buckets.values()) {
      const models: { model: string | null; tokens: number }[] = [];
      let other = 0;
      for (const [model, tokens] of b.familyTokens) {
        if (families.has(model)) models.push({ model, tokens });
        else other += tokens;
      }
      models.sort((a, b) => compareModelAsc(a.model, b.model));
      trend.push({
        day: b.day,
        input: b.input,
        cacheRead: b.cacheRead,
        cacheWrite: b.cacheWrite,
        output: b.output,
        prompt: b.input + b.cacheRead + b.cacheWrite,
        models,
        other,
      });
    }

    const amount = (key: string) => (totals[key] === null ? null : Number(totals[key]));
    return {
      count: Number(totals.count),
      input: Number(totals.input),
      cacheRead: Number(totals.cacheRead),
      cacheWrite: Number(totals.cacheWrite),
      output: Number(totals.output),
      promptBearing: Number(totals.promptBearing),
      unpriced: Number(totals.unpriced),
      costs: {
        reported: amount("reported"),
        "channel-estimate": amount("channelEstimate"),
        "api-equivalent": amount("apiEquivalent"),
      },
      trend,
      ranking,
      sessionRanking,
      otherSessions,
      unattributed,
      availableChannels: availableChannels(db),
    };
  });
}

const memoryRoleExpr =
  "CASE WHEN instr(u.session, ':') > 0 THEN substr(u.session, 1, instr(u.session, ':') - 1) ELSE u.session END";
const memoryRoleOrder = new Map<string, number>(
  MEMORY_USAGE_ROLES.map((role, index) => [role, index]),
);
const memoryRoleSqlList = MEMORY_USAGE_ROLES.map((role) => `'${role}'`).join(", ");

export function memoryUsageOverview(baseDir: string, q: MemoryUsageFilters): MemoryUsageOverview {
  validateWindow(q);
  const args: [number, number] = [q.until, q.since];
  const selection = `WHERE u.unit = 'memory' AND u.timestamp < ? AND u.timestamp >= ? AND u.source = 'memory' AND (${memoryRoleExpr}) IN (${memoryRoleSqlList})`;
  return withUsageSnapshot(baseDir, (db) => {
    const bucketMs = q.granularity === "hour" ? HOUR : DAY;
    const totalsRow = db
      .prepare(
        `
      SELECT count(*) AS calls, ${sums},
        count(*) FILTER (WHERE r.dated IS NULL AND (u.price_kind='unpriced' OR u.price_usd IS NULL)) AS unpriced,
        sum(CASE WHEN r.dated IS NOT NULL THEN r.usd WHEN u.price_kind='reported' THEN u.price_usd END) AS reported,
        sum(u.price_usd) FILTER (WHERE r.dated IS NULL AND u.price_kind='channel-estimate') AS channelEstimate,
        sum(u.price_usd) FILTER (WHERE r.dated IS NULL AND u.price_kind='api-equivalent') AS apiEquivalent
      FROM ${observations} ${receipts} ${selection}
    `,
      )
      .get(...args)!;

    const byRole: MemoryUsageByRole[] = [];
    const roleRows = db.prepare(`
      SELECT ${memoryRoleExpr} AS role,
        u.model AS model,
        NULLIF(u.channel, '') AS channel,
        count(*) AS calls,
        ${sums},
        sum(CASE WHEN r.dated IS NOT NULL THEN r.usd WHEN u.price_kind != 'unpriced' THEN u.price_usd END) AS usd,
        count(*) FILTER (WHERE r.dated IS NULL AND (u.price_kind='unpriced' OR u.price_usd IS NULL)) AS unpricedCalls
      FROM ${observations} ${receipts} ${selection}
      GROUP BY role, u.model, NULLIF(u.channel, '')
      ORDER BY (total(u.input) + total(u.cache_read) + total(u.cache_write) + total(u.output)) DESC,
        calls DESC, role ASC, u.model ASC, channel ASC
    `);
    for (const row of roleRows.iterate(...args)) {
      const role = String(row.role) as MemoryUsageRole;
      if (!memoryRoleOrder.has(role)) continue;
      byRole.push({
        role,
        model: row.model === null ? null : String(row.model),
        channel: row.channel === null ? null : String(row.channel),
        calls: Number(row.calls),
        input: Number(row.input),
        cacheRead: Number(row.cacheRead),
        cacheWrite: Number(row.cacheWrite),
        output: Number(row.output),
        usd: row.usd === null ? null : Number(row.usd),
        unpricedCalls: Number(row.unpricedCalls),
      });
    }

    const buckets = new Map<
      number,
      {
        day: string;
        input: number;
        cacheRead: number;
        cacheWrite: number;
        output: number;
        roleTokens: Map<MemoryUsageRole, number>;
      }
    >();
    const trendRows = db.prepare(`
      SELECT floor(u.timestamp / ${bucketMs}.0) * ${bucketMs} AS bucket,
        ${memoryRoleExpr} AS role,
        ${sums}
      FROM ${observations} ${selection}
      GROUP BY bucket, role
      ORDER BY bucket
    `);
    for (const row of trendRows.iterate(...args)) {
      const role = String(row.role) as MemoryUsageRole;
      if (!memoryRoleOrder.has(role)) continue;
      const start = Number(row.bucket);
      let bucket = buckets.get(start);
      if (!bucket) {
        const iso = new Date(start).toISOString();
        bucket = {
          day: q.granularity === "hour" ? iso.replace(".000Z", "Z") : iso.split("T")[0],
          input: 0,
          cacheRead: 0,
          cacheWrite: 0,
          output: 0,
          roleTokens: new Map(),
        };
        buckets.set(start, bucket);
      }
      const input = Number(row.input);
      const cacheRead = Number(row.cacheRead);
      const cacheWrite = Number(row.cacheWrite);
      const output = Number(row.output);
      const tokens = input + cacheRead + cacheWrite + output;
      bucket.input += input;
      bucket.cacheRead += cacheRead;
      bucket.cacheWrite += cacheWrite;
      bucket.output += output;
      if (tokens > 0) bucket.roleTokens.set(role, (bucket.roleTokens.get(role) ?? 0) + tokens);
    }

    const trend: MemoryUsageOverview["trend"] = [];
    for (const b of buckets.values()) {
      const roles = [...b.roleTokens.entries()]
        .sort(
          (a, bEntry) => (memoryRoleOrder.get(a[0]) ?? 99) - (memoryRoleOrder.get(bEntry[0]) ?? 99),
        )
        .map(([role, tokens]) => ({ role, tokens }));
      trend.push({
        day: b.day,
        input: b.input,
        cacheRead: b.cacheRead,
        cacheWrite: b.cacheWrite,
        output: b.output,
        roles,
      });
    }

    const amount = (key: string) => (totalsRow[key] === null ? null : Number(totalsRow[key]));
    return {
      totals: {
        calls: Number(totalsRow.calls),
        input: Number(totalsRow.input),
        cacheRead: Number(totalsRow.cacheRead),
        cacheWrite: Number(totalsRow.cacheWrite),
        output: Number(totalsRow.output),
        unpriced: Number(totalsRow.unpriced),
        costs: {
          reported: amount("reported"),
          "channel-estimate": amount("channelEstimate"),
          "api-equivalent": amount("apiEquivalent"),
        },
      },
      byRole,
      trend,
    };
  });
}
