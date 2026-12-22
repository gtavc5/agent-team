import * as fs from "node:fs";
import * as path from "node:path";
import { expect, it } from "vitest";
import {
  AGY_DISABLE_AUTO_UPDATE_ENV,
  AGY_UPDATE_INTERVAL_MS,
  AgyUpdater,
  agySpawnCommand,
  applyAgySpawnEnv,
  inspectAcpRuntime,
} from "../../src/acp-provider/agy";
import { agyLaunch } from "../../src/acp-provider/home";
import { AcpQuotaSource, readAgyUsage } from "../../src/server/acp-quota-source";
import { ServerQuotaService } from "../../src/server/quota-service";
import { hostAgyLastCheckPath } from "../../src/storage/host-paths";
import { testDirectory } from "./helpers/temp-directory";

interface Invocation {
  args: string[];
  disableAutoUpdate: string | null;
  geminiHome: string | null;
  pid: number;
}

function makeAgyFixture(dir: string) {
  const isWin = process.platform === "win32";
  const binDir = path.join(dir, "bin");
  const stampFile = hostAgyLastCheckPath({ HOME: dir, USERPROFILE: dir });
  const versionFile = path.join(dir, "version.txt");
  const modeFile = path.join(dir, "mode.txt");
  const logFile = path.join(dir, "calls.jsonl");
  const scriptJs = path.join(dir, "agy-fixture.js");
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(path.dirname(stampFile), { recursive: true });
  fs.writeFileSync(versionFile, "1.5.30\n");
  fs.writeFileSync(modeFile, "ok");
  fs.writeFileSync(
    scriptJs,
    `
const fs = require("node:fs");
const args = process.argv.slice(2);
const record = {
  args,
  disableAutoUpdate: process.env.AGY_CLI_DISABLE_AUTO_UPDATE ?? null,
  geminiHome: process.env.GEMINI_HOME ?? null,
  pid: process.pid,
};
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(record) + "\\n");
if (args[0] === "--version") {
  process.stdout.write(fs.readFileSync(${JSON.stringify(versionFile)}, "utf8"));
  process.exit(0);
}
if (args[0] === "usage") {
  process.stdout.write(JSON.stringify({
    status: "SUCCESS",
    command: {
      name: "usage",
      data: {
        groups: [{ name: "Gemini Models", buckets: [{ window: "5h", remaining_fraction: 0.75 }] }],
      },
    },
  }));
  process.exit(0);
}
if (args[0] === "update") {
  const mode = fs.readFileSync(${JSON.stringify(modeFile)}, "utf8").trim();
  if (mode === "fail") {
    process.stderr.write("network offline\\n");
    process.exit(2);
  }
  if (mode.startsWith("sleep:")) {
    const ms = Number(mode.slice(6));
    setTimeout(() => process.exit(0), ms);
    return;
  }
  if (mode === "bump-version") {
    fs.writeFileSync(${JSON.stringify(versionFile)}, "1.5.29\\n");
  }
  process.stdout.write("Already on the latest version.\\n");
  process.exit(0);
}
process.exit(64);
`,
  );
  const cli = path.join(binDir, isWin ? "agy.cmd" : "agy");
  if (isWin) {
    fs.writeFileSync(cli, `@echo off\r\n"${process.execPath}" "${scriptJs}" %*\r\n`);
  } else {
    fs.writeFileSync(cli, `#!${process.execPath}\nrequire(${JSON.stringify(scriptJs)});\n`, {
      mode: 0o755,
    });
  }
  const env: NodeJS.ProcessEnv = {
    HOME: dir,
    USERPROFILE: dir,
    PATH: process.env.PATH,
    ComSpec: process.env.ComSpec,
    YAAT_AGY_BIN: cli,
    GEMINI_API_KEY: "offline-test-key",
  };
  const readCalls = (): Invocation[] =>
    fs.existsSync(logFile)
      ? fs
          .readFileSync(logFile, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as Invocation)
      : [];
  return { cli, env, stampFile, modeFile, versionFile, readCalls };
}

