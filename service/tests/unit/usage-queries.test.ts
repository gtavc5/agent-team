import { testDirectory } from "./helpers/temp-directory";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { beforeEach, expect, it } from "vitest";
import type { UsageFilters, UsageObservation, UsageOverview } from "../../../shared/usage";
import { maintainUsageLedger, recordUsage, withLedger } from "../../src/usage/ledger";
import { readUsage, withCompetingWriter, writePricing } from "../usage-fixtures";
import { overview } from "../../src/usage/queries";
import { parseUsageRequest } from "../../src/usage/request";
import { saveIndex, saveWorkspace } from "../../src/workspace/state";

const DAY = 86_400_000;
const since = Date.UTC(2026, 3, 10);
const q: UsageFilters = { since, until: since + 2 * DAY };
const obs: UsageObservation & { channel: string } = {
  id: "response",
  source: "pi",
  sessionId: "session",
  turnId: "turn",
  unit: "inference",
  timestamp: since,
  model: "example",
  channel: "gateway",
  input: 3,
  cacheRead: 96,
  cacheWrite: 1,
  output: 10,
  price: { kind: "unpriced", usd: null },
};
type Bucket = UsageOverview["trend"][number];
const bucket = (
  day: string,
  models: Bucket["models"],
  totals: Partial<Omit<Bucket, "day" | "models">>,
) => ({
  day,
  models,
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  prompt: 0,
  other: 0,
  ...totals,
});
let dir: string;
beforeEach(() => {
  dir = testDirectory("yaat-usage-query-");
});

it("aggregates inference only, disjoint counts, and UTC trend buckets", () => {
  for (const fact of [
    obs,
    {
      ...obs,
      id: "next-day",
      timestamp: since + DAY,
      model: null,
      input: 0,
      cacheRead: 0,
      cacheWrite: 0,
    },
    { ...obs, id: "turn", unit: "turn" },
    { ...obs, id: "session", unit: "session" },
    { ...obs, id: "before", timestamp: since - 1 },
    { ...obs, id: "after", timestamp: q.until },
    { ...obs, id: "undated", timestamp: null },
  ] satisfies UsageObservation[])
    recordUsage(dir, fact);
  expect(overview(dir, q)).toEqual({
    count: 2,
    input: 3,
    cacheRead: 96,
    cacheWrite: 1,
    output: 20,
    promptBearing: 1,
    unpriced: 2,
    costs: { reported: null, "channel-estimate": null, "api-equivalent": null },
    availableChannels: ["gateway"],
    sessionRanking: [],
    otherSessions: { count: 0, tokens: 0 },
    unattributed: { tokens: 120, calls: 2, sources: { pi: { calls: 2, tokens: 120 } } },
    trend: [
      bucket("2026-04-10", [{ model: "example", tokens: 110 }], {
        input: 3,
        cacheRead: 96,
        cacheWrite: 1,
        output: 10,
        prompt: 100,
      }),
      bucket("2026-04-11", [{ model: null, tokens: 10 }], { output: 10 }),
    ],
    ranking: [
      { model: "example", tokens: 110, calls: 1, cacheRead: 96, prompt: 100 },
      { model: null, tokens: 10, calls: 1, cacheRead: 0, prompt: 0 },
    ],
  });
  expect(() => overview(dir, { ...q, until: q.since })).toThrow(RangeError);
  expect(() => overview(dir, { ...q, until: q.since + 90 * DAY + 1 })).toThrow(RangeError);
});

it("availableChannels includes undated inference facts while dated totals exclude them", () => {
  recordUsage(dir, obs);
  recordUsage(dir, {
    ...obs,
    id: "undated-chan-fact",
    channel: "undated-chan",
    timestamp: null,
    input: 999,
    output: 999,
  });
  const r = overview(dir, q);
  expect(r.availableChannels).toEqual(expect.arrayContaining(["gateway", "undated-chan"]));
  expect(r).toMatchObject({ count: 1, input: 3, cacheRead: 96, output: 10 });
});

