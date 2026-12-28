import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { execFileSync, execSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as gitMod from "../../src/repo/git";
import { gitBranch, gitStatus, getPrInfo, parseGitStatus, parsePrJson } from "../../src/repo/git";
import { GitScanner, type GitTarget } from "../../src/repo/scanner";

let repo: string;
let plain: string;

beforeAll(() => {
  repo = fs.mkdtempSync(path.join(os.tmpdir(), "git-test-repo-"));
  plain = fs.mkdtempSync(path.join(os.tmpdir(), "git-test-plain-"));
  execSync(
    "git init -q -b test-branch && git -c user.email=t@t -c user.name=t commit -q --allow-empty -m init",
    { cwd: repo },
  );
});

afterAll(() => {
  fs.rmSync(repo, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  fs.rmSync(plain, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
});

describe("gitStatus", () => {
  it("returns the branch and counts dirty files", async () => {
    expect(await gitBranch(repo)).toBe("test-branch");
    expect(await gitStatus(repo)).toEqual({ branch: "test-branch", dirty: 0, ahead: 0, behind: 0 });
    fs.writeFileSync(path.join(repo, "new.txt"), "x");
    expect((await gitStatus(repo))!.dirty).toBe(1);
  });

  it("reports a stale index entry without refreshing the index on disk", async () => {
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
    fs.writeFileSync(path.join(repo, "staged.txt"), "staged\n");
    const oid = git("hash-object", "-w", "--", "staged.txt").trim();
    // Cacheinfo creates an entry without cached working-tree stat data.
    git("update-index", "--add", "--cacheinfo", `100644,${oid},staged.txt`);
    const index = path.join(repo, ".git", "index");
    const before = fs.readFileSync(index);
    expect(await gitStatus(repo)).toMatchObject({ branch: "test-branch" });
    expect(fs.readFileSync(index).equals(before)).toBe(true);
  });

  it("returns null outside a repo and for missing directories", async () => {
    expect(await gitStatus(plain)).toBeNull();
    expect(await gitBranch("/definitely/not/here")).toBeNull();
  });
});

describe("parseGitStatus", () => {
  it("reads head, ahead/behind and entries from porcelain v2", () => {
    const text = [
      "# branch.oid abc",
      "# branch.head feat/x",
      "# branch.upstream origin/feat/x",
      "# branch.ab +2 -1",
      "1 .M N... 100644 100644 100644 a a src/a.ts",
      "? untracked.txt",
      "",
    ].join("\n");
    expect(parseGitStatus(text)).toEqual({ branch: "feat/x", dirty: 2, ahead: 2, behind: 1 });
  });

  it("reports a detached head as HEAD", () => {
    expect(parseGitStatus("# branch.head (detached)\n").branch).toBe("HEAD");
  });
});

describe("parsePrJson", () => {
  const base = { number: 42, url: "https://x/pull/42", title: "T", state: "OPEN", isDraft: false };

  it("maps state, draft and rolled-up checks", () => {
    expect(parsePrJson({ ...base, statusCheckRollup: [] })).toEqual({
      number: 42,
      url: "https://x/pull/42",
      title: "T",
      state: "open",
      draft: false,
      checks: null,
      base: null,
    });
    expect(parsePrJson({ ...base, baseRefName: "release" })?.base).toBe("release");
    expect(
      parsePrJson({
        ...base,
        isDraft: true,
        statusCheckRollup: [
          { status: "COMPLETED", conclusion: "SUCCESS" },
          { status: "IN_PROGRESS" },
        ],
      }),
    ).toMatchObject({ draft: true, checks: "pending" });
    expect(
      parsePrJson({
        ...base,
        state: "MERGED",
        statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS" }, { state: "FAILURE" }],
      }),
    ).toMatchObject({ state: "merged", checks: "failure" });
    expect(
      parsePrJson({
        ...base,
        state: "CLOSED",
        statusCheckRollup: [{ status: "COMPLETED", conclusion: "SKIPPED" }],
      }),
    ).toMatchObject({ state: "closed", checks: "success" });
  });

  it("rejects payloads without a url", () => {
    expect(parsePrJson({})).toBeNull();
    expect(parsePrJson(null)).toBeNull();
  });
});

describe("getPrInfo", () => {
  it("skips main/master/HEAD/no-branch without spawning gh", async () => {
    expect(await getPrInfo(repo, "main")).toBeNull();
    expect(await getPrInfo(repo, "master")).toBeNull();
    expect(await getPrInfo(repo, "HEAD")).toBeNull();
    expect(await getPrInfo(repo, null)).toBeNull();
  });
});

describe("GitScanner", () => {
  it("detects PR number and base changes and keeps null PR distinct from passing", async () => {
    const statusSpy = vi.spyOn(gitMod, "gitStatus").mockResolvedValue({
      branch: "feat/x",
      dirty: 0,
      ahead: 0,
      behind: 0,
    });
    const basePr: gitMod.PrInfo = {
      number: 10,
      url: "https://example.test/pull/10",
      title: "Same title",
      state: "open",
      draft: false,
      checks: "success",
      base: "main",
    };
    const prSpy = vi.spyOn(gitMod, "getPrInfo").mockResolvedValueOnce(basePr);
    try {
      const target: GitTarget = { cwd: repo, git: null, pr: null };
      const changes: Array<gitMod.PrInfo | null> = [];
      const scanner = new GitScanner(
        () => [target],
        (t) => changes.push(t.pr),
      );
      await scanner.scan();
      expect(changes).toEqual([basePr]);

      // Changing number alone triggers an update.
      const renumbered: gitMod.PrInfo = { ...basePr, number: 11 };
      prSpy.mockResolvedValueOnce(renumbered);
      scanner.requestPrRefresh(repo);
      await scanner.scan();
      expect(changes.at(-1)).toEqual(renumbered);

      // Changing base alone triggers an update.
      const retargeted: gitMod.PrInfo = { ...renumbered, base: "release" };
      prSpy.mockResolvedValueOnce(retargeted);
      scanner.requestPrRefresh(repo);
      await scanner.scan();
      expect(changes.at(-1)).toEqual(retargeted);

      // Moving to a branch with no PR clears pr to null (distinct from passing).
      statusSpy.mockResolvedValue({ branch: "feat/no-pr", dirty: 0, ahead: 0, behind: 0 });
      prSpy.mockResolvedValueOnce(null);
      await scanner.scan();
      expect(target.pr).toBeNull();
      expect(changes.at(-1)).toBeNull();
    } finally {
      statusSpy.mockRestore();
      prSpy.mockRestore();
    }
  });
});
