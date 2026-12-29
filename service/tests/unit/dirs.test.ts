import { describe, it, expect, beforeAll, afterAll } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { completeDirs, ensureProjectDir, resolveWorkspacePath } from "../../src/repo/dirs";

let root: string;

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "dirs-test-"));
  for (const d of ["alpha", "alps", "beta", ".hidden"]) {
    fs.mkdirSync(path.join(root, d));
  }
  fs.writeFileSync(path.join(root, "alpine.txt"), "not a dir");
  fs.mkdirSync(path.join(root, "alpha", "nested"));
});

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
});

describe("completeDirs", () => {
  it("lists all visible directories for a trailing-slash prefix", () => {
    const dirs = completeDirs(root + path.sep);
    expect(dirs).toEqual([
      path.join(root, "alpha") + path.sep,
      path.join(root, "alps") + path.sep,
      path.join(root, "beta") + path.sep,
    ]);
  });

  it("filters by partial name and excludes files", () => {
    const dirs = completeDirs(path.join(root, "alp"));
    // "alpine.txt" is a file and must not appear even though it matches.
    expect(dirs).toEqual([path.join(root, "alpha") + path.sep, path.join(root, "alps") + path.sep]);
  });

  it("completes a directory prefix only when its spelling resolves on this volume", () => {
    const names = completeDirs(path.join(root, "ALP")).map((p) => path.basename(p));
    expect(names).toEqual(fs.existsSync(path.join(root, "ALPHA")) ? ["alpha", "alps"] : []);
  });

  it("shows hidden directories only when the partial starts with a dot", () => {
    expect(completeDirs(root + path.sep)).not.toContain(path.join(root, ".hidden") + path.sep);
    expect(completeDirs(path.join(root, ".hi"))).toEqual([path.join(root, ".hidden") + path.sep]);
  });

  it("descends into subdirectories", () => {
    expect(completeDirs(path.join(root, "alpha") + path.sep)).toEqual([
      path.join(root, "alpha", "nested") + path.sep,
    ]);
  });

  it("returns [] for nonexistent parents and relative paths", () => {
    expect(completeDirs("/definitely/not/a/real/path/x")).toEqual([]);
    expect(completeDirs("relative/path")).toEqual([]);
  });

  it("expands ~ to the home directory", () => {
    const dirs = completeDirs("~/");
    expect(dirs.every((d) => d.startsWith(os.homedir() + path.sep))).toBe(true);
  });
});

describe("resolveWorkspacePath", () => {
  it("accepts existing directories and normalizes the path", () => {
    expect(resolveWorkspacePath(root + "/alpha/")).toBe(path.join(root, "alpha"));
    expect(resolveWorkspacePath(`${root}/alpha/../beta`)).toBe(path.join(root, "beta"));
  });

  it("rejects files, missing paths, relative paths, and empty input", () => {
    expect(resolveWorkspacePath(path.join(root, "alpine.txt"))).toBeNull();
    expect(resolveWorkspacePath(path.join(root, "nope"))).toBeNull();
    expect(resolveWorkspacePath("relative")).toBeNull();
    expect(resolveWorkspacePath("  ")).toBeNull();
  });

  it("expands ~", () => {
    expect(resolveWorkspacePath("~")).toBe(os.homedir());
  });
});

describe("ensureProjectDir", () => {
  it("uses an existing directory without recreating it", () => {
    const dir = path.join(root, "alpha");
    expect(ensureProjectDir(`  ${dir}${path.sep}  `)).toEqual({ path: dir, created: false });
  });

  it("creates no parents and leaves files in place", () => {
    const missing = path.join(root, "srcc");
    const file = path.join(root, "alpine.txt");
    expect(ensureProjectDir(path.join(missing, "x"))).toEqual({
      error: `Parent directory does not exist: ${missing}`,
    });
    expect(ensureProjectDir(path.join(file, "x"))).toEqual({
      error: `Parent is not a directory: ${file}`,
    });
    expect(ensureProjectDir(file)).toEqual({ error: `Not a directory: ${file}` });
    expect(fs.existsSync(missing)).toBe(false);
    expect(fs.readFileSync(file, "utf8")).toBe("not a dir");
  });

  it("follows a directory symlink but preserves a dangling one", () => {
    const target = fs.mkdtempSync(path.join(root, "link-target-"));
    const link = path.join(root, "dir-link");
    fs.symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");
    expect(ensureProjectDir(link)).toEqual({ path: link, created: false });
    const alias = path.join(root, "DIR-LINK");
    expect(resolveWorkspacePath(alias)).toBe(fs.existsSync(alias) ? link : null);
    fs.rmdirSync(target);
    expect(ensureProjectDir(link)).toEqual({ error: `Not a directory: ${link}` });
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
    expect(fs.existsSync(target)).toBe(false);
  });
});
