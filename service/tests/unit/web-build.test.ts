import { spawn } from "node:child_process";
import * as fs from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { beforeEach, expect, it } from "vitest";
import { publishProductionUi } from "../../../scripts/ops/deploy.ts";
import { readUiRelease, uiReleaseDir } from "../../src/storage/ui-release";
import { seedFile, read } from "./helpers/fs-test";
import { testDirectory } from "./helpers/temp-directory";

const script = resolve(__dirname, "../../../scripts/build-web.mjs");
let publish: (dir: string, build: (stage: string) => void) => string;
let repo: string;
let web: string;

beforeEach(async () => {
  ({ publish } = (await import(script)) as { publish: typeof publish });
  repo = fs.realpathSync.native(testDirectory("ui publish "));
  web = join(repo, "dist/webview");
});

function bundle(stage: string, content: string) {
  seedFile(join(stage, "index.html"), '<head><script src="./assets/app.js"></script></head>');
  seedFile(join(stage, "assets/app.js"), content);
}

function build(content: string) {
  return publish(web, (stage) => bundle(stage, content));
}

it("publishes through a checkout alias but rejects symlinked output directories", () => {
  const alias = join(testDirectory("alias-"), "checkout");
  fs.symlinkSync(repo, alias, "junction");
  const target = join(alias, "dist/webview");
  const buildThroughAlias = () => publish(target, (stage) => bundle(stage, "linked"));
  const id = buildThroughAlias();
  const nextId = buildThroughAlias();
  expect(id).toMatch(/^[a-f0-9]{16}$/);
  expect(nextId).toMatch(/^[a-f0-9]{16}$/);
  expect(nextId).not.toBe(id);
  expect(readUiRelease(web)?.buildId).toBe(nextId);
  const redirected = join(repo, "redirected");
  fs.symlinkSync(join(repo, "dist"), redirected, "junction");
  expect(() => publish(join(redirected, "webview"), (stage) => bundle(stage, "unsafe"))).toThrow(
    "Invalid output directory",
  );
  expect(readUiRelease(web)?.buildId).toBe(nextId);
});

it("keeps the last complete release on failure and refuses corrupt history", () => {
  const first = build("first");
  expect(first).toMatch(/^[a-f0-9]{16}$/);
  expect(build("first")).not.toBe(first);
  const latest = readUiRelease(web)!.buildId;
  for (const name of ["assets/app.js", "replay.jsonl"]) {
    expect(() =>
      publish(web, (stage) => {
        bundle(stage, "broken");
        if (name === "replay.jsonl") seedFile(join(stage, name), "private");
        else fs.unlinkSync(join(stage, name));
      }),
    ).toThrow();
    expect(readUiRelease(web)?.buildId).toBe(latest);
    expect(read(join(uiReleaseDir(web, latest), "assets/app.js"))).toBe("first");
  }
  const pointer = seedFile(join(web, ".current.json"), '{"previous":[]}');
  expect(() => build("next")).toThrow();
  expect(read(pointer)).toBe('{"previous":[]}');
});

it("retains chunks for thirty minutes from retirement and at least two prior builds", () => {
  const ids = ["a", "b", "c", "d"].map(build);
  const list = () => fs.readdirSync(join(web, ".releases")).sort();
  expect(list()).toEqual([...ids].sort());
  const current = readUiRelease(web)!;
  for (const item of current.previous) item.retiredAt = Date.now() - 31 * 60_000;
  seedFile(join(web, ".current.json"), JSON.stringify(current));
  const next = build("e");
  expect(list()).toEqual([...ids.slice(-2), next].sort());
});

it.skipIf(process.platform === "win32")(
  "publishes only to the locked current generation and follows its rollback",
  async () => {
    const root = join(repo, ".yaat/releases");
    const pointer = join(root, "current");
    function select(id: string) {
      fs.rmSync(pointer, { force: true });
      fs.symlinkSync(id, pointer);
    }
    for (const id of ["gen-old", "gen-next"]) {
      seedFile(join(root, id, "ui-release-v1"), "");
      seedFile(join(root, id, "webview/index.html"), id);
    }
    select("gen-old");
    const old = join(root, "gen-old/webview");
    const id = await publishProductionUi(repo, (dir) =>
      publish(dir, (stage) => bundle(stage, "overlay")),
    );
    expect(read(join(old, "index.html"))).toBe("gen-old");
    expect(readUiRelease(old)?.buildId).toEqual(id);
    select("gen-next");
    expect(await publishProductionUi(repo, readUiRelease)).toBeNull();
    select("gen-old");
    expect((await publishProductionUi(repo, readUiRelease))?.buildId).toBe(id);
    select("gen-missing");
    await expect(publishProductionUi(repo, readUiRelease)).rejects.toThrow("Invalid current");
    expect(fs.existsSync(web)).toBe(false);
  },
);

it("releases the SQLite lock after a crash and serializes concurrent builds", async () => {
  function run(name: string, delay: number) {
    const child = spawn(process.execPath, [
      "--input-type=module",
      "-e",
      `
      import {publish} from ${JSON.stringify(pathToFileURL(script).href)};
      import fs from "node:fs";
      publish(${JSON.stringify(web)}, stage => {
        console.log("locked");
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,${delay});
        fs.writeFileSync(stage+"/index.html",'<head><script src="./app.js"></script></head>');
        fs.writeFileSync(stage+"/app.js","${name}");
      });`,
    ]);
    let errors = "";
    child.stderr.on("data", (chunk) => {
      errors += String(chunk);
    });
    const done = new Promise<number | null>((resolve) => child.once("exit", resolve));
    const locked = Promise.race([
      new Promise((resolve) => child.stdout.once("data", resolve)),
      done.then(() => {
        throw new Error(errors);
      }),
    ]);
    return { child, locked, done };
  }
  const crash = run("crash", 10_000);
  await crash.locked;
  crash.child.kill("SIGKILL");
  await crash.done;
  const slow = run("slow", 300);
  await slow.locked;
  const fast = run("fast", 0);
  await fast.locked;
  expect(await Promise.all([slow.done, fast.done])).toEqual([0, 0]);
  const dir = uiReleaseDir(web, readUiRelease(web)!.buildId);
  expect(read(join(dir, "app.js"))).toBe("fast");
});
