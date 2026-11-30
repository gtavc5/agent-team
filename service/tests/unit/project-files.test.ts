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
import { HttpHandler, type ProjectPaths } from "../../src/server/http";
import { execFileSync } from "child_process";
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
  for (const d of ["a", "b"]) writeFixtureFile(notes, `rules/${d}/dup.md`);
  fs.writeFileSync(path.join(base, "secret.txt"), "no");
  fs.symlinkSync(base, path.join(root, "out"), dirLink);
});

afterAll(() => fs.rmSync(base, { recursive: true, force: true }));

describe("board paths", () => {
  it("lead notes/ to the notes, the rest into the repository, and nowhere else", () => {
    const r = (p: string) => resolveProjectPath(p, root, notes);
    expect(r("notes/rules/cli.md")).toBe(path.join(notes, "rules", "cli.md"));
    expect(r("notes")).toBe(notes);
    expect(r("src/a.cpp")).toBe(path.join(root, "src", "a.cpp"));
    expect(r("./src/a.cpp")).toBe(path.join(root, "src", "a.cpp"));
    expect(r(path.join(root, "src", "a.cpp"))).toBe(path.join(root, "src", "a.cpp"));
    expect(r("src/missing.cpp")).toBe(path.join(root, "src", "missing.cpp"));
    expect(r("../secret.txt")).toBeNull();
    expect(r("notes/../../secret.txt")).toBeNull();
    expect(r(path.join(base, "secret.txt"))).toBeNull();
    // A symlink in the repository does not lead out of it, to a file there or not.
    expect(r("out/secret.txt")).toBeNull();
    expect(r("out/new.txt")).toBeNull();
    expect(r("..foo")).toBe(path.join(root, "..foo"));
    // A root reached through a symlink, the path written as it really is.
    const link = path.join(base, "repo-link");
    if (!fs.existsSync(link)) fs.symlinkSync(root, link, dirLink);
    expect(resolveProjectPath(path.join(root, "src", "a.cpp"), link, notes)).toBe(
      path.join(root, "src", "a.cpp"),
    );
    // A link to nowhere may come to point anywhere.
    const dangling = path.join(root, "dangling");
    if (!fs.existsSync(dangling)) fs.symlinkSync(path.join(base, "nowhere"), dangling, dirLink);
    expect(r("dangling/x.cpp")).toBeNull();
    // ./notes/ is the repository's own notes folder.
    expect(r("./notes/a.md")).toBe(path.join(root, "notes", "a.md"));
  });
});

describe("a path missing from the repository", () => {
  it("is the one file or folder whose path ends with it, if there is one", async () => {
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
    const find = async (p: string) => (await findBySuffix(p, repo, notes)).map((f) => f.ref);
    expect(await findBySuffix("sched/batch.cpp", repo, notes)).toEqual([
      { ref: "src/sched/batch.cpp", abs: path.join(repo, "src/sched/batch.cpp") },
    ]);
    expect(await find("batch.cpp")).toEqual(["src/sched/batch.cpp"]);
    expect(await find("untracked.cpp")).toEqual(["untracked.cpp"]);
    expect(await find("sched/")).toEqual(["src/sched"]);
    expect(await find("rules/cli.md")).toEqual(["notes/rules/cli.md"]);
    expect(await find("cli/format.md")).toEqual(["docs/en/cli/format.md", "docs/zh/cli/format.md"]);
    expect(await find("./sched/batch.cpp")).toEqual(["src/sched/batch.cpp"]);
    // Each as the board reads it back, the repository's notes/ too.
    const guide = await findBySuffix("guide/a.md", repo, notes);
    expect(guide.map((f) => f.ref)).toEqual(["./notes/guide/a.md", "docs/guide/a.md"]);
    for (const f of guide) expect(resolveProjectPath(f.ref, repo, notes)).toBe(f.abs);
    // Tracked but deleted.
    expect(await find("gone.cpp")).toEqual([]);
    // Part of a name, or a path the board reads as it is.
    expect(await find("ched/batch.cpp")).toEqual([]);
    expect(await find("ignored.cpp")).toEqual([]);
    expect(await find("notes/cli.md")).toEqual([]);
    expect(await find("../batch.cpp")).toEqual([]);
  });
});

