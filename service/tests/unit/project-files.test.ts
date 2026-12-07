// @module-tag mixed-tier
// A project's board reads and opens files of its notes and repository only:
// the path rules, api/file with a project, api/open, and VS Code's CLI found
// and pointed at a live window.
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import * as fs from "fs";
import * as http from "http";
import * as net from "net";
import * as os from "os";
import * as path from "path";
import { Auth } from "../../src/server/auth";
import { HttpHandler } from "../../src/server/http";
import { execFileSync } from "child_process";
import { setInterval } from "node:timers/promises";
import { findBySuffix, resolveProjectPath } from "../../src/project/paths";
import { openInVSCode, VSCodeUnavailable } from "../../src/repo/vscode";
import { listenOnLoopback, closeLoopback } from "./helpers/http-test-scenarios";
import { testDirectory } from "./helpers/temp-directory";

let base: string;
let root: string;
let notes: string;
const dirLink = process.platform === "win32" ? "junction" : "dir";

function writeFixtureFile(directory: string, ref: string, content = "") {
  const file = path.join(directory, ref);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

beforeAll(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agent-team-pfiles-")));
  root = path.join(base, "repo");
  notes = path.join(base, "data", "notes");
  writeFixtureFile(root, "src/a.cpp", "int a;\n");
  writeFixtureFile(notes, "rules/cli.md", "# CLI\n");
  fs.writeFileSync(path.join(base, "secret.txt"), "no");
  fs.symlinkSync(base, path.join(root, "out"), dirLink);
});

afterAll(() => fs.rmSync(base, { recursive: true, force: true }));

it("maps board paths and confines symlinks to the project", { tags: ["fast"] }, () => {
  const link = path.join(base, "repo-link");
  fs.symlinkSync(root, link, dirLink);
  fs.symlinkSync(path.join(base, "nowhere"), path.join(root, "dangling"), dirLink);
  const source = path.join(root, "src", "a.cpp");
  for (const [input, expected] of [
    ["notes/rules/cli.md", path.join(notes, "rules", "cli.md")],
    ["notes", notes],
    ["src/a.cpp", source],
    ["./src/a.cpp", source],
    [source, source],
    ["src/missing.cpp", path.join(root, "src", "missing.cpp")],
    ["..foo", path.join(root, "..foo")],
    ["./notes/a.md", path.join(root, "notes", "a.md")],
    ["../secret.txt", null],
    ["notes/../../secret.txt", null],
    [path.join(base, "secret.txt"), null],
    ["out/secret.txt", null],
    ["out/new.txt", null],
    ["dangling/x.cpp", null],
  ] as const) {
    expect(resolveProjectPath(input, root, notes), input).toBe(expected);
  }
  expect(resolveProjectPath(source, link, notes)).toBe(source);
});

it("finds exact path suffixes in Git and notes", async () => {
  const repo = path.join(base, "suffix");
  for (const file of [
    "src/sched/batch.cpp",
    "docs/en/cli/format.md",
    "docs/zh/cli/format.md",
    "untracked.cpp",
    "notes/guide/a.md",
    "docs/guide/a.md",
    "src/gone.cpp",
    "ignored.cpp",
  ])
    writeFixtureFile(repo, file);
  fs.writeFileSync(path.join(repo, ".gitignore"), "ignored.cpp\n");
  execFileSync("git", ["init", "-q"], { cwd: repo });
  execFileSync("git", ["add", "src", "docs", "notes"], { cwd: repo });
  fs.rmSync(path.join(repo, "src", "gone.cpp"));
  expect(await findBySuffix("sched/batch.cpp", repo, notes)).toEqual([
    { ref: "src/sched/batch.cpp", abs: path.join(repo, "src/sched/batch.cpp") },
  ]);
  for (const [query, refs] of [
    ["batch.cpp", ["src/sched/batch.cpp"]],
    ["untracked.cpp", ["untracked.cpp"]],
    ["sched/", ["src/sched"]],
    ["rules/cli.md", ["notes/rules/cli.md"]],
    ["cli/format.md", ["docs/en/cli/format.md", "docs/zh/cli/format.md"]],
    ["./sched/batch.cpp", ["src/sched/batch.cpp"]],
    ["guide/a.md", ["./notes/guide/a.md", "docs/guide/a.md"]],
    ["gone.cpp", []],
    ["ched/batch.cpp", []],
    ["ignored.cpp", []],
    ["notes/cli.md", []],
    ["../batch.cpp", []],
  ] as const) {
    const found = await findBySuffix(query, repo, notes);
    expect(
      found.map((f) => f.ref),
      query,
    ).toEqual(refs);
    for (const { ref, abs } of found) expect(resolveProjectPath(ref, repo, notes), ref).toBe(abs);
  }
});

