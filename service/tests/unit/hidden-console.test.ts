import { describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { hiddenConsoleOptions } from "../../src/storage/hidden-console";

describe("hiddenConsoleOptions", () => {
  it("never allocates a visible console on Windows", () => {
    expect(hiddenConsoleOptions.windowsHide).toBe(true);
    expect(hiddenConsoleOptions.detached).toBe(process.platform === "win32");
  });

  it("still runs git and returns stdout with these options", async () => {
    const out = await new Promise<string>((resolve, reject) => {
      execFile(
        "git",
        ["rev-parse", "--is-inside-work-tree"],
        { cwd: process.cwd(), encoding: "utf-8", timeout: 10_000, ...hiddenConsoleOptions },
        (err, stdout) => (err ? reject(err) : resolve(stdout.trim())),
      );
    });
    expect(out).toBe("true");
  });
});
