import * as fs from "node:fs";
import * as net from "node:net";
import { homedir } from "node:os";
import * as path from "node:path";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const exec = promisify(execFile);
const keys = ["pid", "bootId", "installedRepoDir", "label", "port", "baseDir", "releaseId"];
const generation = /^gen-[a-zA-Z0-9-]+$/;
const jobId = /^[a-zA-Z0-9-]{1,80}$/;
const layoutMarker = "instance-layout-v1";
const baselineArtifacts = [
  "server.js",
  "history-worker.js",
  "webview/index.html",
  "webview/manifest.webmanifest",
];
const artifacts = [...baselineArtifacts, "pi-extension.mjs"];

function atomicJson(file, value) {
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(value) + "\n", { mode: 0o600 });
  fs.renameSync(temporary, file);
}

function ownerOnly(dir) {
  try {
    fs.mkdirSync(dir, { mode: 0o700 });
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o777) !== 0o700)
    throw new Error("Invalid deployment directory: " + dir);
}

export function controlRequest(baseDir, msg, timeout = 1000) {
  return new Promise((resolve, reject) => {
    const socket = path.join(baseDir, "run/deploy.sock");
    const parent = fs.lstatSync(path.dirname(socket));
    const stat = fs.lstatSync(socket);
    if (
      !parent.isDirectory() ||
      parent.uid !== process.getuid() ||
      (parent.mode & 0o777) !== 0o700 ||
      !stat.isSocket() ||
      stat.uid !== process.getuid() ||
      (stat.mode & 0o777) !== 0o600
    )
      throw new Error("Invalid deploy control socket permissions");
    const client = net.createConnection(socket, () => client.write(JSON.stringify(msg) + "\n"));
    const timer = setTimeout(() => client.destroy(new Error("Deploy control timed out")), timeout);
    let body = "";
    client.setEncoding("utf8");
    client.on("data", (chunk) => {
      body += chunk;
      if (body.length > 8192) client.destroy(new Error("Invalid deploy control response"));
    });
    client.on("close", () => clearTimeout(timer));
    client.on("error", reject);
    client.on("end", () => {
      try {
        const value = JSON.parse(body);
        if (value.error) throw new Error(value.error);
        resolve(value);
      } catch (error) {
        reject(error);
      }
    });
  });
}

function identity(state) {
  return Object.fromEntries(keys.map((key) => [key, state[key]]));
}

function verifyIdentity(state, expected) {
  if (
    !state ||
    !Number.isInteger(state.pid) ||
    state.pid <= 1 ||
    typeof state.bootId !== "string" ||
    !state.bootId ||
    typeof state.sealed !== "boolean" ||
    !state.blockers ||
    typeof state.blockers !== "object" ||
    Array.isArray(state.blockers) ||
    Object.values(state.blockers).some((n) => !Number.isInteger(n) || n < 0) ||
    Object.entries(expected).some(([k, v]) => state[k] !== v)
  )
    throw new Error("Deploy target identity mismatch or unsupported control protocol");
}

function pointer(root, name, release) {
  if (!generation.test(release)) throw new Error("Invalid release ID");
  const temporary = path.join(root, `.${name}.${process.pid}`);
  fs.symlinkSync(release, temporary);
  fs.renameSync(temporary, path.join(root, name));
}

function readPointer(root, name) {
  const file = path.join(root, name);
  if (!fs.lstatSync(file, { throwIfNoEntry: false })) return null;
  const release = fs.readlinkSync(file);
  if (!generation.test(release) || !fs.lstatSync(path.join(root, release)).isDirectory())
    throw new Error(`Invalid ${name} release pointer`);
  return release;
}

const recoveryMessage =
  "Unresolved cutover: manually inspect transaction.json, current, and the target unit before recovery";

function assertNoTransaction(root) {
  if (fs.lstatSync(path.join(root, "transaction.json"), { throwIfNoEntry: false }))
    throw new Error(recoveryMessage);
}

