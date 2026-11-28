import { afterEach, expect, expectTypeOf, it, vi } from "vitest";
import { oauthAdapters, type OAuthQuotaContext } from "../../src/quota/oauth";
import { QuotaAdapterRegistry } from "../../src/quota/registry";
import { QUOTA_AUTO_REFRESH_INTERVAL, snapshotSchema } from "../../src/quota/schema";
import type { QuotaSnapshot } from "../../../shared/quota";
import { deferred } from "./helpers/async";

const jwt = (account: string) =>
  `test.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: account } })).toString("base64url")}.synthetic`;
const registry = (timeoutMs?: number) => new QuotaAdapterRegistry(oauthAdapters(), timeoutMs);
const context = (): OAuthQuotaContext => ({
  hasOAuth: () => true,
  token: (id) => Promise.resolve(id === "openai-codex" ? jwt("account-a") : "synthetic"),
});
const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve));
const openai = {
  user_id: "private",
  email: "private",
  rate_limit: {
    primary_window: { used_percent: 12, limit_window_seconds: 300 * 60, reset_at: 1900000000 },
    secondary_window: { used_percent: 67, limit_window_seconds: 604800 },
  },
};
const kimi = {
  usages: {
    limit_month_total: { used_ratio: 0.832, reset_time: "2027-01-01T08:30:00Z" },
    limit_month_code: { used_ratio: 0.59 },
    limit_5h: { used_ratio: 0.444 },
  },
  limits: [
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
it("does not read a token or make HTTP requests when OAuth is absent", async () => {
  const base = context();
  const token = vi.fn((id: string) => base.token(id));
  const fetcher = vi.fn();
  vi.stubGlobal("fetch", fetcher);
  const ctx = { hasOAuth: () => false, token };
  const r = registry();
  expect(r.configured("kimi-coding", ctx)).toBe(false);
  expect(await r.read("kimi-coding", ctx)).toMatchObject({ reason: "not configured" });
  expect(token).not.toHaveBeenCalled();
  expect(fetcher).not.toHaveBeenCalled();
});
it("does not join a previous login’s pending read", async () => {
  const ctx = context(),
    r = registry();
  let finish!: (r: Response) => void;
  const first = new Promise<Response>((resolve) => {
    finish = resolve;
  });
  const fetcher = vi.fn((_url: string, opts: RequestInit) =>
    new Headers(opts.headers).get("chatgpt-account-id") === "account-a"
      ? first
      : Promise.resolve(
          Response.json({
            rate_limit: { primary_window: { used_percent: 88, limit_window_seconds: 18000 } },
          }),
        ),
  );
  vi.stubGlobal("fetch", fetcher);
  const a = r.read("openai-codex", ctx);
  await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
  ctx.token = () => Promise.resolve(jwt("account-b"));
  const b = r.read("openai-codex", ctx);
  expect((await b).groups[0].windows[0].usedPct).toBe(88);
  finish(Response.json(openai));
  await a;
  expect((await r.read("openai-codex", ctx)).groups[0].windows[0].usedPct).toBe(88);
  expect(fetcher).toHaveBeenCalledTimes(2);
});
it("reads only the fixed OAuth usage endpoints, normalizes verified windows and strips account data", async () => {
  const fetcher = vi.fn((url: string, opts: RequestInit) => {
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
  vi.stubGlobal("fetch", fetcher);
  const r = registry();
  const ctx = context();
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
    { label: "monthly total", usedPct: 83, resetsAt: Date.parse("2027-01-01T08:30:00Z") },
    { label: "monthly code", usedPct: 59 },
  ]);
  expect(JSON.stringify([g, k])).not.toMatch(/private|synthetic|account-a|Bearer/);
  expect(fetcher).toHaveBeenCalledTimes(2);
});
it("coalesces live reads and reuses only same-login results within the TTL", async () => {
  vi.useFakeTimers();
  const fetcher = vi.fn(() => Promise.resolve(Response.json(openai)));
  vi.stubGlobal("fetch", fetcher);
  const r = registry(),
    ctx = context(),
    id = "openai-codex";
  await Promise.all([r.read(id, ctx), r.read(id, ctx)]);
  await r.read(id, ctx);
  expect(fetcher).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(QUOTA_AUTO_REFRESH_INTERVAL);
  await r.read(id, ctx);
  expect(fetcher).toHaveBeenCalledTimes(2);
  ctx.token = () => Promise.resolve(jwt("account-b"));
  await r.read(id, ctx);
  expect(fetcher).toHaveBeenCalledTimes(3);
});
it("force bypasses a resolved same-login cache while forced in-flight reads still coalesce", async () => {
  vi.useFakeTimers();
  const fetcher = vi.fn(() => Promise.resolve(Response.json(openai)));
  vi.stubGlobal("fetch", fetcher);
  const r = registry(),
    ctx = context(),
    id = "openai-codex";
  await r.read(id, ctx);
  expect(fetcher).toHaveBeenCalledTimes(1);

  await Promise.all([
    r.read(id, ctx, undefined, { force: true }),
    r.read(id, ctx, undefined, { force: true }),
  ]);
  expect(fetcher).toHaveBeenCalledTimes(2);
  await r.read(id, ctx);
  expect(fetcher).toHaveBeenCalledTimes(2);

  await r.read(id, ctx, undefined, { force: true });
  expect(fetcher).toHaveBeenCalledTimes(3);
});

it("isolates a failed vendor and never exposes endpoint errors", async () => {
  const fetcher = vi.fn((url: string) =>
    Promise.resolve(
      url.includes("kimi.com")
        ? Response.json(kimi)
        : new Response("private error", { status: 403 }),
    ),
  );
  vi.stubGlobal("fetch", fetcher);
  const r = registry(),
    ctx = context();
  const results = await Promise.all(["openai-codex", "kimi-coding"].map((id) => r.read(id, ctx)));
  expect(results.map((r) => r.availability)).toEqual(["unavailable", "available"]);
  ctx.token = () => Promise.resolve(undefined);
  expect(await r.read("kimi-coding", ctx)).toMatchObject({
    availability: "unavailable",
    groups: [],
  });
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(JSON.stringify(results)).not.toContain("private");
});

it.each([0, 1])(
  "cancels OAuth reader %d without canceling the other same-login reader",
  async (abortIndex) => {
    const result = deferred<Response>();
    const fetcher = vi.fn((_url: string, _opts: RequestInit) => result.promise);
    vi.stubGlobal("fetch", fetcher);
    const r = registry();
    const ctx = context();
    const callers = [new AbortController(), new AbortController()];
    const reads = callers.map(({ signal }) => r.read("kimi-coding", ctx, signal));
    await nextTurn();
    expect(fetcher).toHaveBeenCalledOnce();
    const transport = fetcher.mock.calls[0][1].signal;
    callers[abortIndex].abort();
    expect(await reads[abortIndex]).toMatchObject({ availability: "unavailable" });
    expect(transport?.aborted).toBe(false);
    result.resolve(Response.json(kimi));
    expect(await reads[1 - abortIndex]).toMatchObject({ availability: "available" });
  },
);

it("aborts an OAuth transport at its last caller’s deadline and ignores its late response", async () => {
  const deadline = new AbortController();
  const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
  const result = deferred<Response>();
  const fetcher = vi.fn((_url: string, _opts: RequestInit) => result.promise);
  vi.stubGlobal("fetch", fetcher);
  const r = registry(5_000);
  const ctx = context();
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
  const ctx = { ...context(), token: vi.fn(() => token.promise) };
  const fetcher = vi.fn();
  vi.stubGlobal("fetch", fetcher);
  const caller = new AbortController();
  const read = registry().read("kimi-coding", ctx, caller.signal);
  await nextTurn();
  expect(ctx.token).toHaveBeenCalledWith("kimi-coding");
  caller.abort();
  expect(await read).toMatchObject({ availability: "unavailable" });
  token.resolve("synthetic");
  await nextTurn();
  expect(fetcher).not.toHaveBeenCalled();
});

it("validates the shared quota snapshot contract before caching an OAuth sample", async () => {
  expectTypeOf<ReturnType<typeof snapshotSchema.parse>>().toEqualTypeOf<QuotaSnapshot>();
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ usages: { limit_5h: { used_ratio: 1.5 } } }))
    .mockResolvedValueOnce(Response.json(kimi));
  vi.stubGlobal("fetch", fetcher);
  const r = registry();
  const ctx = context();
  expect(await r.read("kimi-coding", ctx)).toMatchObject({
    availability: "unavailable",
    groups: [],
  });
  expect(await r.read("kimi-coding", ctx)).toMatchObject({ availability: "available" });
  expect(fetcher).toHaveBeenCalledTimes(2);
});
