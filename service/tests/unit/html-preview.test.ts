import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Auth } from "../../src/server/auth";
import { HttpHandler } from "../../src/server/http";
import { HtmlPreviews } from "../../src/server/http/html-previews";
import { buildHtmlPreviewSnapshot, HTML_PREVIEW_LIMITS } from "../../src/repo/html-preview";
import {
  closeLoopback,
  listenOnLoopback,
  loginForm,
  sessionCookie,
} from "./helpers/http-test-scenarios";
import { loopbackRequest, type RequestOptions } from "./helpers/loopback-request";

const endpoint = "/api/html-previews";
const embed = (url: string) => `/${url}?embed=${crypto.randomBytes(16).toString("hex")}`;
const ui = { "Content-Type": "application/json" };
let root: string;
let repo: string;
let notesDir: string;
let server: http.Server;
let port: number;
let cookie: string;
const request = (url: string, opts?: RequestOptions) => loopbackRequest(port, url, opts);
const create = (payload: object, headers: Record<string, string> = {}) =>
  request(endpoint, {
    method: "POST",
    headers: { cookie, ...ui, ...headers },
    body: JSON.stringify(payload),
  });
async function grant(payload: object, headers?: Record<string, string>) {
  const res = await create(payload, headers);
  expect(res.status).toBe(200);
  return JSON.parse(res.body.toString()) as {
    url: string;
    id: string;
    expiresAt: number;
    assetCount: number;
    truncated: boolean;
    singleFile: boolean;
    hasScripts: boolean;
    hasExternalRefs: boolean;
  };
}

const cwdOf = (ws: string) => (ws === "workspace" ? repo : undefined);
const notesOf = (ws: string) => (ws === "workspace" ? notesDir : undefined);
const projectOf = (id: string) =>
  id === "project"
    ? { root: repo, notesDir }
    : id === "notes-only"
      ? { root: null, notesDir }
      : undefined;
const entry = { ws: "workspace", path: "demo/index.html" };

beforeAll(async () => {
  root = fs.mkdtempSync(join(tmpdir(), "yaat-html-"));
  repo = join(root, "workspace");
  notesDir = join(root, "private-notes");
  const demo = join(repo, "demo");
  for (const dir of [
    join(demo, "assets"),
    join(demo, ".git"),
    join(demo, "node_modules"),
    notesDir,
  ])
    fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    join(demo, "index.html"),
    '<link href="./style.css" rel="stylesheet"><script src="app.js"></script><img srcset="https://example.org/icon 2x">',
  );
  fs.writeFileSync(join(demo, "style.css"), "body{color:red}");
  fs.writeFileSync(join(demo, "app.js"), "document.title='Ready'");
  fs.writeFileSync(join(demo, "assets", "icon.svg"), "<svg/>");
  fs.writeFileSync(join(demo, "assets", "photo.png"), "image");
  for (const name of [
    ".env.txt",
    ".git/config.json",
    "node_modules/dep.js",
    "unlisted.ts",
    "key.pem",
  ])
    fs.writeFileSync(join(demo, name), "private");
  fs.writeFileSync(join(notesDir, "my note.htm"), "<h1>Note</h1>");
  fs.writeFileSync(join(root, "report.html"), "Report");
  fs.writeFileSync(join(root, "private.txt"), "private");
  fs.symlinkSync(notesDir, join(demo, "escape"), "junction");
  const session_secret = crypto.randomUUID();
  const auth = new Auth(() => ({ username: "u", password: "p", session_secret, max_age_days: 1 }));
  const handler = new HttpHandler({
    auth,
    webDir: join(root, "web"),
    uploadsDir: join(root, "uploads"),
    baseDir: root,
    cwdOf,
    projectOf,
    notesOf,
  });
  server = http.createServer((req, res) => handler.handle(req, res));
  port = await listenOnLoopback(server);
  cookie = sessionCookie((await request("/login", loginForm)).headers);
});