it("applies AGY_CLI_DISABLE_AUTO_UPDATE=true on win32 without mutating input or non-Windows env", () => {
  const base: NodeJS.ProcessEnv = { FOO: "bar" };
  expect(applyAgySpawnEnv(base, "win32")).toEqual({
    FOO: "bar",
    [AGY_DISABLE_AUTO_UPDATE_ENV]: "true",
  });
  expect(base[AGY_DISABLE_AUTO_UPDATE_ENV]).toBeUndefined();
  expect(applyAgySpawnEnv({ [AGY_DISABLE_AUTO_UPDATE_ENV]: "" }, "win32")).toEqual({
    [AGY_DISABLE_AUTO_UPDATE_ENV]: "true",
  });
  expect(applyAgySpawnEnv({ [AGY_DISABLE_AUTO_UPDATE_ENV]: "1" }, "win32")).toEqual({
    [AGY_DISABLE_AUTO_UPDATE_ENV]: "true",
  });
  expect(applyAgySpawnEnv({ [AGY_DISABLE_AUTO_UPDATE_ENV]: "TRUE" }, "win32")).toEqual({
    [AGY_DISABLE_AUTO_UPDATE_ENV]: "true",
  });
  expect(applyAgySpawnEnv({ [AGY_DISABLE_AUTO_UPDATE_ENV]: "false" }, "win32")).toEqual({
    [AGY_DISABLE_AUTO_UPDATE_ENV]: "false",
  });
  expect(applyAgySpawnEnv({ [AGY_DISABLE_AUTO_UPDATE_ENV]: "FALSE" }, "win32")).toEqual({
    [AGY_DISABLE_AUTO_UPDATE_ENV]: "FALSE",
  });
  expect(applyAgySpawnEnv(base, "darwin")).toEqual({ FOO: "bar" });
  expect(applyAgySpawnEnv(base, "linux")).toEqual({ FOO: "bar" });
});

it("formats Windows .cmd/.bat spawns safely and fails closed on metacharacters", () => {
  const cmd = "C:\\Program Files\\agy\\agy.cmd";
  expect(
    agySpawnCommand(cmd, ["usage", "--json"], { ComSpec: "C:\\Windows\\cmd.exe" }, "win32"),
  ).toEqual({
    command: "C:\\Windows\\cmd.exe",
    args: ["/d", "/s", "/c", `""${cmd}" usage --json"`],
    windowsVerbatimArguments: true,
  });
  expect(agySpawnCommand("C:\\bin\\agy.exe", ["update"], {}, "win32")).toEqual({
    command: "C:\\bin\\agy.exe",
    args: ["update"],
  });
  expect(agySpawnCommand("/usr/local/bin/agy", ["update"], {}, "darwin")).toEqual({
    command: "/usr/local/bin/agy",
    args: ["update"],
  });
  expect(agySpawnCommand('C:\\bad"path\\agy.cmd', ["update"], {}, "win32")).toBeNull();
  expect(agySpawnCommand("C:\\100%\\agy.cmd", ["update"], {}, "win32")).toBeNull();
  expect(agySpawnCommand(cmd, ["update&calc"], {}, "win32")).toBeNull();
});

it("wires spawn env through inspectAcpRuntime, readAgyUsage, and agyLaunch", async () => {
  const fixture = makeAgyFixture(testDirectory("agy-env-wiring-"));
  const expectedDefault = process.platform === "win32" ? "true" : null;

  expect(inspectAcpRuntime(fixture.env).ready).toBe(true);
  await readAgyUsage({ ...fixture.env, GEMINI_HOME: "/tmp/acp-home" });
  expect(fixture.readCalls()).toMatchObject([
    { args: ["--version"], disableAutoUpdate: expectedDefault },
    { args: ["usage", "--json"], disableAutoUpdate: expectedDefault, geminiHome: null },
  ]);

  const saved = process.env[AGY_DISABLE_AUTO_UPDATE_ENV];
  try {
    delete process.env[AGY_DISABLE_AUTO_UPDATE_ENV];
    const launched = agyLaunch(
      { command: fixture.cli, home: "/tmp/acp-home", credentialId: "id" },
      "default",
    );
    expect(launched.env[AGY_DISABLE_AUTO_UPDATE_ENV] ?? null).toBe(expectedDefault);
    expect(
      agyLaunch({ command: fixture.cli, home: "/tmp/acp-home", credentialId: "id" }, "default", {
        [AGY_DISABLE_AUTO_UPDATE_ENV]: "false",
      }).env[AGY_DISABLE_AUTO_UPDATE_ENV],
    ).toBe("false");
  } finally {
    if (saved === undefined) delete process.env[AGY_DISABLE_AUTO_UPDATE_ENV];
    else process.env[AGY_DISABLE_AUTO_UPDATE_ENV] = saved;
  }
});