// A stale nonterminal status survives a controller crash. Only route to a
// live job when the OS also reports that checkout's controller for this ID.
async function explainTransaction(repo, root) {
  let liveId;
  try {
    const file = path.join(root, "transaction.json");
    if (!fs.lstatSync(file).isFile()) throw new Error();
    const { id, candidate, prior, controllerPid } = JSON.parse(fs.readFileSync(file, "utf8"));
    if (
      typeof id !== "string" ||
      !jobId.test(id) ||
      candidate !== `gen-${id}` ||
      !generation.test(prior)
    )
      throw new Error();
    const statusFile = path.join(root, "jobs", id, "status.json");
    if (!fs.lstatSync(statusFile).isFile()) throw new Error();
    const status = JSON.parse(fs.readFileSync(statusFile, "utf8"));
    if (
      status.id !== id ||
      status.recoveryRequired ||
      !["waiting", "preflight", "restarting", "verifying", "rolling_back"].includes(status.phase)
    )
      throw new Error();
    const select =
      Number.isSafeInteger(controllerPid) && controllerPid > 1
        ? ["-p", String(controllerPid)]
        : ["-ax"];
    const { stdout } = await exec("/bin/ps", ["-ww", ...select, "-o", "command="], {
      timeout: 1500,
      maxBuffer: 32 * 1024 * 1024,
    });
    const script = ` ${path.join(repo, "scripts/deploy-controller.mjs")} `;
    if (
      stdout
        .trimEnd()
        .split("\n")
        .some(
          (line) =>
            line.endsWith(`${script}offline ${repo} ${id}`) ||
            line.endsWith(`${script}offline ${repo} ${id} verify`) ||
            line.replace(/ [1-9][0-9]*$/, "").endsWith(`${script}run ${repo} ${id}`),
        )
    )
      liveId = id;
  } catch {
    /* Missing evidence is not proof of an active controller. */
  }
  throw new Error(liveId ? `Cutover in progress: check deploy-status ${liveId}` : recoveryMessage);
}

function current(root) {
  return readPointer(root, "current") ?? "legacy";
}

// Run under the same checkout lock as stage/cutover. A job is deletable only
// with explicit terminal status; absence or an unreadable status never proves
// completion. The grace period leaves its diagnostics available for a day.
export async function gcReleases({
  root,
  now = Date.now(),
  listProcesses = async () => {
    const { stdout } = await exec("/bin/ps", ["-ww", "-axo", "pid=,command="], {
      maxBuffer: 32 * 1024 * 1024,
    });
    if (!stdout.trim()) throw new Error("Could not enumerate live release processes");
    return stdout;
  },
}) {
  root = fs.realpathSync(root);
  ownerOnly(root);
  if (fs.lstatSync(path.join(root, "transaction.json"), { throwIfNoEntry: false }))
    throw new Error("Unresolved cutover: do not prune until recovery is complete");
  const currentRelease = readPointer(root, "current");
  const previous = readPointer(root, "previous");
  const protectedReleases = new Set([currentRelease, previous]);
  for (const name of ["pre-layout-current", "pre-layout-previous"])
    protectedReleases.add(readPointer(root, name));
  const verified = new Map();
  const jobs = path.join(root, "jobs");
  ownerOnly(jobs);
  const finished = new Map();
  for (const item of fs.readdirSync(jobs, { withFileTypes: true })) {
    const { name } = item;
    if (!item.isDirectory() || !jobId.test(name)) continue;
    const file = path.join(jobs, name, "status.json");
    const ownReleases = [`gen-${name}`, `gen-${name}-prior`];
    try {
      const info = fs.lstatSync(file);
      if (!info.isFile()) throw new Error("invalid job status");
      const status = JSON.parse(fs.readFileSync(file, "utf8"));
      if (status.id !== name || status.recoveryRequired) throw new Error("job not proven finished");
      const healthy = status.phase === "succeeded" ? [status.candidate] : [];
      // Offline staging need not have observed a healthy prior service.
      if (
        status.phase === "rolled_back" ||
        (status.phase === "succeeded" && status.mode !== "offline")
      )
        healthy.push(status.prior);
      for (const release of healthy) {
        if (
          typeof release === "string" &&
          generation.test(release) &&
          release !== currentRelease &&
          fs.lstatSync(path.join(root, release), { throwIfNoEntry: false })?.isDirectory()
        ) {
          verified.set(release, Math.max(info.mtimeMs, verified.get(release) ?? 0));
        }
      }
      if (
        ["succeeded", "rolled_back", "failed", "cancelled", "timed_out"].includes(status.phase) &&
        now - info.mtimeMs >= 86_400_000
      ) {
        finished.set(name, ownReleases);
        continue;
      }
    } catch {
      /* Not proven finished. */
    }
    for (const release of ownReleases) protectedReleases.add(release);
  }
  // After a rollback both pointers can name the same generation. Retain a
  // known-good fallback, never a newer build that failed verification.
  if (!previous || previous === currentRelease) {
    const newestVerified = [...verified].sort((a, b) => b[1] - a[1])[0];
    if (newestVerified) protectedReleases.add(newestVerified[0]);
  }
  // start-server execs the absolute physical release path. Read the full
  // command line, on both launchd and systemd, without relying on a manager's
  // single MainPID (an old or independently launched process can outlive it).
  const processes = await listProcesses();
  const removed = { releases: [], jobs: [] };
  for (const [id, releases] of finished) {
    for (const release of releases) {
      if (
        protectedReleases.has(release) ||
        processes.includes(`${path.join(root, release)}${path.sep}`)
      )
        continue;
      const dir = path.join(root, release);
      if (!fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) continue;
      fs.rmSync(dir, { recursive: true });
      removed.releases.push(release);
    }
    // Keep ownership records while any associated generation may become
    // collectible later. Jobs with no staged directory can be removed now.
    if (
      releases.some((release) => fs.lstatSync(path.join(root, release), { throwIfNoEntry: false }))
    )
      continue;
    fs.rmSync(path.join(jobs, id), { recursive: true });
    removed.jobs.push(id);
  }
  return removed;
}