it("includes legacy Codex inference rows in single and multi-channel overviews", () => {
  for (const fact of [
    { id: "legacy-null", source: "codex", channel: undefined },
    { id: "legacy-empty", source: "codex", channel: "" },
    { id: "native", source: "pi", channel: "openai-codex" },
    { id: "other", source: "pi", channel: undefined },
    { id: "named", source: "codex", channel: "another-channel" },
  ] as const) {
    recordUsage(dir, { ...obs, ...fact, model: fact.id, workspaceId: fact.id });
  }
  const single = overview(dir, { ...q, channel: "openai" });
  expect(single.count).toBe(2);
  expect(single.availableChannels).toEqual(["openai", "another-channel", "openai-codex"]);

  const { filters } = parseUsageRequest(
    new URLSearchParams({
      channels: "openai,openai-codex",
      until: String(q.until),
    }),
  );
  const both = overview(dir, filters);
  expect(both).toMatchObject({ count: 3, input: 9, output: 30 });
  expect(both.trend).toMatchObject([{ input: 9, output: 30 }]);
  expect(both.ranking.map((row) => row.model)).toEqual(["legacy-empty", "legacy-null", "native"]);
  expect(both.sessionRanking.map((row) => row.workspaceId)).toEqual([
    "legacy-empty",
    "legacy-null",
    "native",
  ]);
  expect(overview(dir, { ...filters, source: "pi" }).count).toBe(1);
});

it("returns only the top six models without dropping other models from token and cost totals", () => {
  for (let i = 1; i <= 20; i++)
    recordUsage(dir, {
      ...obs,
      id: `m${i}`,
      model: `model-${i}`,
      input: i,
      price:
        i === 1
          ? { kind: "reported", usd: 1 }
          : i === 2
            ? { kind: "channel-estimate", usd: 2 }
            : i === 3
              ? { kind: "api-equivalent", usd: 0.125 }
              : obs.price,
    });
  const r = overview(dir, q);
  expect(r.ranking.map((m) => m.model)).toEqual(
    Array.from({ length: 6 }, (_, i) => `model-${20 - i}`),
  );
  expect(r).toMatchObject({
    count: 20,
    input: 210,
    unpriced: 17,
    costs: { reported: 1, "channel-estimate": 2, "api-equivalent": 0.125 },
  });
});

