import { afterEach, expect, it, vi } from "vitest";
import { oauthAdapters, type OAuthQuotaContext } from "../../src/quota/oauth";
import { QuotaAdapterRegistry } from "../../src/quota/registry";
import { QUOTA_AUTO_REFRESH_INTERVAL } from "../../src/quota/schema";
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
  expect(ctx.token).toHaveBeenCalledWith("kimi-coding");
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
