import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { testDirectory } from "./helpers/temp-directory";
import { execFileSync } from "child_process";
import * as crypto from "crypto";
import * as fs from "fs";
import * as http from "http";
import * as os from "os";
import * as path from "path";
import * as zlib from "zlib";
import { Auth } from "../../src/server/auth";
import { HttpHandler } from "../../src/server/http";
import { setContextWorkerTestConfig } from "../../src/usage/context-service";
import { insertObservation, withLedger } from "../../src/usage/ledger";
import { validatePiAttachments } from "../../src/session/pi-storage";
import { saveIndex, saveWorkspace } from "../../src/workspace/state";
import type { WorkspaceState } from "../../src/workspace/types";
import { resolveFilePath } from "../../src/repo/files";
import { lsofBinary } from "../lsof";
import {
  closeLoopback,
  listenOnLoopback,
  loginForm,
  sessionCookie,
} from "./helpers/http-test-scenarios";
import { loopbackRequest, type RequestOptions } from "./helpers/loopback-request";

let base: string;
let web: string;
let uploads: string;
let server: http.Server;
let port: number;
type Response = Awaited<ReturnType<typeof loopbackRequest>>;
const text = ({ body }: Response) => body.toString();
const json = <T = unknown>(res: Response): T => JSON.parse(text(res)) as T;
const read = (file: string) => fs.readFileSync(file, "utf8");
let authConfig: typeof AUTH | null;
let handler: HttpHandler;

const proxyHealth = {
  totalRequests: 4,
  activeH2Sessions: 1,
  lastPingRttMs: null,
  connectionReuseRate: 0.5,
  retryRecoveries: 1,
  circuitBreakerTrips: 0,
  perModel: { "test-model": 3 },
  errors: { timeout: 1 },
};

const AUTH = { username: "u", password: "p", session_secret: "s1", max_age_days: 1 };

const request = (pathname: string, opts?: RequestOptions) =>
  loopbackRequest(port, pathname, opts, false);

const sign = (secret: string, password: string, payload: string) => {
  const key = crypto.createHmac("sha256", secret).update(password).digest();
  return crypto.createHmac("sha256", key).update(payload).digest("hex");
};

let sharedCookie: string;
const authenticated = (pathname: string, options: RequestOptions = {}) =>
  request(pathname, { ...options, headers: { Cookie: sharedCookie, ...options.headers } });
const avatarRequest = (pathname: string) =>
  request(pathname, { headers: { cookie: sharedCookie } });
const upload = (body: string | Buffer, headers?: RequestOptions["headers"]) =>
  authenticated("/upload", { method: "POST", headers, body });

beforeAll(async () => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), "agent-team-http-"));
  web = path.join(base, "web");
  uploads = path.join(base, "state", "uploads");
  fs.mkdirSync(path.join(web, "assets"), { recursive: true });
  fs.mkdirSync(uploads, { recursive: true });
  fs.writeFileSync(path.join(web, "index.html"), "<html><head></head><body>app</body></html>");
  fs.writeFileSync(path.join(web, "manifest.webmanifest"), '{"name":"YAAT"}');
  fs.writeFileSync(path.join(web, "assets", "app.js"), "console.log('a');".repeat(200));
  fs.writeFileSync(path.join(web, "logo.png"), "png-bytes");
  authConfig = { ...AUTH };
  const auth = new Auth(() => authConfig);
  handler = new HttpHandler({
    auth,
    webDir: web,
    uploadsDir: uploads,
    baseDir: base,
    cwdOf: (id) => (id === "ws-ctx" ? base : undefined),
    diagnostics: () => ({
      facts: { pi: { value: "/test/pi", source: "instance pin" } },
      issues: [],
      ccpaProxy: proxyHealth,
    }),
  });
  server = http.createServer((req, res) => handler.handle(req, res));
  port = await listenOnLoopback(server);
  const login = await request("/login", loginForm);
  expect(login.status).toBe(302);
  expect(login.headers.location).toBe("./");
  sharedCookie = sessionCookie(login.headers);
});

afterAll(async () => {
  await closeLoopback(server);
  fs.rmSync(base, { recursive: true, force: true });
});

