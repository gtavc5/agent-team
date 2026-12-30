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
import {
  assertRegisteredTarget,
  plistPath,
  renderLinuxUnit,
  renderPlist,
  restartService,
  serviceEnv,
} from "../../../scripts/ops/unit.ts";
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

it.skipIf(process.platform === "win32").each([
  { mode: "force", linked: false },
  { mode: "deferred", linked: true },
] as const)(
  "$mode preserves an owner-customized registration (linked: $linked)",
  async ({ mode, linked }) => {
    const { root, repo } = releases();
    const calls = path.join(repo, "manager-calls");
    const manager = path.join(repo, "manager");
    const unit = { ...testUnit(repo), systemctl: manager, launchctl: manager };
    seedFile(
      manager,
      `#!/bin/sh
printf '%s\\n' "$*" >> "\${0%/*}/manager-calls"
case "$1" in
  bootout) touch "\${0%/*}/unloaded";;
  print) [ ! -f "\${0%/*}/unloaded" ];;
esac
`,
    );
    fs.chmodSync(manager, 0o700);
    const isMac = unit.os === "Darwin";
    const file = isMac ? plistPath(unit) : path.join(repo, `${unit.label}.service`);
    const installed = linked ? path.join(repo, "owner-registration") : file;
    const ownerUnit = { ...unit, host: "0.0.0.0" };
    const contents = isMac
      ? renderPlist(
          unit.label,
          ["/bin/bash", path.join(repo, "scripts/start-server.sh")],
          { ...serviceEnv(ownerUnit), OWNER_SETTING: "keep" },
          "<key>ProcessType</key><string>Background</string>\n<key>ThrottleInterval</key><integer>19</integer>",
        )
      : renderLinuxUnit(ownerUnit).replace(
          "RestartSec=3",
          "# Owner-tuned restart policy\nRestartSec=19\nEnvironment=OWNER_SETTING=keep",
        );
    seedFile(installed, contents);
    if (linked) fs.symlinkSync(path.basename(installed), file);
    const releaseId = "gen-current";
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
      () => Promise.resolve(),
      () => {},
    );
    onTestFinished(() => control.close());
    await control.listen();

    const result = await runDeploy(
      unit,
      { id: "next", mode, quiet: true },
      {
        stage: seedRelease,
        restart: () => restartService(unit, process.env, undefined, true),
        verifyRegistration: () => assertRegisteredTarget(unit),
        verifyRelease: () => Promise.resolve(),
        listProcesses: () => Promise.resolve(""),
      },
    );

    expect(result.phase).toBe("succeeded");
    expect(readPointer(root, "current")).toBe("gen-next");
    expect(fs.readFileSync(installed, "utf8")).toBe(contents);
    if (linked) expect(fs.readlinkSync(file)).toBe(path.basename(installed));
    const job = `gui/${unit.uid}/${unit.label}`;
    expect(fs.readFileSync(calls, "utf8")).toBe(
      isMac ? `print ${job}\nkickstart -k ${job}\n` : `--user restart ${unit.label}.service\n`,
    );
  },
);

it.skipIf(process.platform === "win32")(
  "rejects mismatched systemd targets even when old identity strings remain",
  () => {
    const { repo } = releases();
    const unit = { ...testUnit(repo), os: "Linux" as const };
    const file = path.join(repo, `${unit.label}.service`);
    const contents = renderLinuxUnit(unit);
    for (const directive of [
      'Environment="YAAT_SERVICE_LABEL=someone-else"',
      'Environment="AGENT_TEAM_BASE_DIR=/wrong-instance"',
      'Environment="AGENT_TEAM_PORT=20000"',
      "ExecStart=\nExecStart=/wrong-checkout/scripts/start-server.sh",
    ]) {
      seedFile(file, contents.replace("[Install]", `${directive}\n\n[Install]`));
      expect(() => assertRegisteredTarget(unit)).toThrow(
        "does not match this checkout and instance",
      );
    }
    seedFile(
      file,
      contents.replace(
        `Environment="AGENT_TEAM_PORT=${unit.port}"`,
        `# Environment="AGENT_TEAM_PORT=${unit.port}"`,
      ),
    );
    expect(() => assertRegisteredTarget(unit)).toThrow("does not match this checkout and instance");
    fs.unlinkSync(file);
    fs.symlinkSync(repo, file);
    expect(() => assertRegisteredTarget(unit)).toThrow("Expected a regular service file");
  },
);

it.skipIf(process.platform !== "darwin")(
  "rejects a launchd Program overriding the registered launcher",
  () => {
    const { repo } = releases();
    const unit = testUnit(repo);
    seedFile(
      plistPath(unit),
      renderPlist(
        unit.label,
        ["/bin/bash", path.join(repo, "scripts/start-server.sh")],
        serviceEnv(unit),
        "<key>Program</key><string>/wrong-checkout/scripts/start-server.sh</string>",
      ),
    );
    expect(() => assertRegisteredTarget(unit)).toThrow("does not match this checkout and instance");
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
