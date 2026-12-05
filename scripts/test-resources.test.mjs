import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempDisposableSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";

test(
  "another checkout waits for the owner and acquires the lock after a crash",
  { timeout: 10000 },
  async (t) => {
    using sandbox = mkdtempDisposableSync(join(tmpdir(), "yaat-test-lock-"));
    const module = new URL("./test-resources.mjs", import.meta.url).href;
    function runner(name, hold) {
      const cwd = join(sandbox.path, name);
      mkdirSync(cwd);
      const work = `import {existsSync} from "node:fs"; import {setTimeout} from "node:timers/promises";
        console.error("job started"); const deadline = Date.now()+8000;
        while (!existsSync("../release") && Date.now()<deadline) await setTimeout(25);`;
      const code = `import {withTestLock,jobPreload} from ${JSON.stringify(module)};
        import {spawn} from "node:child_process"; import {once} from "node:events";
        await withTestLock("browser", async () => {
          if (${hold}) await once(spawn(process.execPath,[...jobPreload(),"--input-type=module","-e",${JSON.stringify(work)}],
            {stdio:"inherit"}),"exit");
        });`;
      const child = spawn(process.execPath, ["--input-type=module", "-e", code], {
        cwd,
        env: {
          ...process.env,
          CI: "",
          YAAT_TEST_LOCK: "1",
          TMPDIR: sandbox.path,
          TMP: sandbox.path,
          TEMP: sandbox.path,
        },
        stdio: ["ignore", "ignore", "pipe"],
      });
      t.after(() => child.kill());
      const lines = createInterface({ input: child.stderr })[Symbol.asyncIterator]();
      return { child, line: async () => (await lines.next()).value, exit: once(child, "exit") };
    }
    const first = runner("first", true);
    assert.match(await first.line(), /acquired by .*first/);
    assert.equal(await first.line(), "job started");
    first.child.kill("SIGKILL");
    await first.exit;
    const second = runner("second", false);
    assert.match(await second.line(), /waiting for .*first/);
    writeFileSync(join(sandbox.path, "release"), "");
    assert.match(await second.line(), /acquired by .*second/);
    assert.equal((await second.exit)[0], 0);
  },
);