it("reconciles ranked panel sessions with exact workspace totals, exact channels, and availableChannels", () => {
  const panel = {
    id: "panel",
    name: "Matching archive",
    project: "p",
    hostId: "h",
    cwd: dir,
    agents: [],
    createdAt: since,
    archivedAt: since,
  };
  saveWorkspace(dir, panel);
  saveIndex(dir, [panel.id]);
  const base = { ...obs, source: "codex", model: "example-high" } as const;
  for (const fact of [
    { ...base, workspaceId: "panel" },
    { ...base, id: "second", workspaceId: "panel" },
    { ...base, id: "prefix", sessionId: "session-prefix", workspaceId: "panel-other", output: 75 },
    { ...base, id: "before", workspaceId: "panel", timestamp: since - 1 },
    { ...base, id: "after", workspaceId: "panel", timestamp: q.until },
    { ...base, id: "other-unit", workspaceId: "panel", unit: "turn" },
    { ...base, id: "other-turn", workspaceId: "panel", turnId: "turn-next" },
    { ...base, id: "other-model", workspaceId: "panel", model: "unrelated" },
    { ...base, id: "other-channel", workspaceId: "panel", channel: "gateway-extra" },
    { ...base, id: "other-source", workspaceId: "panel", source: "pi" },
    { ...base, id: "other-session", workspaceId: "panel", sessionId: "foreign" },
  ] satisfies UsageObservation[])
    recordUsage(dir, fact);
  const scope = {
    ...q,
    source: base.source,
    workspace: "panel",
    session: "session",
    turn: base.turnId,
    model: "example",
    channel: base.channel,
  };
  const result = overview(dir, scope);
  expect(result.count).toBe(3);
  expect(result.sessionRanking).toEqual([
    {
      workspaceId: "panel",
      workspaceName: panel.name,
      tokens: 220,
      calls: 2,
      cacheRead: 192,
      prompt: 200,
    },
    { workspaceId: "panel-other", tokens: 175, calls: 1, cacheRead: 96, prompt: 100 },
  ]);
  for (const rank of result.sessionRanking) {
    const exact = overview(dir, { ...scope, workspaceId: rank.workspaceId });
    expect(rank).toMatchObject({
      calls: exact.count,
      tokens: exact.input + exact.cacheRead + exact.cacheWrite + exact.output,
      cacheRead: exact.cacheRead,
      prompt: exact.input + exact.cacheRead + exact.cacheWrite,
    });
  }
  expect(overview(dir, { ...scope, workspaceId: "PANEL" }).count).toBe(0);
  expect(overview(dir, { ...scope, workspace: "unrelated", workspaceId: "panel" }).count).toBe(0);
  recordUsage(dir, { ...base, id: "upper-channel", workspaceId: "panel", channel: "GATEWAY" });
  expect(overview(dir, scope).count).toBe(3);
  expect(overview(dir, { ...scope, channel: "GATEWAY" }).count).toBe(1);
  expect(overview(dir, { ...q, channel: "gate" }).count).toBe(0);
  for (const [channel, n] of [
    ["alpha", 2],
    ["beta", 3],
  ] as const)
    for (let i = 0; i < n; i++)
      recordUsage(dir, { ...obs, id: `${channel}-${i}`, channel, timestamp: since - 1 });
  recordUsage(dir, { ...obs, id: "empty-channel", channel: "", timestamp: since - 1 });
  recordUsage(dir, { ...obs, id: "long-channel", channel: "c".repeat(257), timestamp: since });
  recordUsage(dir, { ...obs, id: "ctrl-channel", channel: "bad\u0007chan", timestamp: since });
  recordUsage(dir, { ...obs, id: "undated-channel", channel: "undatedchan", timestamp: null });
  recordUsage(dir, { ...obs, id: "turn-channel", channel: "turnchan", unit: "turn" });
  const channels = ["gateway", "beta", "alpha", "GATEWAY", "gateway-extra", "undatedchan"];
  expect(overview(dir, scope).availableChannels).toEqual(channels);
  expect(overview(dir, { ...scope, channel: "alpha" }).availableChannels).toEqual(channels);
  for (const ch of channels) {
    const parsed = parseUsageRequest(new URLSearchParams({ channel: ch }));
    expect(parsed.filters.channel).toBe(ch);
  }
  expect(() => overview(dir, { ...scope, channel: "c".repeat(257) })).toThrow(RangeError);
  expect(() => overview(dir, { ...scope, channel: "bad\u0007chan" })).toThrow(RangeError);
  expect(() => overview(dir, { ...scope, channel: "" })).toThrow(RangeError);
});

it("reads only committed facts and prices until collector maintenance replays pending facts and receipts", () => {
  withLedger(dir, () => {});
  writePricing(dir, {
    schedules: [
      {
        channel: obs.channel,
        effective: "2026-04-01",
        input: 1,
        cacheRead: 1,
        cacheWrite: 1,
        output: 1,
      },
    ],
  });
  withCompetingWriter(dir, () => recordUsage(dir, { ...obs, workspaceId: "a" }));
  writePricing(dir, {});
  const scope = { ...q, workspace: "a" };
  expect(overview(dir, scope).count).toBe(0);
  maintainUsageLedger(dir);
  expect(overview(dir, scope).costs).toEqual({
    reported: null,
    "channel-estimate": 0.00011,
    "api-equivalent": null,
  });
  writePricing(dir, {
    receipts: [
      { source: obs.source, sessionId: obs.sessionId, id: obs.id, asOf: "2026-04-11", usd: 0 },
    ],
  });
  expect(overview(dir, scope).costs.reported).toBeNull();
  maintainUsageLedger(dir);
  expect(overview(dir, scope)).toMatchObject({
    count: 1,
    unpriced: 0,
    costs: { reported: 0, "channel-estimate": null },
  });
  writePricing(dir, {});
  expect(overview(dir, scope).costs.reported).toBe(0);
});