function requireLayoutBuild(dir) {
  if (!fs.lstatSync(path.join(dir, layoutMarker), { throwIfNoEntry: false })?.isFile())
    throw new Error(
      `Release ${dir} lacks the instance layout build marker. Build a compatible release before deploying (npm run build for dist/).`,
    );
}

function validateArtifacts(dir, manifest = artifacts) {
  for (const file of manifest)
    if (!fs.lstatSync(path.join(dir, file), { throwIfNoEntry: false })?.isFile())
      throw new Error(`Missing release artifact: ${file}`);
}

async function health(state, releaseDir) {
  const origin = `http://127.0.0.1:${state.port}`;
  const manifest = fs.readFileSync(path.join(releaseDir, "webview/manifest.webmanifest"));
  const icon = JSON.parse(manifest.toString()).icons?.find(({ src }) =>
    /^(?:\.\/|\/)?icons\/[\w.-]+$/.test(src),
  );
  if (!icon) throw new Error("Release has no public icon to verify");
  const iconPath = `/icons/${path.basename(icon.src)}`;
  for (const [url, expected] of [
    ["/manifest.webmanifest", manifest],
    [iconPath, fs.readFileSync(path.join(releaseDir, "webview", iconPath))],
  ]) {
    const response = await fetch(origin + url, {
      signal: AbortSignal.timeout(1000),
      redirect: "error",
    });
    if (!response.ok || !Buffer.from(await response.arrayBuffer()).equals(expected))
      throw new Error("Release static health check failed");
  }
}

export function serviceManager(label, repo, env = process.env) {
  switch ((env.YAAT_SERVICE_OS || process.platform).toLowerCase()) {
    case "linux":
      return linuxManager(label, repo, env.YAAT_SYSTEMCTL_BIN || "systemctl");
    case "darwin":
      return darwinManager(
        label,
        repo,
        env.YAAT_LAUNCHCTL_BIN || "launchctl",
        env.YAAT_UID || process.getuid(),
        path.join(
          env.YAAT_PLIST_DIR || path.join(homedir(), "Library/LaunchAgents"),
          `${label}.plist`,
        ),
      );
    default:
      throw new Error("Unsupported service manager");
  }
}

// Without a rollback socket, bind the reported manager PID to the physical
// generation start-server.sh execs; static bytes may match another release.
async function verifyProcessRelease(pid, directory) {
  const { stdout } = await exec("/bin/ps", ["-ww", "-p", String(pid), "-o", "command="], {
    timeout: 1500,
  });
  if (!stdout.trimEnd().endsWith(` ${path.join(directory, "server.js")}`))
    throw new Error("Service manager process does not run the rollback release");
}

