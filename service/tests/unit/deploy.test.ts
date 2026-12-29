import * as fs from "node:fs";
import * as path from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { DeployControl } from "../../src/server/deploy-control";
import { yaatLayout } from "../../src/storage/layout";
import {
  controlRequest,
  pruneReleases,
  readPointer,
  runDeploy,
} from "../../../scripts/ops/deploy.ts";
import { seedFile } from "./helpers/fs-test";
import { testDirectory } from "./helpers/temp-directory";

function releases() {
  const repo = fs.realpathSync(testDirectory("yd-"));
  const root = path.join(repo, ".yaat", "releases");
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  return { repo, root };
}

function testUnit(repo: string) {
  return {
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
  "sends minimal seal and unseal requests over the deploy socket when deferred cutover is cancelled",
  async () => {
    const { root, repo } = releases();
    const unit = testUnit(repo);
    const releaseId = "gen-current";
    const deployId = "next";
    await seedRelease(path.join(root, releaseId));
    fs.symlinkSync(releaseId, path.join(root, "current"));
    const control = new DeployControl(
      {
        installedRepoDir: repo,
        releaseId,
        baseDir: unit.instance.root,
        label: unit.label,
        port: Number(unit.port),
      },
      () => ({}),
      () => {
        seedFile(path.join(root, "cancel"), `${deployId}\n`);
        return Promise.resolve();
      },
      () => {},
    );
    onTestFinished(() => control.close());
    await control.listen();
    const { bootId } = control.status();
    const requests: unknown[] = [];

    const result = await runDeploy(
      unit,
      { id: deployId, mode: "deferred" },
      {
        stage: seedRelease,
        restart: () => Promise.reject(new Error("Cancelled deploy must not restart")),
        listProcesses: () => Promise.resolve(""),
        request: (base, msg, timeout) => {
          requests.push(msg);
          return controlRequest(base, msg, timeout);
        },
      },
    );

    expect(result.phase).toBe("cancelled");
    expect(requests).toEqual([
      { cmd: "status" },
      { cmd: "status" },
      { cmd: "seal", bootId, deployId },
      { cmd: "unseal", bootId, deployId },
    ]);
    expect(control.sealed).toBe(false);
    expect(readPointer(root, "current")).toBe(releaseId);
  },
);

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
    const unit = testUnit(repo);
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
