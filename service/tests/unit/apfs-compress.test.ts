import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import {
  ApfsPiSessionCompressor,
  collectArchivedPiFiles,
  compressArchivedPiSession,
  resolveAfsctool,
} from "../../src/storage/apfs-compress";
import { yaatLayout } from "../../src/storage/layout";
import { executable, shellQuote } from "./helpers/deploy-sandbox";
import { read, seedFile } from "./helpers/fs-test";
import { testDirectory } from "./helpers/temp-directory";

const unixSuite = describe.skipIf(process.platform === "win32");

unixSuite("APFS transparent compression for archived Pi sessions", () => {
  it("resolves afsctool only on darwin and compresses validated files while rejecting symlinks, hardlinks, and escapes", async () => {
    const dir = testDirectory("yaat-apfs-");
    const baseDir = path.join(dir, "instance");
    const binDir = path.join(dir, "bin");
    const trace = path.join(dir, "trace");
    const afsctool = executable(binDir, "afsctool", `printf '%s\\n' "$@" >> ${shellQuote(trace)}`);

    expect(resolveAfsctool({ platform: "linux", env: { PATH: binDir } })).toBeUndefined();
    expect(
      resolveAfsctool({ platform: "darwin", env: { PATH: "" }, fallbackPaths: [afsctool] }),
    ).toBe(afsctool);
    expect(
      resolveAfsctool({
        platform: "darwin",
        env: { PATH: "", YAAT_NO_DEFAULT_PATH: "1" },
        fallbackPaths: [afsctool],
      }),
    ).toBeUndefined();

    const layout = yaatLayout(baseDir);
    const wsDir = layout.piSessionDir("ws-alpha");
    const top = seedFile(path.join(wsDir, "sess.jsonl"), '{"a":1}\n');
    const nested = seedFile(path.join(wsDir, "sess", "run-0", "session.jsonl"), '{"b":2}\n');
    const artifact = seedFile(path.join(wsDir, "subagent-artifacts", "out.md"), "# ok\n");
    seedFile(path.join(wsDir, "empty.jsonl"), "");
    seedFile(path.join(wsDir, "last-cleanup"), "2026-12-18");

    const outside = seedFile(path.join(dir, "outside.jsonl"), "secret\n");
    const outsideDir = path.join(dir, "outside-dir");
    seedFile(path.join(outsideDir, "escaped.jsonl"), "escaped\n");
    fs.symlinkSync(outside, path.join(wsDir, "link.jsonl"));
    fs.symlinkSync(outsideDir, path.join(wsDir, "link-dir"));
    fs.linkSync(outside, path.join(wsDir, "hardlink.jsonl"));
    fs.symlinkSync(outsideDir, layout.piSessionDir("ws-link"));

    const noPath = { PATH: "", YAAT_NO_DEFAULT_PATH: "1" };
    expect(
      await compressArchivedPiSession(baseDir, "ws-alpha", {
        platform: "linux",
        env: { PATH: binDir },
      }),
    ).toBe(false);
    expect(
      await compressArchivedPiSession(baseDir, "ws-alpha", { platform: "darwin", env: noPath }),
    ).toBe(false);
    expect(collectArchivedPiFiles(baseDir, "../outside-dir")).toEqual([]);
    expect(collectArchivedPiFiles(baseDir, "ws-link")).toEqual([]);

    expect(
      await compressArchivedPiSession(baseDir, "ws-alpha", {
        platform: "darwin",
        env: { PATH: binDir, YAAT_NO_DEFAULT_PATH: "1" },
      }),
    ).toBe(true);
    const expected = [top, nested, artifact].map((f) => fs.realpathSync.native(f)).sort();
    expect(read(trace).trim().split("\n")).toEqual(["-c", ...expected]);
  });

  it("cancels an in-flight compression child cleanly via ApfsPiSessionCompressor.cancel", async () => {
    const dir = testDirectory("yaat-apfs-cancel-");
    const baseDir = path.join(dir, "instance");
    const started = path.join(dir, "started");
    const exited = path.join(dir, "exited");
    const slowBin = executable(
      path.join(dir, "bin"),
      "afsctool",
      `trap 'touch ${shellQuote(exited)}; exit 143' TERM; touch ${shellQuote(started)}; while true; do sleep 0.05; done`,
    );
    seedFile(path.join(yaatLayout(baseDir).piSessionDir("ws-1"), "s.jsonl"), "x\n");
    const compressor = new ApfsPiSessionCompressor(baseDir, {
      platform: "darwin",
      afsctoolBin: slowBin,
    });
    compressor.compress("ws-1");
    for (const end = Date.now() + 5000; !fs.existsSync(started) && Date.now() < end;)
      await new Promise((r) => setTimeout(r, 20));
    expect(fs.existsSync(started)).toBe(true);
    await compressor.cancel("ws-1");
    expect(fs.existsSync(exited)).toBe(true);
    await compressor.close();
  });
});
