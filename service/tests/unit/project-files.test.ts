// A project board reads files from its notes and repository.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import * as fs from "fs";
import * as http from "http";
import * as os from "os";
import * as path from "path";
import { Auth } from "../../src/server/auth";
import { HttpHandler } from "../../src/server/http";
import { execFileSync } from "child_process";
import { boardRef, findBySuffix, resolveProjectPath } from "../../src/project/paths";
import { listenOnLoopback, closeLoopback } from "./helpers/http-test-scenarios";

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

afterAll(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 }));

it("maps board paths and confines symlinks to the project", () => {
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

it("round-trips mixed-case board roots, including missing paths, without following escapes", async () => {
  const alias = path.join(base, "REPO");
  const source = path.join(root, "src", "a.cpp");
  const missing = path.join(root, "src", "new", "later.cpp");
  if (!fs.existsSync(alias)) {
    fs.mkdirSync(alias);
    expect(resolveProjectPath(source, alias, notes)).toBeNull();
    expect(boardRef(source, alias, notes)).toBe(source);
    expect(await findBySuffix("CLI.md", alias, notes)).toEqual([]);
    return;
  }
  expect(resolveProjectPath(source, alias, notes)).toBe(source);
  expect(resolveProjectPath(path.join(alias, "SRC", "new", "later.cpp"), root, notes)).toBe(
    missing,
  );
  expect(boardRef(missing, alias, notes)).toBe("src/new/later.cpp");
  expect(resolveProjectPath("OUT/new/file", alias, notes)).toBeNull();
  expect(await findBySuffix("CLI.md", alias, notes)).toEqual([
    { ref: "notes/rules/cli.md", abs: path.join(notes, "rules", "cli.md") },
  ]);
});

it("returns the working-tree spelling when only the index still uses the old case", async () => {
  const repo = path.join(base, "case-rename");
  writeFixtureFile(repo, "src/File.ts");
  execFileSync("git", ["init", "-q"], { cwd: repo });
  execFileSync("git", ["add", "src/File.ts"], { cwd: repo });
  const indexed = path.join(repo, "src", "File.ts");
  const actual = path.join(repo, "src", "file.ts");
  fs.renameSync(indexed, actual);
  const hits = await findBySuffix("File.ts", repo, notes);
  expect(hits).toEqual(fs.existsSync(indexed) ? [{ ref: "src/file.ts", abs: actual }] : []);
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

describe("project files over HTTP", () => {
  let server: http.Server;
  let url: string;

  beforeAll(async () => {
    const worktree = path.join(base, "worktree");
    const own = path.join(worktree, "own");
    writeFixtureFile(own, "notes/todo.md", "mine\n");
    const handler = new HttpHandler({
      auth: new Auth(() => null),
      webDir: base,
      uploadsDir: base,
      baseDir: base,
      cwdOf: (id) => ({ w1: worktree, w2: own, git: path.join(base, "WORKTREE") })[id],
      prBaseOf: () => "feature-base",
      projectOf: (id) => (id === "p1" ? { root, notesDir: notes } : undefined),
      notesOf: (id) => (id === "w1" || id === "w2" ? notes : undefined),
    });
    server = http.createServer((req, res) => handler.handle(req, res));
    url = `http://127.0.0.1:${await listenOnLoopback(server)}`;
  });
  afterAll(() => closeLoopback(server));

  async function json(route: string) {
    const response = await fetch(url + route);
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  }
  const get = (query: string) => json(`/api/file${query}`);
  it("maps absolute notes and retains the PR base for a directory alias", async () => {
    const worktree = path.join(base, "worktree");
    const alias = path.join(base, "WORKTREE");
    const note = path.join(base, "DATA", "notes", "rules", "cli.md");
    const res = await get(`?ws=w1&path=${encodeURIComponent(note)}`);
    if (!fs.existsSync(alias)) {
      expect(res.status).toBe(404);
      return;
    }
    expect(res.body.ref).toBe("notes/rules/cli.md");
    const git = (...args: string[]) => execFileSync("git", args, { cwd: worktree });
    git("init", "-q", "-b", "feature-base");
    git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "base");
    expect((await json(`/api/diff?ws=git&dir=${encodeURIComponent(worktree)}`)).body.base).toBe(
      "feature-base",
    );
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