it("skips on non-Windows, when fresh, or when binary is missing; runs when missing/stale/future timestamp", async () => {
  const fixture = makeAgyFixture(testDirectory("agy-updater-throttle-"));
  let nowMs = Math.floor(Date.now() / 1000) * 1000;
  const errors: unknown[] = [];

  const macUpdater = new AgyUpdater({
    platform: "darwin",
    now: () => nowMs,
    onError: (e) => errors.push(e),
  });
  expect(await macUpdater.maybeUpdate(fixture.env)).toBe(false);
  expect(fixture.readCalls()).toHaveLength(0);

  const updater = new AgyUpdater({
    platform: "win32",
    intervalMs: AGY_UPDATE_INTERVAL_MS,
    now: () => nowMs,
    onError: (e) => errors.push(e),
  });

  // Missing binary skips without consuming throttle window.
  expect(
    await updater.maybeUpdate({
      ...fixture.env,
      YAAT_AGY_BIN: path.join(path.dirname(fixture.cli), "missing"),
    }),
  ).toBe(false);
  expect(fixture.readCalls()).toHaveLength(0);

  // Fresh timestamp skips.
  fs.writeFileSync(fixture.stampFile, "");
  const freshSec = (nowMs - 60_000) / 1000;
  fs.utimesSync(fixture.stampFile, freshSec, freshSec);
  expect(await updater.maybeUpdate(fixture.env)).toBe(false);
  expect(fixture.readCalls()).toHaveLength(0);

  // Stale timestamp runs `agy update`, forces auto-update off, strips GEMINI_HOME, and updates timestamp.
  const staleSec = (nowMs - AGY_UPDATE_INTERVAL_MS - 1_000) / 1000;
  fs.utimesSync(fixture.stampFile, staleSec, staleSec);
  expect(
    await updater.maybeUpdate({
      ...fixture.env,
      GEMINI_HOME: "/tmp/isolated-acp-home",
      [AGY_DISABLE_AUTO_UPDATE_ENV]: "false",
    }),
  ).toBe(true);
  expect(fixture.readCalls()).toMatchObject([
    { args: ["update"], disableAutoUpdate: "true", geminiHome: null },
  ]);
  expect(Math.round(fs.statSync(fixture.stampFile).mtimeMs / 1000)).toBe(Math.round(nowMs / 1000));
  expect(errors).toEqual([]);

  // Same window skips via in-memory throttle even if timestamp is deleted.
  fs.unlinkSync(fixture.stampFile);
  expect(await updater.maybeUpdate(fixture.env)).toBe(false);
  expect(fixture.readCalls()).toHaveLength(1);

  // Future timestamp triggers once interval elapses.
  nowMs += AGY_UPDATE_INTERVAL_MS + 1_000;
  fs.writeFileSync(fixture.stampFile, "");
  const futureSec = (nowMs + 600_000) / 1000;
  fs.utimesSync(fixture.stampFile, futureSec, futureSec);
  expect(await updater.maybeUpdate(fixture.env)).toBe(true);
  expect(fixture.readCalls()).toHaveLength(2);
  expect(Math.round(fs.statSync(fixture.stampFile).mtimeMs / 1000)).toBe(Math.round(nowMs / 1000));
});