it("initializes fresh v4 ledgers with WAL, indexes queries, and rejects incompatible schemas", () => {
  const minimalFact: UsageObservation = {
    source: "pi",
    sessionId: "s-min",
    unit: "inference",
    id: "min-1",
    timestamp: since,
    model: "example",
    input: 10,
    cacheRead: 20,
    cacheWrite: 0,
    output: 5,
    price: { kind: "unpriced", usd: null },
  };
  const acpFact: UsageObservation = {
    ...obs,
    source: "acp",
    sessionId: "acp-s1",
    piSessionId: "pi-linked-1",
    id: "acp-1",
    channel: "antigravity-acp",
    toolCalls: [{ id: "tc-1", name: "read" }],
  };
  recordUsage(dir, minimalFact);
  recordUsage(dir, acpFact);
  writePricing(dir, {
    receipts: [{ source: "pi", sessionId: "s-min", id: "min-1", asOf: "2026-04-12", usd: 0.5 }],
    schedules: [
      {
        channel: "antigravity-acp",
        effective: "2026-04-01",
        input: 1,
        cacheRead: 1,
        cacheWrite: 1,
        output: 1,
      },
    ],
  });
  maintainUsageLedger(dir);
  maintainUsageLedger(dir);

  const rows = readUsage(dir);
  const minRow = rows.find((r) => r.id === "min-1")!;
  expect(minRow).toEqual({
    ...minimalFact,
    price: { kind: "reported", usd: 0.5, asOf: "2026-04-12" },
  });
  expect("channel" in minRow).toBe(false);
  expect("workspaceId" in minRow).toBe(false);
  expect("piSessionId" in minRow).toBe(false);
  expect("piMessageKey" in minRow).toBe(false);
  expect("turnId" in minRow).toBe(false);
  expect("toolCalls" in minRow).toBe(false);
  expect(rows.find((r) => r.id === "acp-1")).toEqual({
    ...acpFact,
    price: { kind: "channel-estimate", usd: 0.00011, asOf: "2026-04-01" },
  });

  withLedger(dir, (db) => {
    expect(db.prepare("PRAGMA user_version").get()?.user_version).toBe(4);
    expect(db.prepare("PRAGMA journal_mode").get()?.journal_mode).toBe("wal");
    const piPlan = db
      .prepare(
        "EXPLAIN QUERY PLAN SELECT id FROM observations WHERE pi_session_id = ? AND source = 'acp'",
      )
      .all("pi-linked-1");
    expect(String(piPlan[0].detail)).toContain("USING INDEX observations_pi_session");
    const chPlan = db
      .prepare(
        "EXPLAIN QUERY PLAN SELECT channel FROM observations WHERE unit = 'inference' AND channel IS NOT NULL AND channel != '' GROUP BY channel",
      )
      .all();
    expect(String(chPlan[0].detail)).toContain("USING COVERING INDEX observations_unit_channel");
    const unpricedPlan = db
      .prepare(
        "EXPLAIN QUERY PLAN SELECT rowid, timestamp, model, channel, input, cache_read, cache_write, output FROM observations WHERE price_kind = 'unpriced' AND timestamp IS NOT NULL AND channel IS NOT NULL",
      )
      .all();
    expect(String(unpricedPlan[0].detail)).toContain("USING INDEX observations_unpriced");
  });

  for (const [label, version, createTable] of [
    ["v0-table", 0, "CREATE TABLE observations (source TEXT, session TEXT, id TEXT, fact TEXT);"],
    ["v3", 3, "CREATE TABLE observations (source TEXT, session TEXT, id TEXT, fact TEXT);"],
    ["v5", 5, "CREATE TABLE observations (source TEXT, session TEXT, id TEXT);"],
  ] as const) {
    const badDir = testDirectory(`yaat-usage-${label}-`);
    const badStore = join(badDir, "state");
    mkdirSync(badStore);
    const badFile = join(badStore, "usage.sqlite");
    {
      using bad = new DatabaseSync(badFile);
      bad.exec(`${createTable} PRAGMA user_version=${version};`);
    }
    expect(() => withLedger(badDir, () => {})).toThrow(
      `Unsupported usage ledger schema version ${version} (expected 4)`,
    );
    // Live writes spool instead of throwing or altering an incompatible DB file.
    recordUsage(badDir, { ...obs, id: `spool-${label}` });
    using check = new DatabaseSync(badFile, { readOnly: true });
    expect(check.prepare("PRAGMA user_version").get()?.user_version).toBe(version);
    expect(check.prepare("PRAGMA journal_mode").get()?.journal_mode).toBe("delete");
  }

  // A competing write lock on a fresh ledger causes recordUsage to spool without corrupting init.
  const contendedDir = testDirectory("yaat-usage-fresh-lock-");
  const contendedState = join(contendedDir, "state");
  mkdirSync(contendedState);
  {
    using lock = new DatabaseSync(join(contendedState, "usage.sqlite"));
    lock.exec("BEGIN IMMEDIATE");
    recordUsage(contendedDir, { ...obs, id: "spooled-fresh" });
  }
  maintainUsageLedger(contendedDir);
  expect(
    withLedger(contendedDir, (db) => db.prepare("PRAGMA user_version").get()?.user_version),
  ).toBe(4);
  expect(readUsage(contendedDir).map((r) => r.id)).toEqual(["spooled-fresh"]);
});

