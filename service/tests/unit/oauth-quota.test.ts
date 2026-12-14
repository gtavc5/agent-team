import * as fs from "node:fs";
import * as path from "node:path";
import { lock } from "proper-lockfile";
import { afterEach, expect, it, vi } from "vitest";
import { oauthAdapters, type OAuthQuotaContext } from "../../src/quota/oauth";
import { QuotaAdapterRegistry } from "../../src/quota/registry";
import { QUOTA_AUTO_REFRESH_INTERVAL } from "../../src/quota/schema";
import { PiOAuthCredentialStore } from "../../src/server/pi-oauth-auth";
import { testDirectory } from "./helpers/temp-directory";
import { deferred } from "./helpers/async";

const jwt = (account: string) =>
  `test.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: account } })).toString("base64url")}.synthetic`;
const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve));
function setup(impl?: (url: string, opts: RequestInit) => Promise<Response>, timeoutMs?: number) {
  const fetcher = impl
    ? vi.fn(impl)
    : vi.fn<(url: string, opts: RequestInit) => Promise<Response>>();
  vi.stubGlobal("fetch", fetcher);
  const ctx: OAuthQuotaContext = {
    hasOAuth: () => true,
    token: (id) => Promise.resolve(id === "openai-codex" ? jwt("account-a") : "synthetic"),
  };
  return { fetcher, r: new QuotaAdapterRegistry(oauthAdapters(), timeoutMs), ctx };
}
const openai = {
  user_id: "private",
  email: "private",
  rate_limit: {
    primary_window: { used_percent: 12, limit_window_seconds: 300 * 60, reset_at: 1900000000 },
    secondary_window: { used_percent: 67, limit_window_seconds: 604800 },
  },
};
const kimi = {
  usage: { limit: "100", remaining: "25" },
  usages: {
    limit_month_total: { used_ratio: 0.832, reset_time: "2027-01-01T08:30:00Z" },
    limit_month_code: { used_ratio: 0.59 },
    limit_5h: { used_ratio: 0.444 },
  },
  limits: [
    {
      window: { duration: 60, timeUnit: "TIME_UNIT_MINUTE" },
      detail: { limit: "100", remaining: "80" },
    },
    {
      window: { duration: 300, timeUnit: "TIME_UNIT_MINUTE" },
      detail: { limit: "100", remaining: "56" },
    },
  ],
};
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.useRealTimers();
});
it("does not join a previous login’s pending read", async () => {
  const first = deferred<Response>();
  const { fetcher, r, ctx } = setup((_url, opts) =>
    new Headers(opts.headers).get("chatgpt-account-id") === "account-a"
      ? first.promise
      : Promise.resolve(
          Response.json({
            rate_limit: { primary_window: { used_percent: 88, limit_window_seconds: 18000 } },
          }),
        ),
  );
  const a = r.read("openai-codex", ctx);
  await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
  ctx.token = () => Promise.resolve(jwt("account-b"));
  const b = r.read("openai-codex", ctx);
  expect((await b).groups[0].windows[0].usedPct).toBe(88);
  first.resolve(Response.json(openai));
  await a;
  expect((await r.read("openai-codex", ctx)).groups[0].windows[0].usedPct).toBe(88);
  expect(fetcher).toHaveBeenCalledTimes(2);
});
it("reads only the fixed OAuth usage endpoints, normalizes verified windows and strips account data", async () => {
  const { fetcher, r, ctx } = setup((url, opts) => {
    expect(opts.redirect).toBe("error");
    expect(opts.body).toBeUndefined();
    expect(opts.method ?? "GET").toBe("GET");
    const h = new Headers(opts.headers);
    if (url === "https://chatgpt.com/backend-api/wham/usage") {
      expect(h.get("chatgpt-account-id")).toBe("account-a");
      expect(h.get("authorization")).toBe(`Bearer ${jwt("account-a")}`);
      return Promise.resolve(Response.json(openai));
    }
    expect(url).toBe("https://api.kimi.com/coding/v1/usages");
    expect(h.get("authorization")).toBe("Bearer synthetic");
    return Promise.resolve(Response.json(kimi));
  });
  const [g, k] = await Promise.all(["openai-codex", "kimi-coding"].map((id) => r.read(id, ctx)));
  expect(g.groups).toEqual([
    {
      name: "Codex",
      windows: [
        { label: "5h", usedPct: 12, resetsAt: 1900000000000 },
        { label: "weekly", usedPct: 67 },
      ],
    },
  ]);
  expect(k.groups[0].windows).toEqual([
    { label: "5h", usedPct: 44 },
    { label: "monthly", usedPct: 83, resetsAt: Date.parse("2027-01-01T08:30:00Z") },
  ]);
  expect(JSON.stringify([g, k])).not.toMatch(/private|synthetic|account-a|Bearer/);
  expect(fetcher).toHaveBeenCalledTimes(2);
  fetcher.mockResolvedValueOnce(
    Response.json({
      usages: { limit_5h: { used_ratio: 0.1 }, limit_month_code: { used_ratio: 0.59 } },
    }),
  );
  expect((await r.read("kimi-coding", ctx, undefined, { force: true })).groups[0].windows).toEqual([
    { label: "5h", usedPct: 10 },
    { label: "monthly", usedPct: 59 },
  ]);
});
it.each([
  [{ usages: { limit_5h: { used_ratio: 0.996 } } }, 99],
  [{ usages: { limit_5h: { used_ratio: 1 } } }, 100],
  [{ usage: { limit: 1000, used: 996 } }, 99],
  [{ usage: { limit: 1000, used: 1000 } }, 100],
])("does not round a non-zero Kimi remainder into exhaustion (%j)", async (usage, usedPct) => {
  const { fetcher, r, ctx } = setup();
  fetcher.mockResolvedValueOnce(Response.json(usage));
  expect((await r.read("kimi-coding", ctx)).groups[0].windows[0].usedPct).toBe(usedPct);
});