describe("project files over HTTP", { tags: ["fast"] }, () => {
  let server: http.Server;
  let url: string;
  const openFile = vi.fn<(file: string, line: number | undefined) => Promise<void>>();

  beforeAll(async () => {
    const worktree = path.join(base, "worktree");
    const own = path.join(worktree, "own");
    writeFixtureFile(own, "notes/todo.md", "mine\n");
    const handler = new HttpHandler(
      new Auth(() => null),
      base,
      base,
      base,
      (id) => ({ w1: worktree, w2: own })[id],
      undefined,
      (id) => (id === "p1" ? { root, notesDir: notes } : undefined),
      openFile.mockResolvedValue(undefined),
      (id) => (id === "w1" || id === "w2" ? notes : undefined),
    );
    server = http.createServer((req, res) => handler.handle(req, res));
    url = `http://127.0.0.1:${await listenOnLoopback(server)}`;
  });
  afterAll(() => closeLoopback(server));

  async function json(route: string, init?: RequestInit) {
    const response = await fetch(url + route, init);
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  }
  const get = (query: string) => json(`/api/file${query}`);
  const open = (body: unknown) =>
    json("/api/open", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

  it("reads and lists notes and enforces project boundaries", async () => {
    expect(await get("?project=p1&path=notes/rules/cli.md")).toMatchObject({
      status: 200,
      body: { kind: "text", content: "# CLI\n", ref: "notes/rules/cli.md" },
    });
    const dir = await get("?project=p1&path=notes");
    expect(dir.body.kind).toBe("dir");
    expect((dir.body.entries as Array<{ name: string }>).map((e) => e.name)).toEqual(["rules"]);
    for (const [query, status] of [
      ["?project=p1&path=../secret.txt", 403],
      ["/raw?project=p1&path=../secret.txt", 403],
      [`?project=p1&path=${encodeURIComponent(base)}/secret.txt`, 403],
      ["?project=nope&path=notes", 404],
      [`?project=p1&path=${"a/".repeat(3000)}`, 400],
    ] as const) {
      expect((await get(query)).status, query.slice(0, 80)).toBe(status);
    }
  });

  it("opens a project file or reports why it cannot", async () => {
    expect(await open({ project: "p1", path: "src/a.cpp", line: 3 })).toEqual({
      status: 200,
      body: { opened: path.join(root, "src", "a.cpp") },
    });
    expect((await open({ project: "p1", path: "../secret.txt" })).status).toBe(403);
    expect((await open({ project: "p1", path: "src" })).status).toBe(400);
    openFile.mockRejectedValueOnce(new VSCodeUnavailable("No VS Code window is connected"));
    expect(await open({ project: "p1", path: "notes/rules/cli.md" })).toEqual({
      status: 503,
      body: { error: "No VS Code window is connected" },
    });
    expect(openFile.mock.calls).toEqual([
      [path.join(root, "src", "a.cpp"), 3],
      [path.join(notes, "rules", "cli.md"), undefined],
    ]);
  });

  it("prefers workspace files and resolves project notes", async () => {
    expect((await get("?ws=w1&path=notes/rules/cli.md")).body).toMatchObject({
      kind: "text",
      content: "# CLI\n",
      path: path.join(notes, "rules", "cli.md"),
      ref: "notes/rules/cli.md",
    });
    expect((await get("?ws=w1&path=notes")).body).toMatchObject({
      kind: "dir",
      path: notes,
      ref: "notes",
    });
    // A note opened by its full path still says which note it is.
    expect(
      (await get(`?ws=w1&path=${encodeURIComponent(path.join(notes, "rules"))}`)).body,
    ).toMatchObject({ kind: "dir", ref: "notes/rules" });
    const own = (await get("?ws=w2&path=notes/todo.md")).body;
    expect(own).toMatchObject({ content: "mine\n" });
    expect(own.ref).toBeUndefined();
    expect((await get("?ws=w2&path=notes/rules/cli.md")).body).toMatchObject({
      ref: "notes/rules/cli.md",
    });
    expect((await get("?ws=w1&path=notes/nope.md")).body).toMatchObject({
      error: "No such file or directory",
      path: path.join(notes, "nope.md"),
    });
    expect((await get("?ws=w1&path=./notes/rules/cli.md")).status).toBe(404);
  });
});

describe("VS Code's CLI", () => {
  it.skipIf(process.platform === "win32")(
    "skips dead sockets, retires a timed-out process group and opens only one live window",
    async () => {
      const dir = testDirectory("yaat-editor-");
      const serverDir = path.join(dir, "server");
      const cli = path.join(serverDir, "bin", "abc", "bin", "remote-cli", "code");
      const log = path.join(dir, "log");
      const pidFile = path.join(dir, "pid");
      const runtimeDirs = ["run", "tmp"].map((name) => path.join(dir, name));
      for (const dir of runtimeDirs) fs.mkdirSync(dir);
      fs.mkdirSync(path.dirname(cli), { recursive: true });
      fs.writeFileSync(
        cli,
        `#!/bin/sh
printf '%s %s %s\\n' "$VSCODE_IPC_HOOK_CLI" "$#" "$*" >> '${log}'
[ "$1" != '/repo/literal:3' ] || exit 12
case "$VSCODE_IPC_HOOK_CLI" in
  *hung.sock) sleep 30 & echo "$$ $!" > '${pidFile}'; wait ;;
esac
`,
        { mode: 0o755 },
      );
      const pathFor = (dir: string, name: string) => path.join(dir, `vscode-ipc-${name}.sock`);
      const hung = pathFor(runtimeDirs[0], "hung");
      const live = pathFor(runtimeDirs[1], "live");
      const dead = pathFor(runtimeDirs[0], "dead");
      const env = { serverDir, runtimeDirs, hook: dead };
      fs.writeFileSync(dead, "");
      await expect(openInVSCode("/repo/a.cpp", 3, env)).rejects.toBeInstanceOf(VSCodeUnavailable);
      const windows = [live, hung].map(() => net.createServer((socket) => socket.end()));
      let group = 0;
      try {
        for (const [i, file] of [live, hung].entries())
          await new Promise<void>((resolve) => windows[i].listen(file, resolve));
        const older = new Date(Date.now() - 60_000);
        fs.utimesSync(live, older, older);
        // Let the real CLI start its descendant before firing the timeout.
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const opening = openInVSCode("/repo/a.cpp", 3, env);
        void opening.catch(() => {}); // Observed after the readiness wait.
        let sleeper = 0;
        try {
          for await (const _ of setInterval(10, undefined, { signal: AbortSignal.timeout(3000) })) {
            if (!fs.existsSync(pidFile)) continue;
            const pids = /^([1-9]\d*) ([1-9]\d*)\n$/.exec(fs.readFileSync(pidFile, "utf8"));
            if (!pids) continue;
            group = Number(pids[1]);
            sleeper = Number(pids[2]);
            break;
          }
          expect(process.kill(sleeper, 0)).toBe(true);
        } finally {
          vi.runOnlyPendingTimers();
          vi.useRealTimers();
          await opening;
        }
        expect(fs.readFileSync(log, "utf8").trim().split("\n")).toEqual([
          `${hung} 2 --goto /repo/a.cpp:3`,
          `${live} 2 --goto /repo/a.cpp:3`,
        ]);
        await vi.waitFor(() =>
          expect(() => process.kill(sleeper, 0)).toThrow(
            expect.objectContaining({ code: "ESRCH" }),
          ),
        );
        group = 0;
        fs.writeFileSync(log, "");
        await expect(openInVSCode("/repo/literal:3", undefined, env)).rejects.toThrow("CLI failed");
        expect(fs.readFileSync(log, "utf8").trim()).toBe(`${hung} 1 /repo/literal:3`);
      } finally {
        try {
          if (group) process.kill(-group, "SIGKILL");
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== "ESRCH") throw e;
        } finally {
          await Promise.all(windows.map(closeLoopback));
        }
      }
    },
  );

  it("is reported missing when no VS Code server is installed", { tags: ["fast"] }, async () => {
    await expect(
      openInVSCode("/a", undefined, { serverDir: "/nonexistent", runtimeDirs: [] }),
    ).rejects.toThrow(/not installed/);
  });
});