function darwinManager(label, repo, bin, uid, plist) {
  const target = `gui/${uid}/${label}`;
  const launcher = path.join(repo, "scripts/start-server.sh");
  const inspect = async (allowUnloaded = false) => {
    let stdout;
    try {
      ({ stdout } = await exec(bin, ["print", target], { timeout: 1500 }));
    } catch (error) {
      // bootout unregisters a KeepAlive job. Other launchctl errors (including
      // a missing GUI domain) are not proof that it is safe to bootstrap.
      if (
        allowUnloaded &&
        error.code === 113 &&
        error.stderr?.includes(`Could not find service "${label}"`)
      )
        return null;
      throw error;
    }
    // launchctl indents nested dictionaries with additional tabs. Only trust
    // top-level fields, never a matching substring inside the environment.
    const fields = (key) =>
      [...stdout.matchAll(new RegExp(`^\\t${key} = (.*)$`, "gm"))].map((m) => m[1]);
    const programs = fields("program");
    if (
      !stdout.startsWith(`${target} = {\n`) ||
      programs.length !== 1 ||
      !(
        programs[0] === launcher ||
        (programs[0] === "/bin/bash" &&
          fields("arguments").length === 1 &&
          stdout.includes(`\n\targuments = {\n\t\t/bin/bash\n\t\t${launcher}\n\t}\n`))
      )
    )
      throw new Error("Service manager launcher does not match the installed checkout");
    return fields("pid");
  };
  const verifyPlist = async () => {
    const { stdout } = await exec("/usr/bin/plutil", ["-convert", "json", "-o", "-", plist], {
      timeout: 1500,
    });
    const { Label, Program, ProgramArguments: args } = JSON.parse(stdout);
    if (
      Label !== label ||
      !Array.isArray(args) ||
      (Program !== undefined && Program !== args[0]) ||
      !(
        (args.length === 1 && args[0] === launcher) ||
        (args.length === 2 && args[0] === "/bin/bash" && args[1] === launcher)
      )
    )
      throw new Error("Service plist launcher does not match the installed checkout");
  };
  return {
    async verifyLauncher(offline = false) {
      if (offline) await verifyPlist(); // Validate the registration we will reload before taking it down.
      await inspect(offline);
    },
    pid: async () => Number((await inspect(true))?.[0]) || undefined,
    async stop() {
      if (await inspect(true)) await exec(bin, ["bootout", target], { timeout: 30_000 });
    },
    async start() {
      await verifyPlist();
      await exec(bin, ["bootstrap", `gui/${uid}`, plist], { timeout: 30_000 });
    },
    async verify(pid, directory) {
      const pids = await inspect();
      if (pids.length !== 1 || !/^[1-9][0-9]*$/.test(pids[0]) || pids[0] !== String(pid))
        throw new Error("Service manager PID does not match the running server");
      if (directory) await verifyProcessRelease(pid, directory);
    },
    restart: () => exec(bin, ["kickstart", "-k", target], { timeout: 30_000 }),
  };
}

function linuxManager(label, repo, bin) {
  const unit = `${label}.service`;
  const show = async (prop) =>
    (
      await exec(bin, ["--user", "show", "--value", "-p", prop, unit], { timeout: 1500 })
    ).stdout.trim();
  const verifyLauncher = async () => {
    const launcher = await show("ExecStart");
    if (!launcher.startsWith(`{ path=${repo}/scripts/start-server.sh ;`))
      throw new Error("Service manager launcher does not match the installed checkout");
  };
  return {
    verifyLauncher,
    pid: async () => Number(await show("MainPID")) || undefined,
    stop: () => exec(bin, ["--user", "stop", unit], { timeout: 30_000 }),
    start: () => exec(bin, ["--user", "start", unit], { timeout: 30_000 }),
    async verify(pid, directory) {
      await verifyLauncher();
      if ((await show("MainPID")) !== String(pid))
        throw new Error("Service manager PID does not match the running server");
      if (directory) await verifyProcessRelease(pid, directory);
    },
    restart: () => exec(bin, ["--user", "restart", unit], { timeout: 30_000 }),
  };
}