it("force bypasses a resolved same-login cache while forced in-flight reads still coalesce", async () => {
  vi.useFakeTimers();
  const { fetcher, r, ctx } = setup(() => Promise.resolve(Response.json(openai)));
  const id = "openai-codex";
  await r.read(id, ctx);
  expect(fetcher).toHaveBeenCalledTimes(1);

  await Promise.all([
    r.read(id, ctx, undefined, { force: true }),
    r.read(id, ctx, undefined, { force: true }),
  ]);
  expect(fetcher).toHaveBeenCalledTimes(2);
  await r.read(id, ctx);
  expect(fetcher).toHaveBeenCalledTimes(2);

  await vi.advanceTimersByTimeAsync(QUOTA_AUTO_REFRESH_INTERVAL);
  await r.read(id, ctx);
  expect(fetcher).toHaveBeenCalledTimes(3);
});

it("isolates a failed vendor and never exposes endpoint errors", async () => {
  const { fetcher, r, ctx } = setup((url) =>
    Promise.resolve(
      url.includes("kimi.com")
        ? Response.json(kimi)
        : new Response("private error", { status: 403 }),
    ),
  );
  const results = await Promise.all(["openai-codex", "kimi-coding"].map((id) => r.read(id, ctx)));
  expect(results.map((r) => r.availability)).toEqual(["unavailable", "available"]);
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(JSON.stringify(results)).not.toContain("private");
});

it("cancels one OAuth reader without canceling the other same-login reader", async () => {
  const result = deferred<Response>();
  const { fetcher, r, ctx } = setup(() => result.promise);
  const callers = [new AbortController(), new AbortController()];
  const reads = callers.map(({ signal }) => r.read("kimi-coding", ctx, signal));
  await nextTurn();
  expect(fetcher).toHaveBeenCalledOnce();
  const transport = fetcher.mock.calls[0][1].signal;
  callers[0].abort();
  expect(await reads[0]).toMatchObject({ availability: "unavailable" });
  expect(transport?.aborted).toBe(false);
  result.resolve(Response.json(kimi));
  expect(await reads[1]).toMatchObject({ availability: "available" });
});