it("invalidates validVersion cache after a successful agy update", async () => {
  const fixture = makeAgyFixture(testDirectory("agy-updater-cache-"));
  expect(inspectAcpRuntime(fixture.env).ready).toBe(true);
  expect(fixture.readCalls()).toHaveLength(1);

  fs.writeFileSync(fixture.modeFile, "bump-version");
  const updater = new AgyUpdater({ platform: "win32", intervalMs: 1_000 });
  expect(await updater.maybeUpdate(fixture.env)).toBe(true);

  // Stub executable mtime/ino did not change, only version output did.
  expect(inspectAcpRuntime(fixture.env).ready).toBe(false);
  expect(fixture.readCalls().map((c) => c.args[0])).toEqual(["--version", "update", "--version"]);
});

it("deduplicates concurrent triggers into one child process", async () => {
  const fixture = makeAgyFixture(testDirectory("agy-updater-singleflight-"));
  fs.writeFileSync(fixture.modeFile, "sleep:120");
  const updater = new AgyUpdater({ platform: "win32", intervalMs: 60_000 });

  const first = updater.maybeUpdate(fixture.env);
  const second = updater.maybeUpdate(fixture.env);
  expect(updater.busy).toBe(true);
  expect(second).toBe(first);
  expect(await Promise.all([first, second])).toEqual([true, true]);
  expect(updater.busy).toBe(false);
  expect(fixture.readCalls()).toHaveLength(1);
});

it("isolates nonzero exit and timeout errors without touching last_check.timestamp", async () => {
  const fixture = makeAgyFixture(testDirectory("agy-updater-errors-"));
  const errors: string[] = [];
  const nowMs = Math.floor(Date.now() / 1000) * 1000;
  const staleSec = (nowMs - 120_000) / 1000;
  fs.writeFileSync(fixture.stampFile, "");
  fs.utimesSync(fixture.stampFile, staleSec, staleSec);
  fs.writeFileSync(fixture.modeFile, "fail");

  const updater = new AgyUpdater({
    platform: "win32",
    intervalMs: 60_000,
    timeoutMs: 5_000,
    now: () => nowMs,
    onError: (e) => errors.push(e instanceof Error ? e.message : String(e)),
  });

  expect(await updater.maybeUpdate(fixture.env)).toBe(false);
  expect(errors[0]).toContain("exit code 2");
  expect(errors[0]).toContain("network offline");
  expect(Math.round(fs.statSync(fixture.stampFile).mtimeMs / 1000)).toBe(staleSec);

  // Throttled within intervalMs after failure.
  expect(await updater.maybeUpdate(fixture.env)).toBe(false);
  expect(fixture.readCalls()).toHaveLength(1);

  // Timeout error is isolated without touching last_check.timestamp.
  fs.writeFileSync(fixture.modeFile, "sleep:5000");
  const timeoutUpdater = new AgyUpdater({
    platform: "win32",
    intervalMs: 60_000,
    timeoutMs: 150,
    now: () => nowMs,
    onError: (e) => errors.push(e instanceof Error ? e.message : String(e)),
  });
  expect(await timeoutUpdater.maybeUpdate(fixture.env)).toBe(false);
  expect(errors[1]).toContain("timed out");
  expect(Math.round(fs.statSync(fixture.stampFile).mtimeMs / 1000)).toBe(staleSec);
});

it("aborts an in-flight update cleanly on close without error or timestamp touch", async () => {
  const fixture = makeAgyFixture(testDirectory("agy-updater-abort-"));
  const errors: unknown[] = [];
  fs.writeFileSync(fixture.modeFile, "sleep:10000");
  const updater = new AgyUpdater({
    platform: "win32",
    intervalMs: 60_000,
    timeoutMs: 30_000,
    onError: (e) => errors.push(e),
  });

  const pending = updater.maybeUpdate(fixture.env);
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline && !fixture.readCalls().some((c) => c.args[0] === "update")) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  await updater.close();
  expect(await pending).toBe(false);
  expect(errors).toEqual([]);
  expect(fs.existsSync(fixture.stampFile)).toBe(false);
  expect(await updater.maybeUpdate(fixture.env)).toBe(false);
  expect(fixture.readCalls()).toHaveLength(1);
});