function runNpm(repo, npm, args, signal, env = process.env) {
  return new Promise((resolve, reject) => {
    const child = spawn(npm, args, { cwd: repo, env, stdio: "inherit", signal });
    child.once("error", reject);
    child.once("close", (code) =>
      code === 0 ? resolve() : reject(new Error(`npm ${args.join(" ")} failed`)),
    );
  });
}

async function build(repo, dir, npm, signal) {
  const run = (workspace, extra = []) =>
    runNpm(repo, npm, ["run", "build", "-w", workspace, ...extra], signal, {
      ...process.env,
      YAAT_BUILD_OUT_DIR: dir,
    });
  await run("webview", ["--", "--outDir", path.join(dir, "webview")]);
  await run("service");
}

async function candidatePreflight(directory, baseDir, signal, installedRepoDir) {
  let stdout;
  let exit = 0;
  try {
    ({ stdout } = await exec(
      process.execPath,
      [
        "--permission",
        "--allow-fs-read=*",
        path.join(directory, "server.js"),
        "--doctor",
        "--json",
      ],
      {
        cwd: installedRepoDir,
        env: {
          ...process.env,
          AGENT_TEAM_BASE_DIR: baseDir,
          AGENT_TEAM_INSTALLED_REPO: installedRepoDir,
          NODE_OPTIONS: "",
          NODE_V8_COVERAGE: "",
          NODE_DISABLE_COMPILE_CACHE: "1",
        },
        timeout: 15_000,
        maxBuffer: 256 * 1024,
        signal,
      },
    ));
  } catch (error) {
    // Exit 1 may carry a structured startup blocker. Other exits, invalid JSON
    // or a missing completion marker fail closed without logging raw CLI output.
    if (error.code !== 1) throw new Error("Candidate offline preflight could not run");
    ({ stdout } = error);
    exit = 1;
  }
  try {
    const report = JSON.parse(stdout);
    const { startup, acpLocalAuth, acpRemoteAuth } = report.facts;
    if (
      startup?.value !== (exit ? "blocked" : "offline checks passed") ||
      acpRemoteAuth?.value !== "unverified offline" ||
      !Array.isArray(report.issues)
    )
      throw new Error();
    return { ok: exit === 0, startup, acpLocalAuth, acpRemoteAuth, issues: report.issues };
  } catch {
    throw new Error("Candidate offline preflight did not return a valid report");
  }
}

