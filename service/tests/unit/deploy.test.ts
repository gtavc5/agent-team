import * as fs from "node:fs";
import * as path from "node:path";
import { expect, it } from "vitest";
import { yaatLayout } from "../../src/storage/layout";
import { pruneReleases, readPointer, runDeploy } from "../../../scripts/ops/deploy.ts";
import { seedFile } from "./helpers/fs-test";
import { testDirectory } from "./helpers/temp-directory";

function releases() {
  const repo = fs.realpathSync(testDirectory("yaat-deploy-"));
  const root = path.join(repo, ".yaat", "releases");
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  return { repo, root };
}

it.skipIf(process.platform === "win32")(
  "preserves live generations when pruning unused releases",
  async () => {
    const { root } = releases();
    for (const id of ["curr", "prev", "live", "old1", "old2"])
      seedFile(path.join(root, `gen-${id}/server.js`), id);
    const current = fs.existsSync(path.join(root, "gen-CURR")) ? "gen-CURR" : "gen-curr";
    fs.symlinkSync(current, path.join(root, "current"));
    fs.symlinkSync("gen-prev", path.join(root, "previous"));
    const liveDir = path.join(root, "gen-live");
    const alias = path.join(root, "gen-LIVE");
    const reported = fs.existsSync(alias) ? alias : liveDir;
    expect(
      await pruneReleases(root, () => Promise.resolve(`123 node ${reported}/server.js\n`)),
    ).toEqual(["gen-old1", "gen-old2"]);
    expect(fs.existsSync(liveDir)).toBe(true);
  },
);

function seedRelease(target: string) {
  for (const file of [
    "instance-layout-v1",
    "server.js",
    "history-worker.js",
    "pi-extension.mjs",
    "pi-deepseek-web.mjs",
    "managed-agents/researcher.md",
    "managed-agents/evidence-auditor.md",
    "pi-antigravity-acp.mjs",
    "pi-antigravity-acp-sdk.mjs",
    "agy-acp-supervisor.mjs",
    "agy-mcp-stdio.mjs",
    "agy-hook.mjs",
    "browser-bridge.mjs",
    "yaat-browser.mjs",
    "webview/index.html",
  ])
    seedFile(path.join(target, file), "new");
  seedFile(path.join(target, "webview/manifest.webmanifest"), '{"v":"new"}');
  return Promise.resolve();
}

it.skipIf(process.platform === "win32")(
  "retains the verified prior generation rather than the crashed candidate after recovery",
  async () => {
    const { root, repo } = releases();
    for (const rel of ["gen-v0", "gen-v1", "gen-crashed"]) await seedRelease(path.join(root, rel));
    fs.symlinkSync("gen-crashed", path.join(root, "current"));
    fs.symlinkSync("gen-v0", path.join(root, "previous"));
    seedFile(
      path.join(root, "state.json"),
      JSON.stringify({
        id: "crashed",
        phase: "restarting",
        mode: "force",
        updatedAt: "",
        candidate: "gen-crashed",
        prior: "gen-v1",
      }),
    );
    const unit = {
      os: process.platform === "darwin" ? "Darwin" : "Linux",
      repo,
      instance: yaatLayout(path.join(repo, "base")),
      label: "com.yaat.test",
      uid: "17",
      port: "19991",
      host: "127.0.0.1",
      unitDir: repo,
      plistDir: repo,
      systemctl: "systemctl",
      systemdRun: "systemd-run",
      launchctl: "launchctl",
      dryRun: false,
    } as const;
    const deps = {
      stage: seedRelease,
      restart: () => Promise.resolve(),
      verifyRelease: () => Promise.resolve(),
      listProcesses: () => Promise.resolve(""),
      request: () => Promise.reject(Object.assign(new Error("ENOENT"), { code: "ENOENT" })),
    };
    await expect(
      runDeploy(unit, { id: "off1", mode: "force", force: false }, deps),
    ).rejects.toThrow("did not finish");
    expect((await runDeploy(unit, { id: "v2", mode: "force" }, deps)).phase).toBe("succeeded");
    expect([readPointer(root, "current"), readPointer(root, "previous")]).toEqual([
      "gen-v2",
      "gen-v1",
    ]);
  },
);