it("aborts an OAuth transport at its last caller’s deadline and ignores its late response", async () => {
  const deadline = new AbortController();
  const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
  const result = deferred<Response>();
  const { fetcher, r, ctx } = setup(() => result.promise, 5_000);
  const first = r.read("kimi-coding", ctx);
  await nextTurn();
  expect(fetcher).toHaveBeenCalledOnce();
  expect(timeout).toHaveBeenCalledWith(5_000);
  deadline.abort(new DOMException("Timed out", "TimeoutError"));
  expect(await first).toMatchObject({ availability: "unavailable", reason: "usage unavailable" });
  expect(fetcher.mock.calls[0][1].signal?.aborted).toBe(true);
  result.resolve(Response.json(kimi));
  await nextTurn();
  fetcher.mockResolvedValueOnce(Response.json(kimi));
  expect(await r.read("kimi-coding", ctx)).toMatchObject({ availability: "available" });
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it("does not fetch when cancellation arrives before the OAuth token resolves", async () => {
  const token = deferred<string>();
  const { fetcher, r, ctx: base } = setup();
  const ctx = { ...base, token: vi.fn(() => token.promise) };
  expect(await r.read("kimi-coding", { ...ctx, hasOAuth: () => false })).toMatchObject({
    reason: "not configured",
  });
  expect(ctx.token).not.toHaveBeenCalled();
  const caller = new AbortController();
  const read = r.read("kimi-coding", ctx, caller.signal);
  await nextTurn();
  expect(ctx.token).toHaveBeenCalledWith("kimi-coding", expect.any(AbortSignal));
  caller.abort();
  expect(await read).toMatchObject({ availability: "unavailable" });
  token.resolve("synthetic");
  await nextTurn();
  expect(fetcher).not.toHaveBeenCalled();
});

it("validates the shared quota snapshot contract before caching an OAuth sample", async () => {
  const invalid = { usages: { limit_5h: { used_ratio: 1.5 } } };
  const { fetcher, r, ctx } = setup();
  fetcher.mockResolvedValueOnce(Response.json(invalid)).mockResolvedValueOnce(Response.json(kimi));
  expect(await r.read("kimi-coding", ctx)).toMatchObject({
    availability: "unavailable",
    groups: [],
  });
  expect(await r.read("kimi-coding", ctx)).toMatchObject({ availability: "available" });
  expect(fetcher).toHaveBeenCalledTimes(2);
});

const expired = { type: "oauth", access: "old", refresh: "previous", expires: 0, extra: true };
const rotated = { access_token: "new", refresh_token: "next", expires_in: 3600 };

function credentialFiles() {
  const hostPiAgentDir = testDirectory("pi-oauth-");
  const piHomeDir = path.join(hostPiAgentDir, "controlled");
  fs.mkdirSync(piHomeDir);
  const file = path.join(hostPiAgentDir, "auth.json");
  const controlled = path.join(piHomeDir, "auth.json");
  const store = new PiOAuthCredentialStore({ piHomeDir, hostPiAgentDir });
  return { store, file, controlled };
}

it("reads current OAuth entries without POST or writes and falls back only for a missing controlled file", async () => {
  const { store, file, controlled } = credentialFiles();
  const { fetcher } = setup();
  const ctx = store.context();
  const id = "kimi-coding";
  expect(ctx.hasOAuth(id)).toBe(false);
  expect(fs.existsSync(file)).toBe(false);
  const valid = { ...expired, expires: Date.now() + 60_000 };
  const original = `\uFEFF${JSON.stringify({ [id]: valid, other: valid })}`;
  fs.writeFileSync(file, original);
  expect(ctx.hasOAuth(id)).toBe(true);
  expect(ctx.hasOAuth("other")).toBe(false);
  expect(await ctx.token(id)).toBe(valid.access);
  expect(fs.readFileSync(file, "utf8")).toBe(original);
  expect(fs.existsSync(controlled)).toBe(false);
  for (const entry of [
    { type: "api_key", key: "!false" },
    { ...valid, refresh: "" },
    { ...valid, expires: "0" },
  ]) {
    fs.writeFileSync(controlled, JSON.stringify({ [id]: entry }));
    expect(ctx.hasOAuth(id)).toBe(false);
    expect(await ctx.token(id)).toBeUndefined();
  }
  fs.writeFileSync(controlled, "{broken");
  expect(ctx.hasOAuth(id)).toBe(false);
  expect(fetcher).not.toHaveBeenCalled();
});

it("serializes both provider rotations in place through the controlled Pi auth link", async () => {
  const { store, file, controlled } = credentialFiles();
  const other = { type: "api_key", key: "!false" };
  fs.writeFileSync(
    file,
    JSON.stringify({ "kimi-coding": expired, "openai-codex": expired, other }),
  );
  const inode = fs.statSync(file).ino;
  // Windows may require elevated privileges for file symlinks.
  if (process.platform !== "win32") fs.symlinkSync(file, controlled);
  vi.stubEnv("KIMI_CODE_OAUTH_HOST", "https://kimi.invalid///");
  const access = jwt("new-account");
  const { fetcher } = setup((url, opts) => {
    expect(opts).toMatchObject({ method: "POST", redirect: "error" });
    const isKimi = url === "https://kimi.invalid/api/oauth/token";
    if (!isKimi) expect(url).toBe("https://auth.openai.com/oauth/token");
    expect(Object.fromEntries(opts.body as URLSearchParams)).toEqual({
      grant_type: "refresh_token",
      refresh_token: expired.refresh,
      client_id: isKimi ? "17e5f671-d194-4dfb-9706-5516cb48c098" : "app_EMoamEEZ73f0CkXaXp7hrann",
    });
    return Promise.resolve(Response.json(isKimi ? rotated : { ...rotated, access_token: access }));
  });
  const before = Date.now();
  const ctx = store.context();
  expect(
    await Promise.all([
      ctx.token("kimi-coding"),
      ctx.token("openai-codex"),
      ctx.token("kimi-coding"),
    ]),
  ).toEqual(["new", access, "new"]);
  expect(fetcher).toHaveBeenCalledTimes(2);
  if (process.platform !== "win32") expect(fs.lstatSync(controlled).isSymbolicLink()).toBe(true);
  expect(fs.statSync(file).ino).toBe(inode);
  const updated = { ...expired, refresh: "next", expires: expect.any(Number) as unknown };
  const saved = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, { expires: number }>;
  expect(saved).toEqual({
    "kimi-coding": { ...updated, access: "new" },
    "openai-codex": { ...updated, access, accountId: "new-account" },
    other,
  });
  for (const id of ["kimi-coding", "openai-codex"])
    expect(saved[id].expires).toBeGreaterThanOrEqual(before + 3_600_000);
});

it("re-reads the canonical file under Pi's lock and respects a winning refresh, logout or malformed edit", async () => {
  const { store, file, controlled } = credentialFiles();
  const { fetcher } = setup();
  const id = "kimi-coding";
  if (process.platform !== "win32") fs.symlinkSync(file, controlled);
  for (const replacement of [
    JSON.stringify({ [id]: { ...expired, access: "winner", expires: Date.now() + 60_000 } }),
    "{}",
    "{broken",
  ]) {
    fs.writeFileSync(file, JSON.stringify({ [id]: expired }));
    const release = await lock(file);
    const read = store.context().token(id);
    const check =
      replacement === "{broken"
        ? expect(read).rejects.toThrow()
        : expect(read).resolves.toBe(replacement === "{}" ? undefined : "winner");
    fs.writeFileSync(file, replacement);
    await release();
    await check;
    expect(fs.readFileSync(file, "utf8")).toBe(replacement);
  }
  expect(fetcher).not.toHaveBeenCalled();
});

it("cancels a lock wait but completes and persists an already started rotation", async () => {
  const { store, file } = credentialFiles();
  const id = "kimi-coding";
  fs.writeFileSync(file, JSON.stringify({ [id]: expired }));
  const response = deferred<Response>();
  const { fetcher } = setup(() => response.promise);
  const release = await lock(file);
  const waiting = new AbortController();
  const cancelled = store.getAccessToken(id, waiting.signal);
  waiting.abort();
  try {
    await expect(cancelled).rejects.toThrow();
    expect(fetcher).not.toHaveBeenCalled();
  } finally {
    await release();
  }
  const caller = new AbortController();
  const read = store.getAccessToken(id, caller.signal);
  await vi.waitFor(() => expect(fetcher).toHaveBeenCalledOnce());
  caller.abort();
  expect(store.inFlight).toBe(true);
  expect(fetcher.mock.calls[0][1].signal?.aborted).toBe(false);
  response.resolve(Response.json(rotated));
  await expect(read).rejects.toThrow();
  expect(store.inFlight).toBe(false);
  expect(await store.getAccessToken(id)).toBe("new");
  expect(fetcher).toHaveBeenCalledOnce();
});

it("leaves credentials untouched on rejection, invalid rotation or missing Codex account", async () => {
  const { store, file } = credentialFiles();
  const { fetcher } = setup();
  const original = JSON.stringify({ "kimi-coding": expired, "openai-codex": expired });
  fs.writeFileSync(file, original);
  fetcher
    .mockResolvedValueOnce(new Response("private error", { status: 401 }))
    .mockResolvedValueOnce(Response.json({ ...rotated, expires_in: 0 }))
    .mockResolvedValueOnce(Response.json({ ...rotated, access_token: jwt("") }));
  for (const id of ["kimi-coding", "kimi-coding", "openai-codex"]) {
    await expect(store.getAccessToken(id)).rejects.toThrow(/Pi OAuth refresh/);
    expect(fs.readFileSync(file, "utf8")).toBe(original);
  }
  expect(fetcher).toHaveBeenCalledTimes(3);
});
