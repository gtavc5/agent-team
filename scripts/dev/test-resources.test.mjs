import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import {
  browserWorkers,
  runBudgetedTasks,
  runParallelChecks,
  unsignedGitEnv,
} from "./test-resources.mjs";

test("a one-slot budget completes queued work after its reserved installer exits", async () => {
  const install = Promise.withResolvers();
  const result = runBudgetedTasks([{ slots: 2, run: () => 7 }], {
    budget: 1,
    reserved: install.promise,
  });
  install.resolve(0);
  assert.equal(await result, 7);
});

test("runParallelChecks executes real subprocesses and handles spawn errors without swallowing output", async () => {
  const sink = (target) => ({ write: (chunk) => target.push(String(chunk)) });
  const errOut = [];
  const errErr = [];
  const failCode = await runParallelChecks(
    [
      {
        name: "missing",
        command: join(tmpdir(), "yaat-no-such-binary-check"),
        args: [],
        cwd: process.cwd(),
      },
      {
        name: "nonzero",
        args: ["-e", 'process.stderr.write("boom"); process.exit(4);'],
        cwd: process.cwd(),
      },
    ],
    { label: "real", concurrency: 2, stdout: sink(errOut), stderr: sink(errErr) },
  );
  assert.equal(failCode, 1);
  const combinedErr = errErr.join("");
  assert.match(combinedErr, /\[missing\] failed \(/);
  assert.match(combinedErr, /\[nonzero\] failed \(exit 4\)\nboom\n/);
  assert.match(combinedErr, /\[real\] failed: missing, nonzero/);
});

test(
  "another checkout waits for the owner and acquires the lock after a crash",
  { timeout: 10000 },
  async (t) => {
    using sandbox = mkdtempDisposableSync(join(tmpdir(), "yaat-test-lock-"));
    const module = new URL("./test-resources.mjs", import.meta.url).href;
    const env = {
      ...process.env,
      CI: "",
      YAAT_TEST_LOCK: "1",
      TMPDIR: sandbox.path,
      TMP: sandbox.path,
      TEMP: sandbox.path,
    };
    const processes = [];
    function start(args, cwd, extra = {}) {
      const child = spawn(process.execPath, ["--input-type=module", ...args], {
        cwd,
        env: { ...env, ...extra },
        stdio: ["pipe", "ignore", "pipe"],
      });
      child.on("error", (error) => child.stderr.destroy(error));
      const closed = new Promise((resolve) => child.once("close", resolve));
      processes.push({ child, closed });
      const lines = createInterface({ input: child.stderr })[Symbol.asyncIterator]();
      return { child, closed, line: async () => (await lines.next()).value };
    }
    function runner(name, hold) {
      const cwd = join(sandbox.path, name);
      mkdirSync(cwd);
      const code = `import {withTestLock, jobPreload} from ${JSON.stringify(module)};
        import {once} from "node:events";
        await withTestLock("browser", async () => {
          if (${hold}) {
            console.error(JSON.stringify({ args: jobPreload(), lease: process.env.YAAT_TEST_JOB_LEASE }));
            process.stdin.resume();
            await once(process.stdin, "end");
          }
        });`;
      return start(["-e", code], cwd);
    }
    const kill = () => {
      for (const { child } of processes) child.kill("SIGKILL");
    };
    t.signal.addEventListener("abort", kill, { once: true });
    try {
      const first = runner("first", true);
      assert.match(await first.line(), /acquired by .*first/);
      const { args, lease } = JSON.parse(await first.line());
      // The test owns the job as a sibling so Windows can reap the runner
      // without closing libuv's job object for the lease holder.
      const job = start(
        [...args, "-e", 'console.error("job started"); process.stdin.resume();'],
        join(sandbox.path, "first"),
        { YAAT_TEST_JOB_LEASE: lease },
      );
      assert.equal(await job.line(), "job started");
      assert.equal(first.child.kill("SIGKILL"), true);
      await first.closed;
      const second = runner("second", false);
      assert.match(await second.line(), /waiting for .*first/);
      job.child.stdin.end();
      assert.equal(await job.closed, 0);
      assert.match(await second.line(), /acquired by .*second/);
      assert.equal(await second.closed, 0);
    } finally {
      kill();
      await Promise.all(processes.map(({ closed }) => closed));
      t.signal.removeEventListener("abort", kill);
    }
  },
);

test("unsignedGitEnv disables GPG signing without clobbering existing GIT_CONFIG entries", () => {
  const fresh = unsignedGitEnv({});
  assert.equal(fresh.GIT_CONFIG_COUNT, "2");
  assert.equal(fresh.GIT_CONFIG_KEY_0, "commit.gpgsign");
  assert.equal(fresh.GIT_CONFIG_VALUE_0, "false");
  assert.equal(fresh.GIT_CONFIG_KEY_1, "tag.gpgsign");
  assert.equal(fresh.GIT_CONFIG_VALUE_1, "false");
  assert.deepEqual(unsignedGitEnv(fresh), fresh);

  const appended = unsignedGitEnv({
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: "safe.directory",
    GIT_CONFIG_VALUE_0: "*",
    GIT_CONFIG_KEY_1: "commit.gpgSign",
    GIT_CONFIG_VALUE_1: "true",
  });
  assert.equal(appended.GIT_CONFIG_COUNT, "4");
  assert.equal(appended.GIT_CONFIG_KEY_0, "safe.directory");
  assert.equal(appended.GIT_CONFIG_VALUE_0, "*");
  assert.equal(appended.GIT_CONFIG_KEY_2, "commit.gpgsign");
  assert.equal(appended.GIT_CONFIG_VALUE_2, "false");
  assert.equal(appended.GIT_CONFIG_KEY_3, "tag.gpgsign");
  assert.equal(appended.GIT_CONFIG_VALUE_3, "false");
});

test("browserWorkers scales to 2 on 6-8 slot hosts and caps at 4", () => {
  assert.equal(browserWorkers(1), 1);
  assert.equal(browserWorkers(5), 1);
  assert.equal(browserWorkers(6), 2);
  assert.equal(browserWorkers(7), 2);
  assert.equal(browserWorkers(8), 2);
  assert.equal(browserWorkers(9), 3);
  assert.equal(browserWorkers(12), 4);
  assert.equal(browserWorkers(32), 4);
});