afterAll(async () => {
  await closeLoopback(server);
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
});

describe("HTML preview grants", () => {
  it("shares sibling assets only if the volume identifies the same root", async () => {
    const folder = join(root, "Site");
    const alias = join(root, "site");
    fs.mkdirSync(folder);
    const insensitive = fs.existsSync(alias);
    if (!insensitive) fs.mkdirSync(alias);
    const entry = join(alias, "index.html");
    fs.writeFileSync(entry, "<html></html>");
    fs.writeFileSync(join(alias, "preview.css"), "body{}");
    const snapshot = await buildHtmlPreviewSnapshot(entry, [folder]);
    expect(snapshot.assets.has("preview.css")).toBe(insensitive);
    if (!insensitive)
      await expect(buildHtmlPreviewSnapshot(entry, [folder], true)).rejects.toMatchObject({
        status: 403,
      });
  });

  it("requires a signed-in UI and rejects opaque and cross-site requests, including ordinary APIs", async () => {
    expect((await create(entry, { cookie: "" })).status).toBe(401);
    expect((await create(entry, { origin: "null" })).status).toBe(403);
    expect((await create(entry, { origin: "https://other.example" })).status).toBe(403);
    expect((await create(entry, { "Sec-Fetch-Site": "cross-site" })).status).toBe(403);
    expect((await create({ ...entry, baseUrl: "https://other.example/" })).status).toBe(400);
    expect(
      (
        await request("/api/file?ws=workspace&path=demo/index.html", {
          headers: { cookie, origin: "null" },
        })
      ).status,
    ).toBe(403);
    expect((await create(entry, { "Content-Type": "text/plain" })).status).toBe(415);
    expect((await create({ ...entry, path: "demo/style.css" })).status).toBe(400);
  });

  it("allows cookie-free GET and HEAD of only the static snapshot until revocation", async () => {
    const start = Date.now();
    const g = await grant(entry);
    expect(g).toMatchObject({
      assetCount: 5,
      hasScripts: true,
      hasExternalRefs: true,
      singleFile: false,
      truncated: false,
    });
    expect(g.expiresAt).toBeGreaterThanOrEqual(start + 3_600_000);
    expect(g.expiresAt).toBeLessThanOrEqual(Date.now() + 3_600_000);
    const url = "/" + g.url;
    const base = url.slice(0, url.lastIndexOf("/") + 1);
    const doc = await request(url);
    expect(doc.status).toBe(200);
    expect(doc.headers).toMatchObject({
      "cache-control": "private, no-store",
      "content-type": "text/html; charset=utf-8",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
    });
    const csp = doc.headers["content-security-policy"];
    expect(csp).toContain("sandbox; default-src 'none'");
    expect(csp).toContain("script-src 'none'");
    expect(csp).toContain("connect-src 'none'");
    expect(csp).not.toContain("allow-same-origin");
    expect(doc.body).toEqual(fs.readFileSync(join(repo, entry.path)));
    const embedded = await request(embed(g.url));
    const nonce = /^<!doctype html><script nonce="([a-f0-9]{32})"/.exec(
      embedded.body.toString(),
    )?.[1];
    expect(nonce).toBeTruthy();
    expect(embedded.body.toString().endsWith(doc.body.toString())).toBe(true);
    expect(embedded.headers["content-security-policy"]).toContain("sandbox allow-scripts;");
    expect(embedded.headers["content-security-policy"]).toContain(`script-src 'nonce-${nonce}';`);
    expect(embedded.headers["content-security-policy"]).not.toContain("allow-same-origin");
    expect((await request(embed(g.url))).headers["content-security-policy"]).not.toContain(nonce);
    const head = await request(url, { method: "HEAD" });
    expect(head.headers["content-length"]).toBe(String(doc.body.length));
    expect(head.body.length).toBe(0);
    expect((await request(url, { method: "POST" })).status).toBe(405);
    fs.writeFileSync(join(repo, "demo/style.css"), "changed");
    const css = await request(base + "style.css?cache=1");
    expect(css.body.toString()).toBe("body{color:red}");
    expect(css.headers["content-type"]).toContain("text/css");
    expect(css.headers["access-control-allow-origin"]).toBe("*");
    expect(css.headers["access-control-allow-credentials"]).toBeUndefined();
    expect((await request(base + "assets/icon.svg")).headers["content-security-policy"]).toContain(
      "sandbox",
    );
    for (const name of [
      "assets/../app.js",
      "assets/%2e%2e/app.js",
      "%2e%2e/%2e%2e/api/file",
      "assets%2ficon.svg",
      "assets%5cicon.svg",
      "assets//icon.svg",
      ".env.txt",
      ".git/config.json",
      "node_modules/dep.js",
      "unlisted.ts",
      "key.pem",
      "escape/my%20note.htm",
    ])
      expect((await request(base + name)).status, name).toBe(404);
    const revokeUrl = endpoint + "/" + g.id;
    expect((await request(revokeUrl, { method: "DELETE", headers: ui })).status).toBe(401);
    expect(
      (
        await request(revokeUrl, {
          method: "DELETE",
          headers: { cookie, ...ui, origin: "https://other.example" },
        })
      ).status,
    ).toBe(403);
    expect(
      (await request(revokeUrl, { method: "DELETE", headers: { cookie, ...ui } })).status,
    ).toBe(200);
    expect((await request(url)).status).toBe(404);
    expect((await request(base + "app.js")).status).toBe(404);
  });

  it("rotates access on mode changes without reading new files or extending the lifetime", async () => {
    const dir = join(repo, "update");
    fs.mkdirSync(dir);
    const input = { ws: "workspace", path: "update/index.html" };
    const file = join(dir, "index.html");
    fs.writeFileSync(file, "original");
    const first = await grant(input);
    fs.writeFileSync(file, "different");
    const next = await grant({ ...input, snapshotId: first.id, mode: "interactive" });
    expect(next.expiresAt).toBe(first.expiresAt);
    expect((await request("/" + first.url)).status).toBe(404);
    const doc = await request("/" + next.url);
    expect(doc.body.toString()).toBe("original");
    expect(doc.headers["content-security-policy"]).toContain("sandbox allow-scripts;");
    const embedded = await request(embed(next.url));
    expect(embedded.body.toString()).toMatch(/^<!doctype html><script nonce="[a-f0-9]{32}"/);
    expect(embedded.headers["content-security-policy"]).toEqual(
      doc.headers["content-security-policy"],
    );
    await request(endpoint + "/" + next.id, { method: "DELETE", headers: { cookie, ...ui } });
    expect((await create({ ...input, snapshotId: next.id, mode: "interactive" })).status).toBe(410);
  });

  it("confines interactive script and fetch sources to this grant behind a reverse proxy", async () => {
    const origin = "https://panel.example";
    const g = await grant(
      { project: "project", path: entry.path, mode: "interactive", baseUrl: origin + "/mount/" },
      { origin, "Sec-Fetch-Site": "same-origin" },
    );
    const csp = (await request("/" + g.url)).headers["content-security-policy"];
    const prefix = origin + "/mount/" + g.url.replace(/index\.html$/, "");
    expect(csp).toContain("sandbox allow-scripts;");
    expect(csp).not.toContain("allow-same-origin");
    expect(csp).toContain("script-src 'unsafe-inline' " + prefix + ";");
    expect(csp).toContain("connect-src " + prefix + ";");
    expect(csp).toContain("form-action 'none'");
  });

  it("supports repository-less notes and confines project paths, with standalone workspace reports", async () => {
    for (const context of [{ project: "notes-only" }, { ws: "workspace" }]) {
      const g = await grant({ ...context, path: "notes/my note.htm" });
      expect((await request("/" + g.url)).body.toString()).toBe("<h1>Note</h1>");
    }
    expect((await create({ project: "project", path: "../report.html" })).status).toBe(403);
    const g = await grant({ ...entry, path: join(root, "report.html") });
    expect(g).toMatchObject({ singleFile: true, assetCount: 1 });
    expect((await request("/" + g.url.replace("report.html", "private.txt"))).status).toBe(404);
  });

  it("rejects oversized entries and truncates oversized or deeply nested assets", async () => {
    const dir = join(repo, "limit");
    const deep = join(dir, "d/".repeat(HTML_PREVIEW_LIMITS.maxDepth + 1));
    fs.mkdirSync(deep, { recursive: true });
    fs.writeFileSync(join(deep, "hidden.css"), "body{}");
    fs.writeFileSync(join(dir, "big.png"), "");
    fs.truncateSync(join(dir, "big.png"), HTML_PREVIEW_LIMITS.maxAssetBytes + 1);
    fs.writeFileSync(join(dir, "file.html"), "page");
    const input = { ...entry, path: "limit/file.html" };
    expect(await grant(input)).toMatchObject({ assetCount: 1, truncated: true });
    fs.truncateSync(join(dir, "file.html"), HTML_PREVIEW_LIMITS.maxEntryBytes + 1);
    expect((await create(input)).status).toBe(413);
  });

  it("evicts the oldest large preview before reaching the grant count limit", async () => {
    const dir = join(repo, "large");
    fs.mkdirSync(dir);
    fs.writeFileSync(join(dir, "index.html"), '<style>@import "//example.org/styles.css";</style>');
    for (let i = 0; i < 4; i++) {
      const file = join(dir, i + ".png");
      fs.writeFileSync(file, "");
      fs.truncateSync(file, 7 * 1024 * 1024);
    }
    const input = { ...entry, path: "large/index.html" };
    const first = await grant(input);
    expect(first.hasExternalRefs).toBe(true);
    const second = await grant(input);
    for (let i = 0; i < 3; i++) await grant(input);
    expect((await request("/" + first.url)).status).toBe(404);
    expect((await request("/" + second.url)).status).toBe(200);
  });

  it("renews a preview on successful asset GET and HEAD, but not on a missing asset", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const minute = 60_000;
    try {
      const preview = await grant(entry);
      const asset = "/" + preview.url.replace("index.html", "style.css");
      vi.advanceTimersByTime(50 * minute);
      expect((await request(asset)).status).toBe(200);
      vi.advanceTimersByTime(20 * minute);
      expect((await request(asset, { method: "HEAD" })).status).toBe(200);
      vi.advanceTimersByTime(50 * minute);
      expect((await request(asset)).status).toBe(200);
      vi.advanceTimersByTime(50 * minute);
      expect((await request(asset.replace("style.css", "missing.css"))).status).toBe(404);
      vi.advanceTimersByTime(10 * minute);
      expect((await request(asset)).status).toBe(404);
    } finally {
      vi.useRealTimers();
    }
  });

  it("fails closed when a grant reaches its expiration time", async () => {
    const previews = new HtmlPreviews(
      cwdOf,
      projectOf,
      notesOf,
      (ws, input) => resolve(cwdOf(ws)!, input),
      0,
    );
    const ephemeral = http.createServer((req, res) => {
      const route = req.url!;
      if (route === endpoint) previews.handle(req, res, route);
      else previews.serve(req, res, route);
    });
    const local = await listenOnLoopback(ephemeral);
    try {
      const created = await loopbackRequest(local, endpoint, {
        method: "POST",
        headers: ui,
        body: JSON.stringify(entry),
      });
      expect(created.status).toBe(200);
      const { url } = JSON.parse(created.body.toString()) as { url: string };
      expect((await loopbackRequest(local, "/" + url)).status).toBe(404);
    } finally {
      await closeLoopback(ephemeral);
    }
  });
});
