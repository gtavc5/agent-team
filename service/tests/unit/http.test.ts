import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, expect, it, onTestFinished } from "vitest";
import { resolveFilePath } from "../../src/repo/files";
import { Auth } from "../../src/server/auth";
import { HttpHandler } from "../../src/server/http";
import { recordUsage } from "../../src/usage/ledger";
import {
  closeLoopback,
  listenOnLoopback,
  loginForm,
  sessionCookie,
} from "./helpers/http-test-scenarios";
import { loopbackRequest, type RequestOptions } from "./helpers/loopback-request";

let base: string;
let web: string;
let port: number;
let server: http.Server;
let cookie: string;
const request = (pathname: string, options?: RequestOptions) =>
  loopbackRequest(port, pathname, options, false);
const authenticated = (pathname: string, options: RequestOptions = {}) =>
  request(pathname, { ...options, headers: { Cookie: cookie, ...options.headers } });
const previewPath = (route: string, file: string, literal = false) =>
  `/api/${route}?path=${encodeURIComponent(file)}${literal ? "&literal=1" : ""}`;

beforeAll(async () => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), "agent-team-http-"));
  web = path.join(base, "web");
  const uploads = path.join(base, "state", "uploads");
  fs.mkdirSync(path.join(web, "avatars"), { recursive: true });
  fs.mkdirSync(uploads, { recursive: true });
  fs.writeFileSync(path.join(web, "index.html"), "<html><head></head><body>app</body></html>");
  const auth = new Auth(() => ({
    username: "u",
    password: "p",
    session_secret: "s1",
    max_age_days: 1,
  }));
  const handler = new HttpHandler({ auth, webDir: web, uploadsDir: uploads, baseDir: base });
  server = http.createServer((req, res) => handler.handle(req, res));
  port = await listenOnLoopback(server);
  cookie = sessionCookie((await request("/login", loginForm)).headers);
});

