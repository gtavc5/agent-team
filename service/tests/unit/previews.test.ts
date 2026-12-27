import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import { join, resolve } from "node:path";
import { gunzipSync } from "node:zlib";
import { expect, it } from "vitest";
import { Auth } from "../../src/server/auth";
import { HttpHandler } from "../../src/server/http";
import { Previews } from "../../src/server/http/previews";
import { previewId } from "../../src/storage/ui-release";
import { seedFile } from "./helpers/fs-test";
import {
  closeLoopback,
  listenOnLoopback,
  loginForm,
  sessionCookie,
} from "./helpers/http-test-scenarios";
import { loopbackRequest } from "./helpers/loopback-request";
import { testDirectory } from "./helpers/temp-directory";

async function serve() {
  const repo = fs.realpathSync.native(testDirectory("yaat previews "));
  const tree = join(repo, "other tree");
  const web = join(repo, "dist/webview");
  const preview = join(tree, "dist/webview-preview");
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args]);
  git("init", "-q", "-b", "main");
  git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.com",
    "commit",
    "-qm",
    "init",
    "--allow-empty",
  );
  git("worktree", "add", "-q", "-b", "feature/test", tree);
  seedFile(join(web, "index.html"), "<html><head></head><body>production</body></html>");
  seedFile(join(web, "assets/original.js"), "original");
  seedFile(join(repo, "uploads/shared.png"), "shared");
  const { publish } = (await import(resolve(__dirname, "../../../scripts/build-web.mjs"))) as {
    publish: (dir: string, build: (stage: string) => void) => string;
  };
  function build(dir: string, name: string) {
    return publish(dir, (stage) => {
      seedFile(
        join(stage, "index.html"),
        `<html><head><link rel="manifest" href="manifest.webmanifest"><script type="module" src="./assets/${name}.js"></script></head><body><div id="root"></div></body></html>`,
      );
      seedFile(join(stage, "assets/" + name + ".js"), name);
      seedFile(join(stage, "manifest.webmanifest"), name);
      seedFile(join(stage, "sw.js"), name);
      seedFile(join(stage, "avatars/face.png"), name);
    });
  }
  const first = build(preview, "first");
  const alias = join(repo, "OTHER TREE");
  const saved = fs.existsSync(alias) ? join(alias, "dist/webview-preview") : preview;
  let authEnabled = true;
  const auth = new Auth(() =>
    authEnabled ? { username: "u", password: "p", session_secret: "s", max_age_days: 1 } : null,
  );
  const handler = new HttpHandler({
    auth,
    webDir: web,
    uploadsDir: join(repo, "uploads"),
    baseDir: repo,
    previews: new Previews(repo),
    workspacesOf: () => [
      { id: "root", cwd: repo, hostId: "local", archived: false },
      { id: "nested", cwd: saved, hostId: "local", archived: false },
      { id: "inactive", cwd: tree, hostId: "local", archived: true },
      { id: "remote", cwd: tree, hostId: "elsewhere", archived: false },
    ],
  });
  const server = http.createServer((req, res) => handler.handle(req, res));
  const port = await listenOnLoopback(server);
  const request = (route: string, headers: Record<string, string> = {}) =>
    loopbackRequest(port, route, { headers }, false);
  const login = async (route: string) => loopbackRequest(port, route, loginForm, false);
  return {
    web,
    tree,
    preview,
    build,
    first,
    request,
    login,
    close: () => closeLoopback(server),
    disableAuth: () => {
      authEnabled = false;
    },
  };
}

interface UiInfo {
  productionBuildId: string;
  previews: {
    id: string;
    buildId: string;
    publishedAt: number;
    label: string;
    branch: string;
    workspaceIds: string[];
  }[];
  current: { id: string; buildId: string };
}