describe("session cookies", () => {
  it("accept a fresh login and reject tampered, expired, malformed and re-keyed cookies", async () => {
    expect((await authenticated("/")).status).toBe(200);

    const value = sharedCookie.slice("agent_team_session=".length);
    const [user, expires, sig] = value.split(":");
    const flipped = sig.slice(0, -1) + (sig.endsWith("0") ? "1" : "0");
    const past = String(Date.now() - 1000);
    const bad = [
      `${user}:${expires}:${flipped}`,
      `${user}:${past}:${sign("s1", "p", `${user}:${past}`)}`,
      `${user}:${expires}`,
      `${user}:soon:${sign("s1", "p", `${user}:soon`)}`,
      `${user}:${expires}abc:${sign("s1", "p", `${user}:${expires}abc`)}`,
      `${user}:${expires}:${sig.slice(0, 10)}`,
      `admin:${expires}:${sig}`,
      `admin:${expires}:${sign("s1", "p", `admin:${expires}`)}`,
    ];
    for (const v of bad) {
      const res = await request("/", { headers: { Cookie: `agent_team_session=${v}` } });
      expect(res.status, v).toBe(302);
      expect(res.headers.location).toBe("login");
    }
    // Among other cookies, with spaces around it.
    expect(
      (await request("/", { headers: { Cookie: `a=b;  ${sharedCookie} ; c=d` } })).status,
    ).toBe(200);

    // config.toml hot-reloads: changing secret, password, or username signs out every session.
    for (const next of [
      { ...AUTH, session_secret: "s2" },
      { ...AUTH, password: "p2" },
      { ...AUTH, username: "u2" },
    ]) {
      authConfig = next;
      expect((await authenticated("/")).status).toBe(302);
    }
    authConfig = { ...AUTH };
  });

  it("sets Secure on login cookies only when the request arrived over HTTPS", async () => {
    const plain = await request("/login", loginForm);
    expect(plain.headers["set-cookie"]?.[0]).not.toMatch(/;\s*Secure\b/i);

    for (const proto of ["https", "https, http", "HTTPS"]) {
      const res = await request("/login", {
        ...loginForm,
        headers: { ...loginForm.headers, "X-Forwarded-Proto": proto },
      });
      expect(res.headers["set-cookie"]?.[0], proto).toMatch(/;\s*Secure\b/);
    }
    const downgraded = await request("/login", {
      ...loginForm,
      headers: { ...loginForm.headers, "X-Forwarded-Proto": "http, https" },
    });
    expect(downgraded.headers["set-cookie"]?.[0]).not.toMatch(/;\s*Secure\b/i);
  });

  it("enforces same-origin provenance on login and unsafe routes without breaking non-browser clients", async () => {
    expect(
      (
        await request("/login", {
          ...loginForm,
          headers: { ...loginForm.headers, Origin: "https://other.example" },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await request("/login", {
          ...loginForm,
          headers: { ...loginForm.headers, "Sec-Fetch-Site": "cross-site" },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await request("/login", {
          ...loginForm,
          headers: {
            ...loginForm.headers,
            Origin: "https://panel.example",
            "Sec-Fetch-Site": "same-origin",
          },
        })
      ).status,
    ).toBe(302);
    const crossOriginHeaders: Record<string, string>[] = [
      { Origin: "https://other.example" },
      { Origin: "null" },
      { "Sec-Fetch-Site": "cross-site" },
      { "Sec-Fetch-Site": "same-site" },
    ];
    for (const headers of crossOriginHeaders) {
      expect((await upload("x", headers)).status, JSON.stringify(headers)).toBe(403);
    }
    expect((await upload("x", { Origin: `http://127.0.0.1:${port}` })).status).toBe(200);
    expect(
      (
        await upload("x", {
          Origin: "https://evil.example",
          "X-Forwarded-Host": "other.example",
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await upload("x", {
          Origin: "https://panel.example",
          "X-Forwarded-Host": "panel.example, internal",
        })
      ).status,
    ).toBe(200);
    expect(
      (await authenticated("/api/push/subscribe", { method: "POST", body: "{}" })).status,
    ).toBe(415);
    expect(
      (
        await authenticated("/api/push/subscribe", {
          method: "POST",
          headers: { "Content-Type": "application/json", "Content-Length": "9000" },
          body: "{}",
        })
      ).status,
    ).toBe(413);
    expect(
      handler.authorizeSocket({
        url: "/",
        headers: {
          cookie: sharedCookie,
          host: `127.0.0.1:${port}`,
          origin: "https://other.example",
        },
      } as http.IncomingMessage),
    ).toBe(false);
    expect(
      handler.authorizeSocket({
        url: "/",
        headers: {
          cookie: sharedCookie,
          host: `127.0.0.1:${port}`,
          "sec-fetch-site": "cross-site",
        },
      } as http.IncomingMessage),
    ).toBe(false);
    expect(
      handler.authorizeSocket({
        url: "/",
        headers: {
          cookie: sharedCookie,
          host: "127.0.0.1:9999",
          origin: "https://panel.example",
          "sec-fetch-site": "same-origin",
        },
      } as http.IncomingMessage),
    ).toBe(true);
  });

  it("rejects wrong credentials, unsupported login methods and oversized bodies", async () => {
    for (const body of [
      "username=u&password=x",
      "username=u&password=wrong-password",
      "username=u",
    ]) {
      const wrong = await request("/login", { ...loginForm, body });
      expect(wrong.status).toBe(200);
      expect(wrong.headers["set-cookie"]).toBeUndefined();
      expect(text(wrong)).toContain("用户名或密码错误");
    }
    authConfig = { ...AUTH, password: 123456 as unknown as string };
    try {
      const wrong = await request("/login", loginForm);
      expect(wrong.status).toBe(200);
      expect(text(wrong)).toContain("用户名或密码错误");
    } finally {
      authConfig = { ...AUTH };
    }
    expect(text(await request("/login"))).toContain('<form method="POST"');
    expect((await request("/login", { method: "PUT" })).status).toBe(405);
    const big = await request("/login", { ...loginForm, body: "x".repeat(20_000) }).catch(() => ({
      status: 413,
    }));
    expect(big.status).toBe(413);
  });

  it("let everything through when auth is off", async () => {
    authConfig = null;
    try {
      expect((await request("/")).status).toBe(200);
      expect((await request("/login")).status).toBe(404);
    } finally {
      authConfig = { ...AUTH };
    }
  });
});

it.each([
  ["GET", "/api"],
  ["GET", "/api/file/raw?ws=w1&path=preview.png"],
  ["POST", "/upload"],
  ["POST", "/api/upload?filename=document.md"],
  ["POST", "/debug/snapshot"],
  ["GET", "/api/usage/overview"],
])("returns JSON rather than a login redirect for unauthenticated %s %s", async (method, route) => {
  const res = await request(route, { method });
  expect(res.status).toBe(401);
  expect(res.headers).toMatchObject({
    "cache-control": "no-store",
    "content-type": "application/json; charset=utf-8",
  });
  expect(res.headers).not.toHaveProperty("location");
  expect(json(res)).toEqual({ error: "Authentication required" });
});

it.each([
  ["/", "login"],
  ["/uploads/x.png", "../login"],
  ["/a/b/c", "../../login"],
  ["/nested/login", "../login"],
  ["/icons/..%2fsecret.jsonl", "../login"],
])("redirects %s in one hop, including under a proxy mount", async (route, location) => {
  const res = await request(route);
  expect(res.status).toBe(302);
  expect(res.headers.location).toBe(location);
  for (const prefix of ["", "/yaat"]) {
    const next = new URL(res.headers.location!, `https://example.test${prefix}${route}`);
    expect(next.pathname).toBe(`${prefix}/login`);
    expect((await request(next.pathname.slice(prefix.length))).status).toBe(200);
  }
});

it("returns a clean 400 for malformed percent-encoding", async () => {
  for (const route of ["/%E0%A4%A", "/avatars/%ZZ", "/%ZZ/../login"]) {
    const res = await request(route);
    expect(res.status).toBe(400);
    expect(text(res)).toBe("Bad Request");
    expect(text(res)).not.toContain("URIError");
    expect(text(res)).not.toContain("decodeURIComponent");
  }
});

it("serves a bounded usage overview and rejects invalid units", async () => {
  expect((await authenticated("/api/usage/overview?unit=inference")).status).toBe(400);
  const overview = await authenticated("/api/usage/overview");
  expect(overview.status).toBe(200);
  expect(overview.headers["cache-control"]).toBe("no-store");
  const body = json<Record<string, unknown>>(overview);
  expect(body).toMatchObject({
    count: 0,
    ranking: [],
    availableChannels: [],
    incompleteSources: 0,
  });
  expect(typeof body.sourcesPending).toBe("boolean");
  expect(typeof body.since).toBe("number");
  expect(typeof body.until).toBe("number");
  expect(body).not.toHaveProperty("observations");
});

it("serves read-only session context and lazy item bodies behind auth", async () => {
  expect((await request("/api/workspaces/ws-ctx/context")).status).toBe(401);
  expect((await authenticated("/api/workspaces/missing/context")).status).toBe(404);
  expect((await authenticated("/api/workspaces/ws-ctx/context?limit=0")).status).toBe(400);
  expect((await authenticated("/api/workspaces/ws-ctx/context/item")).status).toBe(400);

  const sessionId = "00000000-0000-4000-9000-222222222222";
  const sessionDir = path.join(base, "logs", "pi-sessions", "ws-ctx");
  const cacheDir = path.join(base, "cache", "workspaces");
  fs.mkdirSync(sessionDir, { recursive: true });
  fs.mkdirSync(cacheDir, { recursive: true });
  const sessionFile = path.join(sessionDir, `ctx_${sessionId}.jsonl`);
  fs.writeFileSync(
    sessionFile,
    [
      { type: "session", version: 3, id: sessionId, timestamp: "2026-05-22T10:00:00Z", cwd: base },
      {
        type: "message",
        id: "u1",
        parentId: null,
        timestamp: "2026-05-22T10:00:01Z",
        message: { role: "user", content: "hello context" },
      },
      {
        type: "message",
        id: "a1",
        parentId: "u1",
        timestamp: "2026-05-22T10:00:02Z",
        message: {
          role: "assistant",
          provider: "example",
          model: "gpt-6.2-sol",
          content: [{ type: "text", text: "hi back" }],
          usage: { input: 100, cacheRead: 200, cacheWrite: 0, output: 12 },
        },
      },
    ]
      .map((row) => JSON.stringify(row))
      .join("\n") + "\n",
  );
  fs.writeFileSync(
    path.join(base, "cache", "index.json"),
    JSON.stringify({ workspaceIds: ["ws-ctx"] }),
  );
  fs.writeFileSync(
    path.join(cacheDir, "ws-ctx.json"),
    JSON.stringify({
      id: "ws-ctx",
      name: "Context test",
      project: "yaat",
      hostId: "local",
      cwd: base,
      createdAt: 1,
      agents: [
        {
          id: "a-main",
          name: "Coder",
          model: "openai-codex/gpt-6.2-sol",
          avatar: "🤖",
          color: "#4285f4",
          isDefault: true,
          session: {
            sessionId,
            sessionFile,
            config: { cwd: base, backend: "pi", model: "openai-codex/gpt-6.2-sol" },
            usage: {
              input_tokens: 0,
              output_tokens: 0,
              cache_read_tokens: 0,
              cache_creation_tokens: 0,
              turns: 0,
              duration_ms: 0,
            },
          },
        },
      ],
    }),
  );

  setContextWorkerTestConfig({ allowInline: true });
  try {
    const res = await authenticated("/api/workspaces/ws-ctx/context");
    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(json<Record<string, unknown>>(res)).toMatchObject({
      status: "ok",
      sourceKind: "pi",
      selectedAgentId: "a-main",
    });
    const badQuery = await authenticated("/api/workspaces/ws-ctx/context?limit=0");
    expect(badQuery.status).toBe(400);
    expect(json<Record<string, unknown>>(badQuery)).toEqual({ error: "Invalid context query" });
    const outOfRange = await authenticated("/api/workspaces/ws-ctx/context?step=99&browserOnly=1");
    expect(outOfRange.status).toBe(400);
    expect(json<Record<string, unknown>>(outOfRange)).toEqual({
      error: "Step out of range",
      code: "step_out_of_range",
    });
    expect((await authenticated("/api/workspaces/ws-ctx/context?agentId=unknown")).status).toBe(
      404,
    );
    const item = await authenticated("/api/workspaces/ws-ctx/context/item?itemId=entry:u1");
    expect(item.status).toBe(200);
    expect(json<Record<string, unknown>>(item)).toMatchObject({
      itemId: "entry:u1",
      content: "hello context",
    });
    expect((await authenticated("/api/workspaces/ws-ctx/context/item?itemId=missing")).status).toBe(
      404,
    );
    const itemOor = await authenticated(
      "/api/workspaces/ws-ctx/context/item?itemId=entry:u1&step=2",
    );
    expect(itemOor.status).toBe(400);
    expect(json<Record<string, unknown>>(itemOor)).toEqual({
      error: "Step out of range",
      code: "step_out_of_range",
    });

    const acpPiSid = "00000000-0000-4000-9000-333333333333";
    withLedger(base, (db) => {
      insertObservation(
        db,
        {
          source: "acp",
          sessionId: acpPiSid,
          unit: "inference",
          id: "obs-acp-1",
          timestamp: 1000,
          input: 10,
          cacheRead: 5,
          cacheWrite: 0,
          output: 3,
          model: "antigravity-acp/m1",
          price: { kind: "unpriced", usd: null },
        },
        { schedules: [], receipts: [] },
      );
    });
    const wsWithAcp = JSON.parse(read(path.join(cacheDir, "ws-ctx.json"))) as WorkspaceState;
    wsWithAcp.agents.push({
      id: "a-acp",
      name: "ACP",
      model: "antigravity-acp/m1",
      avatar: "A",
      color: "#fff",
      isDefault: false,
      session: {
        sessionId: acpPiSid,
        sessionFile: null,
        config: { backend: "pi", cwd: base, model: "antigravity-acp/m1" },
        usage: {
          input_tokens: 0,
          output_tokens: 0,
          cache_read_tokens: 0,
          cache_creation_tokens: 0,
          turns: 0,
          duration_ms: 0,
        },
      },
    });
    saveWorkspace(base, wsWithAcp);
    const acpOk = await authenticated(
      "/api/workspaces/ws-ctx/context?agentId=a-acp&step=1&browserOnly=1",
    );
    expect(acpOk.status).toBe(200);
    expect(json<Record<string, unknown>>(acpOk)).toMatchObject({
      status: "fallback",
      sourceKind: "acp-usage-fallback",
    });
    const acpOor = await authenticated(
      "/api/workspaces/ws-ctx/context?agentId=a-acp&step=2&browserOnly=1",
    );
    expect(acpOor.status).toBe(400);
    expect(json<Record<string, unknown>>(acpOor)).toEqual({
      error: "Step out of range",
      code: "step_out_of_range",
    });
  } finally {
    setContextWorkerTestConfig(null);
  }
});

it("serves workspace session context and item routes only to authenticated known workspaces", async () => {
  const wsId = "ws-ctx";
  const sid = "ctx-http-session";
  const folder = path.join(base, "logs", "pi-sessions", wsId);
  fs.mkdirSync(folder, { recursive: true });
  const sessionFile = path.join(folder, "s.jsonl");
  const ts = "2026-01-01T00:00:00.000Z";
  const rows = [
    `{"type":"session","version":3,"id":"${sid}","timestamp":"${ts}","cwd":${JSON.stringify(base)}}`,
    `{"type":"message","id":"u1","parentId":null,"timestamp":"${ts}","message":{"role":"user","content":"hello","timestamp":1}}`,
    `{"type":"message","id":"a1","parentId":"u1","timestamp":"${ts}","message":{"role":"assistant","content":[{"type":"text","text":"hi"}],"api":"x","provider":"p","model":"m1","usage":{"input":100,"output":10,"cacheRead":0,"cacheWrite":0,"totalTokens":110,"cost":{"input":0,"output":0,"cacheRead":0,"cacheWrite":0,"total":0}},"stopReason":"stop","timestamp":2}}`,
  ];
  fs.writeFileSync(sessionFile, rows.join("\n") + "\n");
  const ws = JSON.parse(
    `{"id":"${wsId}","name":"Ctx","project":"p","hostId":"h","cwd":${JSON.stringify(base)},"createdAt":1,"agents":[{"id":"a1","name":"A","model":"m1","avatar":"A","color":"#fff","isDefault":true,"session":{"sessionId":"${sid}","sessionFile":${JSON.stringify(sessionFile)},"config":{"backend":"pi","cwd":${JSON.stringify(base)},"model":"m1"},"usage":{"input_tokens":0,"output_tokens":0,"cache_read_tokens":0,"cache_creation_tokens":0,"turns":0,"duration_ms":0}}}]}`,
  ) as WorkspaceState;
  saveWorkspace(base, ws);
  saveIndex(base, [wsId]);
  const original = handler;
  handler = new HttpHandler({
    auth: new Auth(() => authConfig),
    webDir: web,
    uploadsDir: uploads,
    baseDir: base,
    cwdOf: (id) => (id === wsId ? base : undefined),
  });
  setContextWorkerTestConfig({ allowInline: true });
  try {
    const ctx = `/api/workspaces/${wsId}/context`;
    expect((await request(ctx)).status).toBe(401);
    expect((await authenticated("/api/workspaces/nope/context")).status).toBe(404);
    for (const bad of [`${ctx}?limit=0`, `${ctx}?unknown=1`, `${ctx}/item`]) {
      expect((await authenticated(bad)).status, bad).toBe(400);
    }
    const res = await authenticated(ctx);
    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    const body = json<{ status: string; sourceKind: string; browser: unknown }>(res);
    expect(body).toMatchObject({ status: "ok", sourceKind: "pi" });
    expect(body.browser).not.toBeNull();
    expect(
      (await authenticated(`${ctx}/item?itemId=${encodeURIComponent("entry:u1")}`)).status,
    ).toBe(200);
    expect((await authenticated(`${ctx}/item?itemId=entry:nope`)).status).toBe(404);
  } finally {
    setContextWorkerTestConfig(null);
    handler = original;
  }
});

it("imports a newly arrived native fact only on an explicit usage refresh", async () => {
  const id = "00000000-0000-4000-9000-111111111112";
  const folder = path.join(base, "logs", "pi-sessions", "ws-audit");
  fs.mkdirSync(folder, { recursive: true });
  const timestamp = Date.UTC(2026, 4, 22, 13, 4);
  const until = timestamp + 3600000;
  const model = "refresh-proof-high";
  const header = { type: "session", version: 3, id };
  const message = {
    role: "assistant",
    provider: "example",
    model,
    responseId: "proof",
    timestamp,
    usage: { input: 1, output: 2, cacheWrite: 3, cacheRead: 4 },
  };
  const entry = { type: "message", id: "entry", message };
  fs.writeFileSync(
    path.join(folder, `sample_${id}.jsonl`),
    `${JSON.stringify(header)}\n${JSON.stringify(entry)}\n`,
  );
  const url = `/api/usage/overview?range=24h&until=${until}&model=PROOF`;
  expect(json(await authenticated(url))).toMatchObject({ count: 0 });
  const refresh = () => authenticated(url + "&refresh=1");
  for (const result of await Promise.all([refresh(), refresh()])) {
    expect(result.status).toBe(200);
    expect(json(result)).toMatchObject({
      count: 1,
      sourcesPending: false,
      ranking: [{ model: "refresh-proof", tokens: 10 }],
    });
  }
  expect(
    json(await authenticated(`/api/usage/overview?range=24h&until=${until}&session=111111111112`)),
  ).toMatchObject({ count: 1, ranking: [{ model: "refresh-proof" }] });
});

it("serves the same runtime facts in both formats only after authentication", async () => {
  for (const suffix of ["", "?format=text"]) {
    expect((await request(`/api/diagnostics${suffix}`)).status).toBe(401);
    const response = await authenticated(`/api/diagnostics${suffix}`);
    expect(response.headers["cache-control"]).toBe("no-store");
    if (suffix) {
      expect(text(response)).toContain("pi: /test/pi [instance pin]");
      expect(text(response)).toContain("ccpaProxy.totalRequests: 4");
      expect(text(response)).toContain('ccpaProxy.perModel: {"test-model":3}');
    } else
      expect(json(response)).toMatchObject({
        facts: { pi: { value: "/test/pi", source: "instance pin" } },
        issues: [],
        ccpaProxy: proxyHealth,
      });
  }
});

describe("static files", () => {
  const avatarPath = path.join("avatars", "face.svg");
  const local = () => path.join(base, "avatars");
  const avatar = (file: string) => avatarRequest(`/avatars/${file}`);
  beforeAll(() => {
    fs.mkdirSync(path.join(web, "avatars"));
    fs.mkdirSync(local());
    fs.writeFileSync(path.join(web, avatarPath), "bundled");
    fs.writeFileSync(path.join(web, "avatars", "absolute.png"), "absolute");
    fs.writeFileSync(path.join(base, avatarPath), "override");
    fs.symlinkSync(path.join(web, "index.html"), path.join(local(), "linked"));
    fs.mkdirSync(path.join(local(), "folder"));
  });

  it("confines local overrides on the host filesystem", async () => {
    const res = await avatar("face.svg");
    expect(text(res)).toBe("override");
    expect(res.headers).toMatchObject({
      "content-type": "image/svg+xml",
      "content-security-policy": "sandbox",
      "x-content-type-options": "nosniff",
      "cache-control": "private, no-cache",
    });
    expect(text(await avatar("absolute.png"))).toBe("absolute");
    for (const name of ["linked", "folder", "..%2findex.html", "../index.html"])
      expect((await avatar(name)).status).toBe(404);
  });
  it("revalidates avatars for GET and HEAD and serves same-size replacements", async () => {
    const file = path.join(local(), "cache.jpg");
    const url = "/avatars/cache.jpg";
    fs.writeFileSync(file, "first");
    const time = 1700000000.25;
    fs.utimesSync(file, time, time);
    const first = await authenticated(url);
    expect(first.status).toBe(200);
    expect(text(first)).toBe("first");
    const etag = first.headers.etag!;
    expect(etag).toMatch(/^W\/"[^"]+"$/);
    expect(first.headers["last-modified"]).toBeUndefined();
    const head = await authenticated(url, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.headers.etag).toBe(etag);
    expect(head.body).toHaveLength(0);

    const since = await authenticated(url, {
      headers: { "If-Modified-Since": new Date(time * 1000).toUTCString() },
    });
    expect(since.status).toBe(200);
    expect(text(since)).toBe("first");

    const validators: RequestOptions[] = [
      { headers: { "If-None-Match": etag } },
      { headers: { "If-None-Match": `"other", ${etag.slice(2)}` } },
      { headers: { "If-None-Match": "*" }, method: "HEAD" },
    ];
    for (const options of validators) {
      const cached = await authenticated(url, options);
      expect(cached.status).toBe(304);
      expect(cached.body).toHaveLength(0);
      expect(cached.headers).toMatchObject({
        etag,
        "cache-control": "private, no-cache",
        "content-security-policy": "sandbox",
        "x-content-type-options": "nosniff",
      });
    }

    fs.writeFileSync(file, "later");
    fs.utimesSync(file, time, time + 0.5);
    const changed = await authenticated(url, {
      headers: { "If-None-Match": etag },
    });
    expect(changed.status).toBe(200);
    expect(text(changed)).toBe("later");
    expect(changed.headers.etag).toBeDefined();
    expect(changed.headers.etag).not.toBe(etag);
  });

  it("serves absolute-form requests for bundled avatars", async () => {
    expect(text(await avatarRequest(`http://127.0.0.1:${port}/avatars/absolute.png`))).toBe(
      "absolute",
    );
  });

  it("refuses an avatar root linked to another directory", async () => {
    const temp = testDirectory("avatar-root-");
    fs.symlinkSync(
      web,
      path.join(temp, "avatars"),
      process.platform === "win32" ? "junction" : "dir",
    );
    const original = handler;
    handler = new HttpHandler({
      auth: new Auth(() => authConfig),
      webDir: web,
      uploadsDir: uploads,
      baseDir: temp,
    });
    try {
      expect((await avatar("logo.png")).status).toBe(404);
    } finally {
      handler = original;
    }
  });

  it("negotiates gzip and invalidates the cached encoding after a rebuild", async () => {
    const js = "/assets/app.js";
    const file = path.join(web, js);
    const gzip = { headers: { "Accept-Encoding": "br, gzip" } };
    const [packed, concurrent] = await Promise.all([
      authenticated(js, gzip),
      authenticated(js, gzip),
    ]);
    expect(concurrent.body).toEqual(packed.body);
    expect(packed.headers).toMatchObject({
      "content-encoding": "gzip",
      vary: "Accept-Encoding",
      "cache-control": "public, max-age=31536000, immutable",
    });
    expect(zlib.gunzipSync(packed.body).toString()).toBe(read(file));
    const plain = await authenticated(js);
    expect(plain.headers["content-encoding"]).toBeUndefined();
    expect(plain.headers.vary).toBe("Accept-Encoding");
    expect(text(plain)).toBe(read(file));
    expect((await authenticated("/logo.png", gzip)).headers["content-encoding"]).toBeUndefined();
    const rebuilt = "console.log('rebuilt');";
    fs.writeFileSync(file, rebuilt);
    const later = new Date(Date.now() + 5000);
    fs.utimesSync(file, later, later);
    expect(zlib.gunzipSync((await authenticated(js, gzip)).body).toString()).toBe(rebuilt);
  });

  it.each([
    ["GZip;q=0", 200, undefined],
    ["gzip;q=0, *;q=1", 200, undefined],
    ["br, *;q=0.5", 200, "gzip"],
    ["gzip;q=0.2, identity;q=0.7", 200, undefined],
    ["GZip; q=0.8, identity;q=0.2", 200, "gzip"],
    ["gzip;q=0, identity;q=0", 406, undefined],
    ["*;q=0, identity;q=1", 200, undefined],
  ] as const)("honors Accept-Encoding weights for %s", async (accept, status, encoding) => {
    for (const route of ["/", "/assets/app.js"]) {
      const res = await authenticated(route, { headers: { "Accept-Encoding": accept } });
      expect(res.status).toBe(status);
      expect(res.headers.vary).toBe("Accept-Encoding");
      expect(res.headers["content-encoding"]).toBe(encoding);
    }
  });

  it("serves content-hashed WASM with gzip and immutable caching", async () => {
    const pathname = "/assets/graphviz-CU9tYWJjLm5wbg.wasm";
    const bytes = Buffer.from([0, 97, 115, 109, 1, 0, 0, 0]);
    fs.writeFileSync(path.join(web, pathname), bytes);
    const response = await authenticated(pathname, { headers: { "Accept-Encoding": "gzip" } });
    expect(response.headers).toMatchObject({
      "content-type": "application/wasm",
      "content-encoding": "gzip",
      vary: "Accept-Encoding",
      "cache-control": "public, max-age=31536000, immutable",
    });
    expect(zlib.gunzipSync(response.body)).toEqual(bytes);
  });

  it("serves the SPA with no-cache, injected buildId (plain and gzip), and hashes its build without leaving the web root", async () => {
    const rawHtml = read(path.join(web, "index.html"));
    const expectedBuildId = crypto.createHash("sha1").update(rawHtml).digest("hex").slice(0, 12);
    expect(handler.buildId()).toBe(expectedBuildId);
    expect(handler.buildId()).toBe(expectedBuildId);

    const expectedMeta = `<meta name="yaat-build" content="${expectedBuildId}" />`;
    for (const route of ["/", "/index.html"]) {
      const plain = await authenticated(route);
      expect(plain.status).toBe(200);
      expect(plain.headers).toMatchObject({
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-cache",
        vary: "Accept-Encoding",
        "content-length": String(plain.body.length),
      });
      expect(plain.headers["content-encoding"]).toBeUndefined();
      expect(text(plain)).toContain(expectedMeta);
      expect(text(plain)).toContain("<body>app</body>");

      const packed = await authenticated(route, { headers: { "Accept-Encoding": "br, gzip" } });
      expect(packed.status).toBe(200);
      expect(packed.headers).toMatchObject({
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-cache",
        "content-encoding": "gzip",
        vary: "Accept-Encoding",
        "content-length": String(packed.body.length),
      });
      expect(zlib.gunzipSync(packed.body).toString("utf-8")).toBe(text(plain));
    }

    const manifest = await request("/manifest.webmanifest");
    expect(manifest.status).toBe(200);
    expect(manifest.headers["cache-control"]).toBe("no-cache");

    // Rebuilding index.html on disk refreshes both buildId() and the injected plain/gzip HTML.
    const indexPath = path.join(web, "index.html");
    const rebuiltHtml = "<html><head></head><body>app-v2</body></html>";
    const rebuiltBuildId = crypto.createHash("sha1").update(rebuiltHtml).digest("hex").slice(0, 12);
    const rebuiltMeta = `<meta name="yaat-build" content="${rebuiltBuildId}" />`;
    try {
      fs.writeFileSync(indexPath, rebuiltHtml);
      const later = new Date(Date.now() + 10_000);
      fs.utimesSync(indexPath, later, later);
      expect(handler.buildId()).toBe(rebuiltBuildId);
      const plainV2 = await authenticated("/");
      expect(text(plainV2)).toContain(rebuiltMeta);
      expect(text(plainV2)).toContain("<body>app-v2</body>");
      const packedV2 = await authenticated("/", { headers: { "Accept-Encoding": "gzip" } });
      expect(zlib.gunzipSync(packedV2.body).toString("utf-8")).toBe(text(plainV2));
    } finally {
      fs.writeFileSync(indexPath, rawHtml);
      const restored = new Date(Date.now() + 20_000);
      fs.utimesSync(indexPath, restored, restored);
    }

    expect((await authenticated("/nope.js")).status).toBe(404);
    fs.writeFileSync(path.join(base, "config.toml"), "secret");
    for (const p of ["/../config.toml", "/%2e%2e/config.toml", "/assets/..%2f..%2fconfig.toml"])
      expect(text(await authenticated(p)), p).not.toContain("secret");
  });
});

describe("uploads", () => {
  it("serves attachment names as sanitized metadata for the same uploaded bytes", async () => {
    const { url } = json<{ url: string }>(await upload("photo"));
    const inline = await authenticated("/" + url);
    expect(inline.headers["content-disposition"]).toBeUndefined();
    expect(inline.headers["cache-control"]).toContain("immutable");
    for (const [name, ascii, utf8] of [
      ["../dir\\..图\r\n'().png", "_'().png", "%E5%9B%BE%27%28%29.png"],
      ["../...", path.basename(url), path.basename(url)],
      [".. .", path.basename(url), path.basename(url)],
      ["p\u202eng.png", "png.png", "png.png"],
      [".gitignore", ".gitignore", ".gitignore"],
    ]) {
      const res = await authenticated(`/${url}?download=1&name=${encodeURIComponent(name)}`);
      expect(res.body).toEqual(inline.body);
      expect(res.headers["cache-control"]).toBe("no-store");
      expect(res.headers["content-disposition"]).toBe(
        `attachment; filename="${ascii}"; filename*=UTF-8''${utf8}`,
      );
    }
  });
  it.each([
    [undefined, "image.jpg"],
    ["../../escape.sh", "../../escape.sh"],
    ["bad.png%00evil", "bad.png\0evil"],
  ])("stores %s under a generated name and serves it only in a sandbox", async (filename, name) => {
    const res = await upload(
      "<script>alert(1)</script>",
      filename ? { "x-filename": filename } : {},
    );
    expect(res.status).toBe(200);
    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
    const image = json<{ url: string; name: string }>(res);
    expect(image.name).toBe(name);
    expect(image.url).toMatch(/^uploads\/\d+-[a-z0-9]+\.jpg$/);
    expect(fs.existsSync(path.join(base, "escape.sh"))).toBe(false);
    expect(read(path.join(uploads, path.basename(image.url)))).toBe("<script>alert(1)</script>");
    const back = await authenticated(`/${image.url}`);
    expect(back.headers).toMatchObject({
      "content-security-policy": "sandbox",
      "x-content-type-options": "nosniff",
    });
    expect(text(back)).toBe("<script>alert(1)</script>");
    expect((await request(`/${image.url}`)).status).toBe(302);
  });

  it.each([
    ["image/jpeg", "jpg", "image.png", "ffd8ffe000104a46494600010100000100010000ffd9"],
    ["image/png", "png", "屏幕截图.PNG", "89504e470d0a1a0a0000000d49484452"],
    ["image/webp", "webp", "100%.png", "52494646100000005745425056503820"],
    ["image/gif", "gif", "anim.png", "47494638396101000100"],
    ["Image/WebP; mode=example", "webp", "photo.png"],
    ["application/octet-stream", "png", "photo.PNG"],
    ["constructor", "jpg", "photo.unknown"],
  ] as const)("stores %s as %s without trusting the filename", async (mime, ext, name, hex?) => {
    const header = mime === "image/png" ? encodeURIComponent(name) : name;
    const res = await upload(hex ? Buffer.from(hex, "hex") : "unrecognized bytes", {
      "Content-Type": mime,
      "X-Filename": header,
    });
    expect(res.status).toBe(200);
    const image = json<{ url: string; name: string }>(res);
    expect(image.name).toBe(name);
    expect(image.url).toMatch(new RegExp(`^uploads/\\d+-[a-z0-9]+\\.${ext}$`));
    if (hex) {
      expect(() => validatePiAttachments(uploads, [path.basename(image.url)])).not.toThrow();
      expect((await authenticated(`/${image.url}`)).headers["content-type"]).toBe(mime);
    }
  });
});

describe("streamed attachments and debug snapshots", () => {
  const generalUpload = (name: string) => `/api/upload?filename=${encodeURIComponent(name)}`;
  const debugDir = () => path.join(base, "logs", "debug");

  it.each([
    ["../outside.HTML", ".html"],
    ["drawing.svg", ".svg"],
    ["movie.mp4", ".mp4"],
    ["other-route.png", ".png"],
    ["no-extension", ""],
    ["invalid.g%z", ""],
  ])("saves %s privately and only serves it as an attachment", async (name, ext) => {
    const bytes = Buffer.from("<html><script>ignored</script></html>");
    const uploaded = await authenticated(generalUpload(name), { method: "POST", body: bytes });
    expect(uploaded.status).toBe(200);
    const { url } = json<{ url: string }>(uploaded);
    const saved = path.join(uploads, path.basename(url));
    expect(path.isAbsolute(saved)).toBe(true);
    expect(path.dirname(saved)).toBe(uploads);
    expect(path.extname(saved)).toBe(ext);
    expect(url).toBe(`uploads/${path.basename(saved)}`);
    expect(fs.readFileSync(saved)).toEqual(bytes);
    if (process.platform !== "win32") expect(fs.statSync(saved).mode & 0o777).toBe(0o600);
    const download = await authenticated(`/${url}`);
    expect(download.headers).toMatchObject({
      "content-type": "application/octet-stream",
      "content-security-policy": "sandbox",
      "x-content-type-options": "nosniff",
      "cache-control": "no-store",
    });
    expect(download.headers["content-disposition"]).toMatch(/^attachment;/);
    expect(download.body).toEqual(bytes);
    if (ext === ".png") {
      const alias = url.replace("file-", "FILE-");
      const alternate = await authenticated(`/${alias}`);
      if (fs.existsSync(path.join(uploads, path.basename(alias)))) {
        expect(alternate.headers["content-type"]).toBe("application/octet-stream");
        expect(alternate.headers["content-disposition"]).toMatch(/^attachment;/);
      } else expect(alternate.status).toBe(404);
    }
    expect((await request(`/${url}`)).status).toBe(302);
  });

  it("stores simultaneous debug snapshots under distinct private paths", async () => {
    const bodies = ["one", "two", "three", "four"].map((label) => JSON.stringify({ label }));
    const snapshots = await Promise.all(
      bodies.map((body) => authenticated("/debug/snapshot", { method: "POST", body })),
    );
    const files = snapshots.map((res) => {
      expect(res.status).toBe(200);
      return path.join(base, json<{ path: string }>(res).path);
    });
    expect(new Set(files).size).toBe(bodies.length);
    for (const [i, file] of files.entries()) {
      expect(path.dirname(file)).toBe(debugDir());
      expect(read(file)).toBe(bodies[i]);
      if (process.platform !== "win32") expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    }
  });

  it("returns 413 for declared and streamed overflow and leaves the directories intact", async () => {
    fs.mkdirSync(debugDir(), { recursive: true });
    const logs = fs.readdirSync(debugDir()).sort();
    const files = fs.readdirSync(uploads).sort();
    const declared = await authenticated(generalUpload("too-big.zip"), {
      method: "POST",
      headers: { "Content-Length": String(50 * 1024 * 1024 + 1) },
    });
    expect(declared.status).toBe(413);
    const streamed = await authenticated("/debug/snapshot", {
      method: "POST",
      headers: { "Transfer-Encoding": "chunked" },
      body: Buffer.alloc(8 * 1024 * 1024 + 1),
    });
    expect(streamed.status).toBe(413);
    expect(fs.readdirSync(debugDir()).sort()).toEqual(logs);
    expect(fs.readdirSync(uploads).sort()).toEqual(files);
  });

  it("keeps an unfinished upload private and cleans it up on disconnect", async () => {
    const files = fs.readdirSync(uploads).sort();
    const request = http.request({
      host: "127.0.0.1",
      port,
      path: generalUpload("interrupted.zip"),
      method: "POST",
      headers: { Cookie: sharedCookie, "Content-Length": "1048576" },
      agent: false,
    });
    request.on("error", () => {});
    request.write(Buffer.alloc(1024));
    const stagingFiles = () => fs.readdirSync(uploads).filter((file) => !files.includes(file));
    try {
      await expect.poll(stagingFiles).toHaveLength(1);
      expect((await authenticated(`/uploads/${stagingFiles()[0]}`)).status).toBe(404);
    } finally {
      request.destroy();
    }
    await expect.poll(() => fs.readdirSync(uploads).sort()).toEqual(files);
  });
});

describe("file previews", () => {
  let dir: string;
  beforeAll(() => {
    dir = path.join(base, "preview");
    fs.mkdirSync(dir);
  });
  const previewPath = (route: string, p: string, literal = false) =>
    `/api/${route}?path=${encodeURIComponent(p)}${literal ? "&literal=1" : ""}`;
  const get = (route: string, p: string, literal = false) =>
    authenticated(previewPath(route, p, literal));

  it.skipIf(process.platform === "win32").each(["unreadable", "pipe"])(
    "rejects a %s raw preview without blocking",
    async (kind) => {
      const file = path.join(dir, kind === "pipe" ? "pipe" : "locked.png");
      if (kind === "pipe") execFileSync("mkfifo", [file]);
      else {
        fs.writeFileSync(file, "png");
        fs.chmodSync(file, 0o000);
      }
      const view = await get("file", file);
      expect(view.status).toBe(kind === "pipe" ? 400 : 200);
      if (kind === "pipe") expect(json(view)).toMatchObject({ error: "Not a regular file" });
      expect((await get("file/raw", file)).status).toBe(kind === "pipe" ? 400 : 403);
      expect((await authenticated("/")).status).toBe(200);
    },
  );

  it.skipIf(process.platform === "win32")(
    "close the file when a download is cancelled",
    async () => {
      const big = path.join(dir, "big.bin");
      fs.writeFileSync(big, Buffer.alloc(16 * 1024 * 1024));
      const openOnBig = () => {
        if (process.platform === "darwin") {
          const canonical = fs.realpathSync(big);
          return execFileSync(lsofBinary(), ["-p", String(process.pid)], { encoding: "utf8" })
            .split("\n")
            .filter((line) => line.endsWith(canonical)).length;
        }
        return fs.readdirSync("/proc/self/fd").filter((fd) => {
          try {
            return fs.readlinkSync(`/proc/self/fd/${fd}`) === big;
          } catch {
            return false;
          }
        }).length;
      };
      for (let i = 0; i < 3; i++) {
        await new Promise<void>((resolve, reject) => {
          const req = http.get(
            {
              host: "127.0.0.1",
              port,
              path: previewPath("file/raw", big),
              headers: { Cookie: sharedCookie },
              agent: false,
            },
            (res) => res.once("data", () => (req.destroy(), resolve())),
          );
          req.on("error", reject);
        });
      }
      await vi.waitFor(() => expect(openOnBig()).toBe(0));
    },
  );

  it("list folders first even when the listing is cut short", async () => {
    const crowd = path.join(dir, "crowd");
    fs.mkdirSync(path.join(crowd, "zz-sub"), { recursive: true });
    for (let i = 0; i < 2000; i++) fs.writeFileSync(path.join(crowd, `f${i}`), "");
    const view = json<{ entries: Array<{ name: string; dir: boolean }>; truncated: boolean }>(
      await get("file", crowd),
    );
    expect(view.truncated).toBe(true);
    expect(view.entries[0]).toMatchObject({ name: "zz-sub", dir: true });
  });

  it("selects inline or attachment headers for the same raw file", async () => {
    const file = path.join(dir, "图.png");
    fs.writeFileSync(file, "photo");
    for (const mode of ["inline", "attachment"]) {
      const res = await authenticated(
        previewPath("file/raw", file) + (mode === "attachment" ? "&download=1" : ""),
      );
      expect(text(res)).toBe("photo");
      expect(res.headers["content-disposition"]).toBe(
        `${mode}; filename="_.png"; filename*=UTF-8''%E5%9B%BE.png`,
      );
    }
  });

  it("preserves a literal filename in previews and raw downloads", async () => {
    const ordinary = path.join(dir, "spaced.png");
    const spaced = `${ordinary} `;
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    fs.writeFileSync(ordinary, png);
    fs.writeFileSync(spaced, png);
    expect(json(await get("file", spaced))).toMatchObject({ path: ordinary });
    const preview = await get("file", spaced, true);
    expect(preview.status).toBe(200);
    expect(json(preview)).toMatchObject({ path: spaced, kind: "image" });
    const raw = await get("file/raw", spaced, true);
    expect(raw.status).toBe(200);
    expect(raw.headers["content-type"]).toBe("image/png");
    expect(raw.body).toEqual(png);
    expect(resolveFilePath("C:\\repo", " one.png", "win32", true)).toBe("C:\\repo\\ one.png");
  });

  it("passes literal dot segments to the native filesystem", async () => {
    const root = path.join(dir, "resolve");
    const other = path.join(root, "other");
    fs.mkdirSync(path.join(other, "sub"), { recursive: true });
    fs.symlinkSync(path.join(other, "sub"), path.join(root, "link"), "dir");
    const normalized = path.join(root, "one.txt");
    const throughLink = path.join(other, "one.txt");
    fs.writeFileSync(normalized, "normalized first");
    fs.writeFileSync(throughLink, "filesystem first");
    const input = `${root}${path.sep}link${path.sep}..${path.sep}one.txt`;
    expect(json(await get("file", input))).toMatchObject({ path: normalized });
    expect(json(await get("file", input, true))).toMatchObject({ path: input });
    expect((await get("file/raw", input)).body.toString()).toBe("normalized first");
    const literal = await get("file/raw", input, true);
    expect(literal.status).toBe(200);
    // Win32 collapses `..` in a drive path before traversing the link.
    expect(text(literal)).toBe(
      process.platform === "win32" ? "normalized first" : "filesystem first",
    );
  });

  it.each([
    ["C:/Users/me/Desktop/report.md", "C:\\Users\\me\\Desktop\\report.md"],
    ["C:\\Users\\me\\Desktop\\report.md", "C:\\Users\\me\\Desktop\\report.md"],
    ["/C:/Users/me/Desktop/report.md", "C:\\Users\\me\\Desktop\\report.md"],
    ["src\\a.ts", "C:\\repo\\src\\a.ts"],
  ])("resolves Windows file reference %s without doubling drives", (input, expected) => {
    expect(resolveFilePath("C:\\repo", input, "win32")).toBe(expected);
  });
});
