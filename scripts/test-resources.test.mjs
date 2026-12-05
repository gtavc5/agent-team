import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { runCiTestPhases } from "./test-resources.mjs";

test("CI starts Chromium after install, units, tooling and offline migration finish", async () => {
  const install = Promise.withResolvers();
  const units = Promise.withResolvers();
  const tooling = Promise.withResolvers();
  const migration = Promise.withResolvers();
  const log = [];
  const result = runCiTestPhases(
    {
      chromiumReady: install.promise,
      units: () => units.promise,
      tooling: () => tooling.promise,
      offlineMigration: () => {
        log.push("migration");
        return migration.promise;
      },
      browser: () => {
        log.push("browser");
        return 0;
      },
      journeys: () => {
        log.push("journeys");
        return 0;
      },
    },
    true,
  );
  for (const phase of [install, units, tooling]) {
    assert.deepEqual(log, []);
    phase.resolve(0);
    await new Promise(setImmediate);
  }
  assert.deepEqual(log, ["migration"]);
  migration.resolve(0);
  assert.equal(await result, 0);
  assert.deepEqual(log, ["migration", "browser", "journeys"]);
});

test("local CI drains units before tooling and stops on failure", async () => {
  const units = Promise.withResolvers();
  const log = [];
  const result = runCiTestPhases(
    {
      chromiumReady: Promise.resolve(0),
      units: () => units.promise,
      tooling: () => {
        log.push("tooling");
        return 1;
      },
      offlineMigration: () => assert.fail("Migration should stop after a tooling failure"),
      browser: () => assert.fail("Browser should stop after a tooling failure"),
      journeys: () => assert.fail("Journeys should stop after a tooling failure"),
    },
    false,
  );
  await new Promise(setImmediate);
  assert.deepEqual(log, []);
  units.resolve(0);
  assert.equal(await result, 1);
  assert.deepEqual(log, ["tooling"]);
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