it("floors epoch ms to UTC hours across midnight and merges effort variants before selecting the top six", () => {
  const hour = 3_600_000;
  const inputOnly = { ...obs, cacheRead: 0, cacheWrite: 0, output: 0 };
  const models = [
    "family-minimal",
    "family-LOW",
    "family-medium",
    "family-HIGH",
    "family-xhigh",
    "family-max",
    "family",
  ];
  for (const [i, model] of models.entries()) {
    recordUsage(dir, {
      ...inputOnly,
      model,
      id: model,
      timestamp: since + (i === 0 ? DAY - 1 : DAY),
      input: 2,
    });
  }
  for (const [i, model] of ["family-highspeed", "v1", "v2", "v3", null, "v4", "v5"].entries()) {
    recordUsage(dir, {
      ...inputOnly,
      model,
      id: `extra${i}`,
      timestamp: since + DAY + hour - 1,
      input: 10 - i,
    });
  }
  const result = overview(dir, { ...q, granularity: "hour" });
  expect(result.ranking).toEqual([
    { model: "family", tokens: 14, calls: 7, cacheRead: 0, prompt: 14 },
    { model: "family-highspeed", tokens: 10, calls: 1, cacheRead: 0, prompt: 10 },
    { model: "v1", tokens: 9, calls: 1, cacheRead: 0, prompt: 9 },
    { model: "v2", tokens: 8, calls: 1, cacheRead: 0, prompt: 8 },
    { model: "v3", tokens: 7, calls: 1, cacheRead: 0, prompt: 7 },
    { model: null, tokens: 6, calls: 1, cacheRead: 0, prompt: 6 },
  ]);
  expect(result.trend).toEqual([
    bucket("2026-04-10T23:00:00Z", [{ model: "family", tokens: 2 }], { prompt: 2, input: 2 }),
    bucket(
      "2026-04-11T00:00:00Z",
      [
        { model: null, tokens: 6 },
        { model: "family", tokens: 12 },
        { model: "family-highspeed", tokens: 10 },
        { model: "v1", tokens: 9 },
        { model: "v2", tokens: 8 },
        { model: "v3", tokens: 7 },
      ],
      { prompt: 61, input: 61, other: 9 },
    ),
  ]);
  recordUsage(dir, { ...obs, id: "previous-epoch", timestamp: -1 });
  expect(overview(dir, { since: -hour, until: 1, granularity: "hour" }).trend[0]?.day).toBe(
    "1969-12-31T23:00:00Z",
  );
  // UTF-8 byte order (SQLite BINARY): U+FF21 ('Ａ', 0xEF) sorts before U+20000 ('𠀀', 0xF0).
  const uniDir = testDirectory("yaat-usage-utf8-");
  for (const [i, model] of ["a1", "a2", "a3", "a4", "a5"].entries()) {
    recordUsage(uniDir, { ...inputOnly, id: `u${i}`, model, input: 100 });
  }
  recordUsage(uniDir, { ...inputOnly, id: "u-supp", model: "𠀀", input: 50 });
  recordUsage(uniDir, { ...inputOnly, id: "u-bmp", model: "Ａ", input: 50 });
  const uni = overview(uniDir, q);
  expect(uni.ranking.map((r) => r.model)).toEqual(["a1", "a2", "a3", "a4", "a5", "Ａ"]);
  expect(uni.trend[0]?.models.map((m) => m.model)).toEqual(["a1", "a2", "a3", "a4", "a5", "Ａ"]);
  expect(uni.trend[0]?.other).toBe(50);
});