async function serveProjectFiles({
  cwdOf,
  projectOf,
  openFile,
  notesOf,
}: {
  cwdOf?: (workspaceId: string) => string | undefined;
  projectOf?: (projectId: string) => ProjectPaths | undefined;
  openFile?: (file: string, line: number | undefined) => Promise<void>;
  notesOf?: (workspaceId: string) => string | undefined;
}) {
  const handler = new HttpHandler(
    new Auth(() => null),
    base,
    base,
    base,
    cwdOf,
    undefined,
    projectOf,
    openFile,
    notesOf,
  );
  const server = http.createServer((req, res) => handler.handle(req, res));
  const url = `http://127.0.0.1:${await listenOnLoopback(server)}`;
  const json = async (route: string, init?: RequestInit) => {
    const response = await fetch(url + route, init);
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  return {
    url,
    get: (query: string) => json(`/api/file?${query}`),
    open: (body: unknown, type = "application/json") =>
      json("/api/open", {
        method: "POST",
        headers: { "Content-Type": type },
        body: JSON.stringify(body),
      }),
    close: () => closeLoopback(server),
  };
}

describe("api/file and api/open for a project", () => {
  let files: Awaited<ReturnType<typeof serveProjectFiles>>;
  const opened: Array<[string, number | undefined]> = [];
  let fail: Error | null = null;

  beforeAll(async () => {
    files = await serveProjectFiles({
      projectOf: (id) => (id === "p1" ? { root, notesDir: notes } : undefined),
      openFile: (file, line) => {
        if (fail) return Promise.reject(fail);
        opened.push([file, line]);
        return Promise.resolve();
      },
    });
  });
  afterAll(() => files.close());

  it("read a note, list the notes, and refuse what lies outside", async () => {
    const { get, url } = files;
    const note = await get("project=p1&path=notes/rules/cli.md");
    expect(note).toMatchObject({
      status: 200,
      body: { kind: "text", content: "# CLI\n", ref: "notes/rules/cli.md" },
    });
    const dir = await get("project=p1&path=notes");
    expect(dir.body.kind).toBe("dir");
    expect((dir.body.entries as Array<{ name: string }>).map((e) => e.name)).toEqual(["rules"]);
    expect((await get("project=p1&path=../secret.txt")).status).toBe(403);
    expect((await get(`project=p1&path=${encodeURIComponent(base)}/secret.txt`)).status).toBe(403);
    expect((await get("project=nope&path=notes")).status).toBe(404);
    expect((await get(`project=p1&path=${"a/".repeat(3000)}`)).status).toBe(400);
    const raw = await fetch(`${url}/api/file/raw?project=p1&path=../secret.txt`);
    expect(raw.status).toBe(403);
  });

  it("open a file of the project in VS Code, and say when it cannot", async () => {
    const { open } = files;
    expect(await open({ project: "p1", path: "src/a.cpp", line: 3 })).toEqual({
      status: 200,
      body: { opened: path.join(root, "src", "a.cpp") },
    });
    expect(opened).toEqual([[path.join(root, "src", "a.cpp"), 3]]);
    expect((await open({ project: "p1", path: "../secret.txt" })).status).toBe(403);
    expect((await open({ project: "p1", path: "src" })).status).toBe(400);
    fail = new VSCodeUnavailable("No VS Code window is connected");
    expect(await open({ project: "p1", path: "notes/rules/cli.md" })).toEqual({
      status: 503,
      body: { error: "No VS Code window is connected" },
    });
    fail = null;
    expect(opened).toHaveLength(1);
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
printf '%s %s\\n' "$VSCODE_IPC_HOOK_CLI" "$*" >> '${log}'
[ "$1" != '/repo/literal:3' ] || exit 12
case "$VSCODE_IPC_HOOK_CLI" in
  *hung.sock) sleep 30 & echo $! > '${pidFile}'; wait ;;
esac
`,
        { mode: 0o755 },
      );
      const pathFor = (dir: string, name: string) => path.join(dir, `vscode-ipc-${name}.sock`);
      const hung = pathFor(runtimeDirs[0], "hung");
      const live = pathFor(runtimeDirs[1], "live");
      const dead = pathFor(runtimeDirs[0], "dead");
      const env = { serverDir, runtimeDirs, hook: dead, timeoutMs: 300 };
      fs.writeFileSync(dead, "");
      await expect(openInVSCode("/repo/a.cpp", 3, env)).rejects.toBeInstanceOf(VSCodeUnavailable);
      const windows = [live, hung].map(() => net.createServer((socket) => socket.end()));
      try {
        for (const [i, file] of [live, hung].entries())
          await new Promise<void>((resolve) => windows[i].listen(file, resolve));
        const older = new Date(Date.now() - 60_000);
        fs.utimesSync(live, older, older);
        await openInVSCode("/repo/a.cpp", 3, env);
        expect(fs.readFileSync(log, "utf8").trim().split("\n")).toEqual([
          `${hung} --goto /repo/a.cpp:3`,
          `${live} --goto /repo/a.cpp:3`,
        ]);
        const sleeper = Number(fs.readFileSync(pidFile, "utf8"));
        await vi.waitFor(() => expect(() => process.kill(sleeper, 0)).toThrow());
        fs.writeFileSync(log, "");
        await expect(openInVSCode("/repo/literal:3", undefined, env)).rejects.toThrow("CLI failed");
        expect(fs.readFileSync(log, "utf8").trim()).toBe(`${hung} /repo/literal:3`);
      } finally {
        await Promise.all(windows.map(closeLoopback));
      }
    },
  );

  it("is reported missing when no VS Code server is installed", async () => {
    await expect(
      openInVSCode("/a", undefined, { serverDir: "/nonexistent", runtimeDirs: [] }),
    ).rejects.toThrow(/not installed/);
  });
});

describe("api/file for a session of a project", () => {
  let files: Awaited<ReturnType<typeof serveProjectFiles>>;
  let worktree: string;

  beforeAll(async () => {
    worktree = path.join(base, "worktree");
    writeFixtureFile(worktree, "own/notes/todo.md", "mine\n");
    files = await serveProjectFiles({
      cwdOf: (id) => ({ w1: worktree, w2: path.join(worktree, "own") })[id],
      notesOf: (id) => (id === "w1" || id === "w2" ? notes : undefined),
    });
  });
  afterAll(() => files.close());

  it("read notes/... from the project's notes, unless the workspace has that file itself", async () => {
    expect((await files.get("ws=w1&path=notes/rules/cli.md")).body).toMatchObject({
      kind: "text",
      content: "# CLI\n",
      path: path.join(notes, "rules", "cli.md"),
      ref: "notes/rules/cli.md",
    });
    expect((await files.get("ws=w1&path=notes")).body).toMatchObject({
      kind: "dir",
      path: notes,
      ref: "notes",
    });
    // A note opened by its full path still says which note it is.
    expect(
      (await files.get(`ws=w1&path=${encodeURIComponent(path.join(notes, "rules"))}`)).body,
    ).toMatchObject({ kind: "dir", ref: "notes/rules" });
    const own = (await files.get("ws=w2&path=notes/todo.md")).body;
    expect(own).toMatchObject({ content: "mine\n" });
    expect(own.ref).toBeUndefined();
    expect((await files.get("ws=w2&path=notes/rules/cli.md")).body).toMatchObject({
      ref: "notes/rules/cli.md",
    });
    expect((await files.get("ws=w1&path=notes/nope.md")).body).toMatchObject({
      error: "No such file or directory",
      path: path.join(notes, "nope.md"),
    });
    expect((await files.get("ws=w1&path=./notes/rules/cli.md")).status).toBe(404);
  });
});
