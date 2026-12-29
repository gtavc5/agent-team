import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import type { spawn } from "node:child_process";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { Auth } from "../../src/server/auth";
import { HttpHandler } from "../../src/server/http";
import { isRevealableLocalPath, revealInFileExplorer } from "../../src/server/http/reveal-file";
import {
  closeLoopback,
  listenOnLoopback,
  loginForm,
  sessionCookie,
} from "./helpers/http-test-scenarios";
import { loopbackRequest } from "./helpers/loopback-request";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-team-reveal-"));
const binPath = path.join(dir, "sub", "bin.dat");
const spyReveal = vi.fn<(abs: string) => Promise<void>>(() => Promise.resolve());
let server: http.Server;
let port = 0;
let cookie = "";
const auth = new Auth(() => ({
  username: "u",
  password: "p",
  session_secret: "reveal-secret",
  max_age_days: 1,
}));

beforeAll(async () => {
  fs.mkdirSync(path.join(dir, "sub"), { recursive: true });
  fs.writeFileSync(binPath, Buffer.from([0, 1, 2, 255]));
  fs.mkdirSync(path.join(dir, "web"), { recursive: true });
  fs.writeFileSync(path.join(dir, "web", "index.html"), "<html></html>");
  fs.mkdirSync(path.join(dir, "uploads"), { recursive: true });
  const handler = new HttpHandler({
    auth,
    webDir: path.join(dir, "web"),
    uploadsDir: path.join(dir, "uploads"),
    baseDir: dir,
    cwdOf: () => dir,
    revealFile: spyReveal,
  });
  server = http.createServer((req, res) => void handler.handle(req, res));
  port = await listenOnLoopback(server);
  const login = await loopbackRequest(port, "/login", loginForm);
  cookie = sessionCookie(login.headers);
});

afterAll(async () => {
  await closeLoopback(server);
  fs.rmSync(dir, { recursive: true, force: true });
});

const post = (body: unknown, extraHeaders: Record<string, string> = {}, headersOnly = false) =>
  loopbackRequest(port, "/api/file/reveal", {
    method: "POST",
    headers: {
      ...(headersOnly ? {} : { Cookie: cookie }),
      "Content-Type": "application/json",
      ...extraHeaders,
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

it("requires login", async () => {
  spyReveal.mockClear();
  const res = await post({ path: "sub/bin.dat" }, {}, true);
  expect(res.status).toBe(401);
  expect(spyReveal).not.toHaveBeenCalled();
});

it("rejects non-local Host headers and cross-site origins", async () => {
  spyReveal.mockClear();
  expect((await post({ path: "sub/bin.dat" }, { Host: "evil.example" })).status).toBe(403);
  expect((await post({ path: "sub/bin.dat" }, { Origin: "http://evil.example" })).status).toBe(403);
  expect(spyReveal).not.toHaveBeenCalled();
});

it("requires JSON content type and rejects unsafe paths", async () => {
  spyReveal.mockClear();
  const form = await loopbackRequest(port, "/api/file/reveal", {
    method: "POST",
    headers: { Cookie: cookie, "Content-Type": "text/plain" },
    body: "{}",
  });
  expect(form.status).toBe(415);
  expect((await post({ path: 'sub/"quoted".dat' })).status).toBe(400);
  expect((await post({})).status).toBe(400);
  expect(spyReveal).not.toHaveBeenCalled();
});

it("returns 404 for missing files without spawning explorer", async () => {
  spyReveal.mockClear();
  const res = await post({ path: "sub/missing.bin" });
  expect(res.status).toBe(404);
  expect(spyReveal).not.toHaveBeenCalled();
});

it("reveals the resolved absolute path for a local request", async () => {
  spyReveal.mockClear();
  const res = await post({ ws: "w1", path: "sub/bin.dat" });
  expect(res.status).toBe(200);
  expect(spyReveal).toHaveBeenCalledWith(binPath);
});

it("validates revealable paths and spawns explorer visibly on Windows", async () => {
  expect(isRevealableLocalPath('C:\\a"b.txt')).toBe(false);
  expect(isRevealableLocalPath("\\\\nas\\share\\x")).toBe(false);
  expect(isRevealableLocalPath("//nas/share/x")).toBe(false);
  expect(isRevealableLocalPath("C:\\ok\\x.bin")).toBe(true);
  expect(isRevealableLocalPath("/Users/alice/ok/x.bin")).toBe(true);

  const fakeChild = {
    unref: vi.fn(),
    once: (ev: string, cb: (err?: Error) => void) => {
      if (ev === "spawn") cb();
      return fakeChild;
    },
  };
  const fakeSpawn = vi.fn(() => fakeChild) as unknown as typeof spawn;
  await revealInFileExplorer("C:\\ok folder\\file.bin", fakeSpawn, "win32");
  const call = (fakeSpawn as unknown as ReturnType<typeof vi.fn>).mock.calls[0];
  expect(call[0]).toBe("explorer.exe");
  expect(call[1]).toEqual(['/select,"C:\\ok folder\\file.bin"']);
  expect(call[2]).toMatchObject({
    windowsHide: false,
    detached: true,
    stdio: "ignore",
    windowsVerbatimArguments: true,
  });
  expect(fakeChild.unref).toHaveBeenCalled();
});

it("reveals files in Finder on macOS via /usr/bin/open -R and rejects unsupported platforms", async () => {
  const fakeChild = {
    unref: vi.fn(),
    once: (ev: string, cb: (err?: Error) => void) => {
      if (ev === "spawn") cb();
      return fakeChild;
    },
  };
  const fakeSpawn = vi.fn(() => fakeChild) as unknown as typeof spawn;
  await revealInFileExplorer("/Users/alice/my folder/archive.bin", fakeSpawn, "darwin");
  const call = (fakeSpawn as unknown as ReturnType<typeof vi.fn>).mock.calls[0];
  expect(call[0]).toBe("/usr/bin/open");
  expect(call[1]).toEqual(["-R", "/Users/alice/my folder/archive.bin"]);
  expect(call[2]).toMatchObject({
    detached: true,
    stdio: "ignore",
  });
  expect(fakeChild.unref).toHaveBeenCalled();

  await expect(revealInFileExplorer("-a", fakeSpawn, "darwin")).rejects.toThrow(
    "Not a path that can be revealed",
  );
  await expect(revealInFileExplorer("/tmp/file.bin", fakeSpawn, "linux")).rejects.toThrow(
    "Reveal requires Windows or macOS",
  );
});