it("matches literal substrings in model, session and workspace without guessing workspaces", () => {
  const active = {
    id: "ws-active",
    name: "Café %_ Active",
    project: "p",
    hostId: "h",
    cwd: dir,
    agents: [],
    createdAt: since,
  };
  const archived = { ...active, id: "ws-old", name: "Prior %_ Work", archivedAt: since };
  saveWorkspace(dir, active);
  saveWorkspace(dir, archived);
  saveIndex(dir, [active.id, archived.id]);
  const first = {
    ...obs,
    model: "Prefix%_Model",
    channel: "EDGE_%West",
    sessionId: "native-SESSION",
    piSessionId: "Parent-ABC",
    workspaceId: archived.id,
  };
  const next = {
    ...first,
    id: "different",
    model: "PrefixXXModel",
    sessionId: "another",
    workspaceId: active.id,
  };
  const own = { ...first, id: "own" };
  recordUsage(dir, first);
  recordUsage(dir, own);
  recordUsage(dir, next);
  const scope = {
    ...q,
    model: "%_mOD",
    channel: "EDGE_%West",
    session: "ve-sess",
    workspace: "OR %_ WO",
  };
  expect(overview(dir, scope).count).toBe(2);
  expect(overview(dir, { ...scope, channel: "e_%w" }).count).toBe(0);
  expect(overview(dir, { ...scope, channel: "edge_%west" }).count).toBe(0);
  expect(overview(dir, { ...q, workspace: "CAFÉ %_" }).count).toBe(1);
  expect(overview(dir, { ...q, workspace: "WS-OL" }).count).toBe(2);
  expect(overview(dir, { ...scope, workspace: "%_no" }).count).toBe(0);
  expect(overview(dir, { ...scope, turn: "TURN" }).count).toBe(0);
  expect(overview(dir, { ...scope, turn: "ur" }).count).toBe(0);
  expect(overview(dir, { ...scope, turn: "turn" }).count).toBe(2);
});