afterAll(async () => {
  await closeLoopback(server);
  fs.rmSync(base, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
});

it("returns 401 instead of a login redirect for an unauthenticated raw preview", async () => {
  expect((await request("/api/file/raw?ws=w1&path=preview.png")).status).toBe(401);
});

it("serves explicit usage windows longer than 90 days with an exclusive end", async () => {
  const since = Date.UTC(2025, 0, 1, 13);
  const until = Date.UTC(2025, 6, 1, 13);
  for (const timestamp of [since - 1, since, until - 1, until]) {
    recordUsage(base, {
      id: String(timestamp),
      source: "pi",
      unit: "inference",
      sessionId: "usage-range-test",
      timestamp,
      model: "example",
      input: 1,
      cacheRead: 0,
      cacheWrite: 0,
      output: 0,
      price: { kind: "unpriced", usd: null },
    });
  }
  const response = await authenticated(`/api/usage/overview?since=${since}&until=${until}`);
  expect(response.status).toBe(200);
  expect(JSON.parse(response.body.toString())).toMatchObject({
    since,
    until,
    count: 2,
    input: 2,
    trend: [
      { day: "2025-01-01", input: 1 },
      { day: "2025-07-01", input: 1 },
    ],
  });
});

it("redirects a nested upload to the login page under the proxy mount", async () => {
  const route = "/uploads/x.png";
  const res = await request(route);
  expect(new URL(res.headers.location!, `https://example.test/yaat${route}`).pathname).toBe(
    "/yaat/login",
  );
});

it("returns a clean 400 for malformed percent-encoding", async () => {
  const res = await request("/%E0%A4%A");
  expect(res.status).toBe(400);
  expect(res.body.toString()).toBe("Bad Request");
});

it("refuses an avatar root linked to another directory", async () => {
  fs.writeFileSync(path.join(web, "logo.png"), "png-bytes");
  const avatars = path.join(base, "avatars");
  fs.symlinkSync(web, avatars, process.platform === "win32" ? "junction" : "dir");
  try {
    expect((await authenticated("/avatars/logo.png")).status).toBe(404);
  } finally {
    fs.unlinkSync(avatars);
  }
});

it("serves avatars on GET and HEAD despite an If-Modified-Since header", async () => {
  const root = path.join(base, "avatars");
  fs.mkdirSync(root);
  onTestFinished(() => fs.rmSync(root, { recursive: true }));
  const file = path.join(root, "cache.jpg");
  fs.writeFileSync(file, "first");
  const time = 1700000000.25;
  fs.utimesSync(file, time, time);
  const headers = { "If-Modified-Since": new Date(time * 1000).toUTCString() };
  const get = await authenticated("/avatars/cache.jpg", { headers });
  const head = await authenticated("/avatars/cache.jpg", { method: "HEAD", headers });
  expect({ get: get.status, head: head.status }).toEqual({ get: 200, head: 200 });
});

it("serves absolute-form requests for bundled avatars", async () => {
  fs.writeFileSync(path.join(web, "avatars", "absolute.png"), "absolute");
  const res = await authenticated(`http://127.0.0.1:${port}/avatars/absolute.png`);
  expect(res.body.toString()).toBe("absolute");
});

it("does not compress the SPA when gzip has zero weight", async () => {
  const res = await authenticated("/", { headers: { "Accept-Encoding": "gzip;q=0, *;q=1" } });
  expect(res.status).toBe(200);
  expect(res.headers["content-encoding"]).toBeUndefined();
});

it("requires revalidation of the SPA shell", async () => {
  expect((await authenticated("/")).headers["cache-control"]).toBe("no-cache");
});

it("stores an image re-encoded as JPEG using its actual image type", async () => {
  const upload = await authenticated("/upload", {
    method: "POST",
    headers: { "Content-Type": "image/jpeg", "X-Filename": "image.png" },
    body: Buffer.from("ffd8ffe000104a46494600010100000100010000ffd9", "hex"),
  });
  const { url } = JSON.parse(upload.body.toString()) as { url: string };
  expect((await authenticated(`/${url}`)).headers["content-type"]).toBe("image/jpeg");
});

it.skipIf(process.platform === "win32")("rejects an unreadable raw preview", async () => {
  const file = path.join(base, "locked.png");
  fs.writeFileSync(file, "png", { mode: 0o000 });
  expect((await authenticated(previewPath("file/raw", file))).status).toBe(403);
});

it.skipIf(process.platform === "win32")("rejects a FIFO preview without blocking", async () => {
  const fifo = path.join(base, "pipe");
  execFileSync("mkfifo", [fifo]);
  expect((await authenticated(previewPath("file", fifo))).status).toBe(400);
});

it("lists folders first even when the listing is cut short", async () => {
  const dir = path.join(base, "crowd");
  fs.mkdirSync(path.join(dir, "zz-sub"), { recursive: true });
  for (let i = 0; i < 2000; i++) fs.writeFileSync(path.join(dir, `f${i}`), "");
  const view = await authenticated(previewPath("file", dir));
  expect(JSON.parse(view.body.toString())).toHaveProperty(
    "entries.0",
    expect.objectContaining({ name: "zz-sub", dir: true }),
  );
});

const hasWebpEncoder = () =>
  spawnSync("ffmpeg", ["-encoders"], { encoding: "utf8" }).stdout?.includes(" libwebp ") === true;

it.skipIf(!hasWebpEncoder())("keeps transformed uploads cacheable", async () => {
  // 1200 × 20 grayscale image, wider than the requested thumbnail.
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAABLAAAAAUCAAAAAC4iJv4AAAALklEQVR4nO3BgQAAAADDoPlTn+AGVQEAAAAAAAAAAAAAAAAAAAAAAAAAAAAA8Axd1AABBaOXoQAAAABJRU5ErkJggg==",
    "base64",
  );
  const upload = await authenticated("/upload", { method: "POST", body: png });
  const { url } = JSON.parse(upload.body.toString()) as { url: string };
  const preview = await authenticated(`/${url}?preview=960`);
  expect(preview.headers["content-type"]).toBe("image/webp");
  expect(preview.headers["cache-control"]).toContain("immutable");
});

it("serves a literal filename with a trailing space as an image", async () => {
  const file = path.join(base, "spaced.png ");
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  fs.writeFileSync(file, png);
  const raw = await authenticated(previewPath("file/raw", file, true));
  expect(raw.headers["content-type"]).toBe("image/png");
  expect(raw.body).toEqual(png);
});

it("passes literal dot segments to the native filesystem", async () => {
  const root = path.join(base, "resolve");
  const other = path.join(root, "other");
  fs.mkdirSync(path.join(other, "sub"), { recursive: true });
  fs.symlinkSync(path.join(other, "sub"), path.join(root, "link"), "dir");
  fs.writeFileSync(path.join(root, "one.txt"), "normalized first");
  fs.writeFileSync(path.join(other, "one.txt"), "filesystem first");
  const file = `${root}${path.sep}link${path.sep}..${path.sep}one.txt`;
  const preview = await authenticated(previewPath("file", file, true));
  expect(JSON.parse(preview.body.toString())).toMatchObject({ path: file });
  const raw = await authenticated(previewPath("file/raw", file, true));
  // Win32 collapses `..` in a drive path before traversing the link.
  expect(raw.body.toString()).toBe(
    process.platform === "win32" ? "normalized first" : "filesystem first",
  );
});

it("resolves Windows file URIs without doubling drive letters", () => {
  expect(resolveFilePath("C:\\repo", "/C:/Users/me/Desktop/report.md", "win32")).toBe(
    "C:\\Users\\me\\Desktop\\report.md",
  );
});