it("shares auth and data with a live worktree, and confines no-auth previews to direct loopback", async () => {
  const { request, tree, first, preview, build, disableAuth, close } = await serve();
  try {
    expect((await request("/api/ui")).status).toBe(401);
    disableAuth();
    const info = JSON.parse((await request("/api/ui")).body.toString()) as UiInfo;
    const id = info.previews[0].id;
    expect(id).toMatch(/^[a-f0-9]{8}$/);
    expect(id).toBe(previewId(tree));
    expect(info.previews[0].publishedAt).toBeGreaterThan(0);
    expect(info.previews).toMatchObject([
      {
        id,
        label: "other tree",
        branch: "feature/test",
        buildId: first,
        workspaceIds: ["nested"],
      },
    ]);
    const prefix = "/preview/" + id + "/";
    for (const header of [
      "Forwarded",
      "X-Forwarded-For",
      "X-Forwarded-Proto",
      "X-Real-IP",
      "Via",
      "Host",
    ]) {
      const headers = { [header]: "proxy" };
      expect((await request(prefix, headers)).status).toBe(403);
      expect((await request(prefix + "api/ui", headers)).status).toBe(403);
      expect(JSON.parse((await request("/api/ui", headers)).body.toString())).toEqual({
        ...info,
        previews: [],
      });
    }
    expect((await request(prefix.slice(0, -1) + "?ws=x")).headers.location).toBe(id + "/?ws=x");
    const entry = await request(prefix + "?ws=x", { "Accept-Encoding": "gzip" });
    expect(entry.headers["cache-control"]).toBe("private, no-store");
    const html = gunzipSync(entry.body).toString();
    expect(html).toContain('id="ui-rescue"');
    expect(html).toContain("../../manifest.webmanifest");
    expect(html).toContain('href="../../?ws=x"');
    const another = await request(prefix + "?ws=a%26b", { "Accept-Encoding": "gzip" });
    expect(gunzipSync(another.body).toString()).toContain('href="../../?ws=a%26b"');
    expect(html).toContain(`name="yaat-build" content="${first}"`);
    expect((await request(prefix + "uploads/shared.png")).body.toString()).toBe("shared");
    expect((await request(prefix + "avatars/face.png")).body.toString()).toBe("first");
    for (const route of [
      prefix + "sw.js",
      prefix + ".current.json",
      prefix + ".releases/" + first + "/index.html",
      prefix + "../index.html",
      prefix + "assets%2ffirst.js",
    ]) {
      expect((await request(route)).status, route).toBe(404);
    }
    const second = build(preview, "second");
    expect(JSON.parse((await request(prefix + "api/ui")).body.toString())).toMatchObject({
      productionBuildId: info.productionBuildId,
      current: { id, buildId: second },
    });
    expect((await request(prefix + "assets/first.js")).body.toString()).toBe("first");
    expect((await request(prefix + "manifest.webmanifest")).body.toString()).toBe("second");
    const dir = join(preview, ".releases", second);
    fs.renameSync(dir, dir + "-moved");
    fs.symlinkSync(dir + "-moved", dir, "junction");
    expect((await request(prefix + "api/ui")).status).toBe(404);
    expect((await request(prefix + "?ws=x")).headers.location).toBe("../../?ws=x");
  } finally {
    await close();
  }
});

it("keeps the worktree and workspace through login and follows production publishes without restarting", async () => {
  const { request, build, web, login, close } = await serve();
  try {
    const cookie = sessionCookie((await login("/login")).headers);
    const info = JSON.parse(
      (await request("/api/ui", { Cookie: cookie })).body.toString(),
    ) as UiInfo;
    const prefix = "/preview/" + info.previews[0].id + "/";
    expect((await request(prefix + "?ws=x")).headers.location).toBe("login?ws=x");
    expect((await request(prefix + "api/ui")).status).toBe(401);
    expect((await request(prefix + "assets/first.js")).status).toBe(401);
    const loggedIn = await login(prefix + "login?ws=x");
    expect(loggedIn.headers.location).toBe("./?ws=x");
    const headers = { Cookie: sessionCookie(loggedIn.headers), "X-Forwarded-Proto": "https" };
    expect((await request(prefix, headers)).status).toBe(200);
    expect((await request(prefix + "api/usage/overview?unit=inference", headers)).status).toBe(400);
    const first = build(web, "hot");
    const production = async () =>
      (JSON.parse((await request("/api/ui", headers)).body.toString()) as UiInfo).productionBuildId;
    expect(await production()).toBe(first);
    const second = build(web, "new");
    expect(await production()).toBe(second);
    const html = (await request("/", headers)).body.toString();
    expect(html).toContain(`name="yaat-build" content="${second}"`);
    expect(html).not.toContain("ui-rescue");
    expect((await request("/assets/original.js", headers)).body.toString()).toBe("original");
    expect((await request("/assets/hot.js", headers)).body.toString()).toBe("hot");
    expect((await request("/manifest.webmanifest")).body.toString()).toBe("new");
    expect((await request("/.current.json", headers)).status).toBe(404);
  } finally {
    await close();
  }
});