// No operation before the decision file changes either live release pointer or
// the service. Cancellation competes for that file with the cutover, not with
// a poll in another process. The external controller owns post-commit recovery.
export async function deploy({
  root,
  job,
  id,
  target,
  timeoutMs,
  offline = false,
  check,
  manager,
  stage,
  preflight = candidatePreflight,
  request = controlRequest,
  probe = health,
  now = () => performance.now(),
  pause = sleep,
}) {
  const deadline = offline ? Infinity : now() + timeoutMs;
  const journal = path.join(root, "transaction.json");
  const decision = path.join(job, "decision");
  let preflightReport;
  const write = (phase, fields = {}) =>
    atomicJson(path.join(job, "status.json"), {
      id,
      phase,
      mode: offline ? "offline" : undefined,
      preflight: preflightReport,
      ...fields,
    });
  const stopping = () => {
    try {
      if (fs.readFileSync(decision, "utf8") === "cancel\n") return "cancelled";
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    return now() >= deadline ? "timed_out" : null;
  };
  let old,
    prior,
    candidate,
    attemptedSeal = false,
    journalWritten = false,
    committed = false,
    handoff = false,
    released = false;
  const claim = () => {
    try {
      fs.writeFileSync(decision, "commit\n", { flag: "wx", mode: 0o600 });
      return true;
    } catch (error) {
      if (error.code === "EEXIST") return false;
      throw error;
    }
  };
  const recordTransaction = (before) => {
    atomicJson(journal, { id, candidate, prior, before, controllerPid: process.pid });
    journalWritten = true;
  };
  const stopped = () => (now() >= deadline ? "timed_out" : null);
  const rpc = (message, timeout) => request(target.baseDir, message, timeout);
  async function releaseBeforeHandoff() {
    const status = await rpc({ cmd: "unseal", ...identity(old), deployId: id });
    verifyIdentity(status, identity(old));
    if (status.sealed) throw new Error("Deployment admission is still sealed");
    released = true;
    if (journalWritten) {
      fs.unlinkSync(journal);
      journalWritten = false;
    }
  }
  try {
    assertNoTransaction(root);
    if (offline) {
      await manager.verifyLauncher(true);
      target = { ...target, baseDir: fs.realpathSync(target.baseDir) };
    }
    const before = current(root);
    const activeDirectory =
      before === "legacy" ? path.join(target.installedRepoDir, "dist") : path.join(root, before);
    requireLayoutBuild(activeDirectory);
    if (offline) {
      readPointer(root, "previous"); // Reject a damaged rollback pointer before taking down the service.
      if (before !== "legacy") validateArtifacts(activeDirectory, baselineArtifacts);
    } else {
      old = await rpc({ cmd: "status" });
      verifyIdentity(old, { ...target, releaseId: before });
      await manager.verify(old.pid);
    }
    if (stopping()) return write(stopping());
    candidate = `gen-${id}`;
    prior = before === "legacy" ? `gen-${id}-prior` : before;
    write("building", { candidate });
    const abort = new AbortController();
    const poll = setInterval(() => {
      if (stopping()) abort.abort();
    }, 100);
    try {
      if (check) await check(abort.signal);
      const directory = path.join(root, candidate);
      fs.mkdirSync(directory, { mode: 0o700 });
      await stage(directory, abort.signal);
      requireLayoutBuild(directory);
      validateArtifacts(directory);
      if (stopping()) return write(stopping(), { candidate });
      write("preflight", { candidate });
      preflightReport = await preflight(
        directory,
        target.baseDir,
        abort.signal,
        target.installedRepoDir,
      );
      if (!preflightReport.ok)
        throw new Error("Candidate offline preflight found a startup blocker");
      if (before === "legacy" && !stopping()) {
        requireLayoutBuild(activeDirectory);
        validateArtifacts(activeDirectory, baselineArtifacts);
        fs.cpSync(activeDirectory, path.join(root, prior), {
          recursive: true,
          errorOnExist: true,
          force: false,
        });
      }
    } finally {
      clearInterval(poll);
    }

    if (offline && !stopping()) {
      // A broken or absent old endpoint does not gate a maintenance cutover.
      // A responding server with another identity is positive evidence of a wrong target.
      const status = await rpc({ cmd: "status" }).catch(() => null);
      const expected = { ...target, releaseId: before };
      old = { ...expected, pid: await manager.pid().catch(() => undefined) };
      if (status && keys.every((key) => status[key] != null)) {
        if (Object.entries(expected).some(([key, value]) => status[key] !== value))
          throw new Error("Deploy target identity mismatch");
        if (Number.isSafeInteger(status.pid) && status.pid > 1) {
          if (old.pid && status.pid !== old.pid)
            throw new Error("Service manager PID does not match the running server");
          old.pid = status.pid;
          if (typeof status.bootId === "string") old.bootId = status.bootId;
        }
      }
      await manager.verifyLauncher(true);
      if (current(root) !== before) throw new Error("Current release changed before cutover");
      if (claim()) {
        recordTransaction(old);
        committed = true;
      }
    }
    while (!offline && !stopping()) {
      const status = await rpc({ cmd: "status" });
      verifyIdentity(status, identity(old));
      write("waiting", { candidate, blockers: status.blockers });
      if (!status.sealed && !Object.values(status.blockers).some(Boolean)) {
        attemptedSeal = true;
        const sealed = await rpc(
          { cmd: "seal", ...identity(old), deployId: id },
          Math.max(1, Math.min(10_000, deadline - now())),
        );
        verifyIdentity(sealed, identity(old));
        if (sealed.deployId === id && sealed.commitReady && !stopping()) {
          await manager.verify(old.pid);
          const check = await rpc({ cmd: "status" });
          verifyIdentity(check, identity(old));
          if (
            check.deployId === id &&
            check.commitReady &&
            check.leaseRemainingMs > 3000 &&
            current(root) === before &&
            !stopping()
          ) {
            // Claim the decision before asking the server to consume the lease.
            // No live pointer changes until it confirms the handoff.
            if (!claim()) break;
            recordTransaction(identity(old));
            if (stopped()) {
              await releaseBeforeHandoff();
              return write("timed_out");
            }
            const commit = await rpc(
              { cmd: "seal", ...identity(old), deployId: id, commit: true },
              Math.max(1, Math.min(1000, deadline - now())),
            );
            verifyIdentity(commit, identity(old));
            if (!commit.committed || commit.deployId !== id || stopped()) {
              await releaseBeforeHandoff();
              if (stopped()) return write("timed_out");
              fs.unlinkSync(decision);
              released = false;
              continue;
            }
            committed = true;
            break;
          }
          await rpc({ cmd: "unseal", ...identity(old), deployId: id });
        }
      }
      if (!stopping()) await pause(Math.min(500, Math.max(1, deadline - now())));
    }
    if (!committed) return write(stopping() ?? "cancelled", { candidate });

    write("restarting", { candidate, prior });
    if (offline) await manager.stop();
    pointer(root, "previous", prior);
    pointer(root, "current", candidate);
    handoff = true;

    let candidateIdentity;
    async function verify(release) {
      const until = now() + 15_000;
      let last;
      do {
        try {
          let status,
            socketless = false;
          try {
            status = await rpc({ cmd: "status" });
          } catch (error) {
            // Only an absent listener on rollback may use the supervised PID
            // instead. A reachable but wrong server must never pass this check.
            if (!offline || release !== prior || !["ENOENT", "ECONNREFUSED"].includes(error.code))
              throw error;
            const pid = await manager.pid();
            if (!Number.isSafeInteger(pid) || pid <= 1)
              throw new Error("No running rollback service");
            status = { ...target, releaseId: prior, pid };
            socketless = true;
          }
          if (!socketless) verifyIdentity(status, { ...target, releaseId: release });
          if (
            status.pid === old.pid ||
            (status.bootId !== undefined && status.bootId === old.bootId) ||
            (release === prior &&
              (status.pid === candidateIdentity?.pid ||
                (status.bootId !== undefined && status.bootId === candidateIdentity?.bootId)))
          )
            throw new Error("Server has not changed boot");
          const directory = path.join(root, release);
          if (socketless) await manager.verify(status.pid, directory);
          else await manager.verify(status.pid);
          if (release === candidate) candidateIdentity = identity(status);
          await probe(status, directory);
          return;
        } catch (error) {
          last = error;
        }
        await pause(250);
      } while (now() < until);
      throw last;
    }

    let failure;
    try {
      if (offline) await manager.start();
      else await manager.restart();
      write("verifying", { candidate, prior });
      await verify(candidate);
    } catch (error) {
      failure = error;
      write("rolling_back", { candidate, prior, error: error.message });
      await manager.verifyLauncher(offline);
      if (current(root) !== candidate)
        throw new Error("Current release changed during cutover; manual recovery required");
      pointer(root, "current", prior);
      if (offline) {
        await manager.stop();
        await manager.start();
      } else await manager.restart();
      await verify(prior);
    }
    fs.unlinkSync(journal);
    journalWritten = false;
    write(failure ? "rolled_back" : "succeeded", { candidate, prior, error: failure?.message });
  } catch (error) {
    let recoveryError;
    if (!offline && journalWritten && !handoff) {
      try {
        await releaseBeforeHandoff();
      } catch (failure) {
        recoveryError = failure;
      }
    }
    const stoppedPhase = !committed && !recoveryError && stopping();
    write(stoppedPhase || "failed", {
      candidate,
      prior,
      error: recoveryError
        ? `${error.message}; could not verify unseal: ${recoveryError.message}`
        : error.message,
      recoveryRequired: journalWritten,
    });
    if (!stoppedPhase) throw error;
  } finally {
    if (attemptedSeal && old && !handoff && !released && !journalWritten)
      await rpc({ cmd: "unseal", ...identity(old), deployId: id }).catch(() => {});
  }
}

async function main() {
  const [cmd, repoArg, id, seconds] = process.argv.slice(2);
  const repo = fs.realpathSync(repoArg);
  const control = path.join(repo, ".yaat");
  const root = path.join(control, "releases");
  if (cmd === "transaction") return explainTransaction(repo, root);
  if (cmd !== "gc" && !jobId.test(id ?? "")) throw new Error("Invalid deploy ID");
  const offline = cmd === "offline";
  if (offline) assertNoTransaction(root); // Before even creating the job tree.
  for (const name of ["releases", "deploy.lock"]) {
    const legacy = path.join(repo, ".agent-team", name);
    if (fs.lstatSync(legacy, { throwIfNoEntry: false }))
      throw new Error(
        `Legacy YAAT data at ${legacy}; run scripts/yaat-service.sh migrate-layout --check before continuing.`,
      );
  }
  ownerOnly(control);
  ownerOnly(root);
  const jobs = path.join(root, "jobs");
  ownerOnly(jobs);
  if (cmd === "gc") return console.log(JSON.stringify(await gcReleases({ root })));
  const job = path.join(jobs, id);
  if (cmd === "prepare") {
    fs.mkdirSync(job, { mode: 0o700 });
    atomicJson(path.join(job, "status.json"), { id, phase: "queued" });
    return;
  }
  if (!offline && !fs.lstatSync(job).isDirectory()) throw new Error("Invalid deployment job");
  if (cmd === "status")
    return console.log(fs.readFileSync(path.join(job, "status.json"), "utf8").trim());
  if (cmd === "cancel") {
    const state = JSON.parse(fs.readFileSync(path.join(job, "status.json")));
    if (!["queued", "building", "preflight", "waiting"].includes(state.phase))
      throw new Error(`Cannot cancel a ${state.phase} job`);
    fs.writeFileSync(path.join(job, "decision"), "cancel\n", { flag: "wx", mode: 0o600 });
    return console.log(`Cancellation requested: ${id}`);
  }
  if (["lock-failed", "launch-failed", "controller-failed"].includes(cmd)) {
    // The launchd wrapper also catches failures before deploy() starts. Never
    // overwrite a controller's diagnostics or its post-cutover recovery state.
    if (
      cmd === "controller-failed" &&
      JSON.parse(fs.readFileSync(path.join(job, "status.json"))).phase !== "queued"
    )
      return;
    return atomicJson(path.join(job, "status.json"), { id, phase: "failed", error: cmd });
  }
  if (
    offline
      ? seconds !== undefined && seconds !== "verify"
      : cmd !== "run" || !/^[1-9][0-9]*$/.test(seconds) || Number(seconds) > 86400
  )
    throw new Error("Invalid deploy command or timeout");
  const {
    AGENT_TEAM_BASE_DIR: base,
    AGENT_TEAM_PORT: port,
    YAAT_SERVICE_LABEL: label,
    YAAT_NPM_BIN: npm,
  } = process.env;
  if (
    !base ||
    !label ||
    !npm ||
    !/^[0-9]+$/.test(port ?? "") ||
    Number(port) < 1 ||
    Number(port) > 65535
  )
    throw new Error("Missing deployment target or pinned build tools");
  if (offline) {
    fs.mkdirSync(job, { mode: 0o700 });
    console.log(`Offline deploy job: ${id}. Check with deploy-status ${id}.`);
  }
  const target = {
    installedRepoDir: repo,
    baseDir: offline ? base : fs.realpathSync(base),
    port: Number(port),
    label,
  };
  await deploy({
    root,
    job,
    id,
    target,
    timeoutMs: Number(seconds) * 1000,
    offline,
    check:
      offline && seconds === "verify"
        ? async (signal) => {
            await runNpm(repo, npm, ["run", "check"], signal);
            await runNpm(repo, npm, ["test"], signal);
          }
        : undefined,
    manager: serviceManager(label, repo),
    stage: (dir, signal) => build(repo, dir, npm, signal),
  });
  if (offline) {
    const { phase } = JSON.parse(fs.readFileSync(path.join(job, "status.json")));
    if (phase !== "succeeded") throw new Error(`Offline deploy ${id}: ${phase}`);
    console.log(`Offline deploy ${id}: succeeded`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