it("splits top-6 workspaces, attributed tail, and unattributed source usage without double-counting sources", () => {
  expect(overview(dir, q)).toMatchObject({
    sessionRanking: [],
    otherSessions: { count: 0, tokens: 0 },
    unattributed: { tokens: 0, calls: 0, sources: {} },
  });

  // 8 attributed workspaces: ws-1 spans pi, codex, and acp; ws-7 spans pi and codex.
  const wsTotals = [
    {
      id: "ws-1",
      parts: [
        ["pi", 40],
        ["codex", 30],
        ["acp", 30],
      ] as const,
    },
    { id: "ws-2", parts: [["codex", 90]] as const },
    { id: "ws-3", parts: [["pi", 80]] as const },
    { id: "ws-4", parts: [["acp", 70]] as const },
    { id: "ws-5", parts: [["pi", 60]] as const },
    { id: "ws-6", parts: [["codex", 50]] as const },
    {
      id: "ws-7",
      parts: [
        ["pi", 25],
        ["codex", 15],
      ] as const,
    },
    { id: "ws-8", parts: [["acp", 10]] as const },
  ];
  for (const { id, parts } of wsTotals) {
    for (const [index, [source, input]] of parts.entries()) {
      recordUsage(dir, {
        ...obs,
        id: `${id}-${source}-${index}`,
        source,
        sessionId: `${id}-sess-${index}`,
        workspaceId: id,
        input,
        cacheRead: 0,
        cacheWrite: 0,
        output: 0,
      });
    }
  }

  // Unique native binding attributes to ws-2; ambiguous binding is unattributed; explicit overrides ambiguity.
  recordUsage(dir, {
    ...obs,
    id: "explicit-over-ambig",
    source: "pi",
    sessionId: "sess-explicit-ambig",
    workspaceId: "ws-1",
    input: 5,
    cacheRead: 0,
    cacheWrite: 0,
    output: 0,
  });
  withLedger(dir, (db) => {
    const bind = db.prepare(
      "INSERT OR IGNORE INTO usage_workspace(source,session,workspace) VALUES(?,?,?)",
    );
    bind.run("pi", "sess-explicit-ambig", "ws-3");
    bind.run("codex", "sess-unique", "ws-2");
    bind.run("codex", "sess-ambig", "ws-1");
    bind.run("codex", "sess-ambig", "ws-2");
  });
  for (const fact of [
    { id: "native-unique", source: "codex", sessionId: "sess-unique", input: 5 },
    { id: "native-ambig", source: "codex", sessionId: "sess-ambig", input: 150 },
    { id: "missing-pi", source: "pi", sessionId: "sess-missing-pi", input: 200 },
    { id: "zero-acp", source: "acp", sessionId: "sess-zero-acp", input: 0 },
  ] as const) {
    recordUsage(dir, {
      ...obs,
      ...fact,
      workspaceId: undefined,
      cacheRead: 0,
      cacheWrite: 0,
      output: 0,
    });
  }

  const result = overview(dir, q);
  expect(result.sessionRanking.map((r) => [r.workspaceId, r.tokens, r.calls])).toEqual([
    ["ws-1", 105, 4],
    ["ws-2", 95, 2],
    ["ws-3", 80, 1],
    ["ws-4", 70, 1],
    ["ws-5", 60, 1],
    ["ws-6", 50, 1],
  ]);
  expect(result.otherSessions).toEqual({ count: 2, tokens: 50 });
  expect(result.unattributed).toEqual({
    tokens: 350,
    calls: 3,
    sources: {
      pi: { calls: 1, tokens: 200 },
      codex: { calls: 1, tokens: 150 },
      acp: { calls: 1, tokens: 0 },
    },
  });

  const top6Tokens = result.sessionRanking.reduce((sum, r) => sum + r.tokens, 0);
  const totalTokens = result.input + result.cacheRead + result.cacheWrite + result.output;
  expect(top6Tokens + result.otherSessions.tokens + result.unattributed.tokens).toBe(totalTokens);
});
