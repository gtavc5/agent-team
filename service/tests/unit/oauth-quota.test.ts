import * as fs from "node:fs";
import * as path from "node:path";
import { lock } from "proper-lockfile";
import { afterEach, expect, it, vi } from "vitest";
import { PiOAuthCredentialStore } from "../../src/server/pi-oauth-auth";
import { testDirectory } from "./helpers/temp-directory";
import { deferred } from "./helpers/async";

const jwt = (account: string) =>
  `test.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: account } })).toString("base64url")}.synthetic`;

function setup(impl?: (url: string, opts: RequestInit) => Promise<Response>) {
  const fetcher = impl
    ? vi.fn(impl)
    : vi.fn<(url: string, opts: RequestInit) => Promise<Response>>();
  vi.stubGlobal("fetch", fetcher);
  return { fetcher };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.useRealTimers();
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
  if (process.platform !== "win32") fs.chmodSync(file, 0o644);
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
  if (process.platform !== "win32") {
    expect(fs.lstatSync(controlled).isSymbolicLink()).toBe(true);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.statSync(file).ino).not.toBe(inode);
  }
  expect(fs.readdirSync(path.dirname(file)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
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
