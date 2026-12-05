import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { lsofBinary } from "../lsof";
import { testDirectory } from "./helpers/temp-directory";

describe.skipIf(process.platform === "win32")("lsofBinary", () => {
  const origPath = process.env.PATH;
  afterEach(() => {
    process.env.PATH = origPath;
  });

  it("ignores directories named lsof in PATH and falls back to system locations", () => {
    const dir = testDirectory("yaat-lsof-");
    fs.mkdirSync(path.join(dir, "lsof"), { mode: 0o755 });
    process.env.PATH = dir;

    const resolved = lsofBinary();
    expect(resolved).not.toBe(path.join(dir, "lsof"));
    expect(fs.statSync(resolved).isFile()).toBe(true);
  });
});