it("triggers AgyUpdater non-blockingly from AcpQuotaSource.fetchQuota and closes it cleanly", async () => {
  const fixture = makeAgyFixture(testDirectory("agy-quota-updater-"));
  const savedKeys = ["HOME", "USERPROFILE", "YAAT_AGY_BIN", "GEMINI_API_KEY"] as const;
  const saved = new Map(savedKeys.map((k) => [k, process.env[k]]));
  try {
    for (const k of savedKeys) {
      if (fixture.env[k] === undefined) delete process.env[k];
      else process.env[k] = fixture.env[k];
    }
    fs.writeFileSync(fixture.modeFile, "sleep:10000");
    const errors: unknown[] = [];
    const updater = new AgyUpdater({
      platform: "win32",
      intervalMs: 60_000,
      onError: (e) => errors.push(e),
    });
    const source = new AcpQuotaSource(
      () => true,
      () => true,
      updater,
    );

    const started = Date.now();
    const snapshot = await source.fetchQuota(undefined, new AbortController().signal);
    const elapsed = Date.now() - started;
    expect(snapshot.availability).toBe("available");
    expect(elapsed).toBeLessThan(5_000);
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline && !fixture.readCalls().some((c) => c.args[0] === "update")) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    await source.close();
    expect(errors).toEqual([]);
    expect(fixture.readCalls().some((c) => c.args[0] === "usage")).toBe(true);
    expect(fixture.readCalls().some((c) => c.args[0] === "update")).toBe(true);

    // Aborted quota signal does not launch an update.
    const abortUpdater = new AgyUpdater({
      platform: "win32",
      intervalMs: 60_000,
      onError: (e) => errors.push(e),
    });
    const abortedSource = new AcpQuotaSource(
      () => true,
      () => true,
      abortUpdater,
    );
    const before = fixture.readCalls().length;
    await expect(abortedSource.fetchQuota(undefined, AbortSignal.abort())).rejects.toThrow();
    await abortedSource.close();
    expect(fixture.readCalls().length).toBe(before);
  } finally {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

it("triggers AgyUpdater from ServerQuotaService.refresh even when agy is below minimum version and exposes separate deploy blocker", async () => {
  const dir = testDirectory("agy-service-unready-");
  const fixture = makeAgyFixture(dir);
  fs.writeFileSync(fixture.versionFile, "1.5.29\n");
  fs.writeFileSync(fixture.modeFile, "sleep:10000");

  const savedKeys = ["HOME", "USERPROFILE", "YAAT_AGY_BIN", "GEMINI_API_KEY"] as const;
  const saved = new Map(savedKeys.map((k) => [k, process.env[k]]));
  try {
    for (const k of savedKeys) {
      if (fixture.env[k] === undefined) delete process.env[k];
      else process.env[k] = fixture.env[k];
    }
    expect(inspectAcpRuntime(process.env).ready).toBe(false);
    const errors: unknown[] = [];
    const updater = new AgyUpdater({
      platform: "win32",
      intervalMs: 60_000,
      onError: (e) => errors.push(e),
    });
    const service = new ServerQuotaService({
      geminiPriority: () => undefined,
      hasCodexQuota: () => false,
      hasAcpQuota: () => true,
      dispatchAllowed: () => true,
      isClosing: () => false,
      hasClients: () => false,
      piHomeDir: dir,
      hostPiAgentDir: dir,
      agyUpdater: updater,
      broadcastQuota: () => {},
    });

    service.refresh({ force: false });
    const deadline = Date.now() + 5_000;
    while (
      Date.now() < deadline &&
      (service.inFlight || !fixture.readCalls().some((c) => c.args[0] === "update"))
    ) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(service.inFlight).toBe(false);
    expect(service.agyUpdateInFlight).toBe(true);
    expect(fixture.readCalls().some((c) => c.args[0] === "update")).toBe(true);

    await service.close();
    expect(service.agyUpdateInFlight).toBe(false);
    expect(errors).toEqual([]);
  } finally {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});
