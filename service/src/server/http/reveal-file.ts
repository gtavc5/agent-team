import { spawn, type SpawnOptions } from "node:child_process";

export function isRevealableLocalPath(abs: string): boolean {
  return (
    abs.length > 0 &&
    !abs.includes("\0") &&
    !abs.includes('"') &&
    !abs.startsWith("\\\\") &&
    !abs.startsWith("//")
  );
}

/**
 * Reveal and select a local file in the OS file manager (Windows Explorer or macOS Finder).
 * - Windows: `explorer.exe` is a GUI subsystem binary, so `windowsHide: true` passes `SW_HIDE`
 *   in `STARTUPINFO` and creates an invisible window; `detached: true` + `windowsHide: false`
 *   avoids console allocation while keeping Explorer visible, and `windowsVerbatimArguments`
 *   preserves the quotes around `abs`.
 * - macOS: `/usr/bin/open -R <abs>` reveals and selects the item in Finder; requiring a leading
 *   `/` guarantees `abs` can never be parsed as an option flag.
 */
export function revealInFileExplorer(
  abs: string,
  spawnImpl: typeof spawn = spawn,
  platform: NodeJS.Platform = process.platform,
): Promise<void> {
  if (platform !== "win32" && platform !== "darwin") {
    return Promise.reject(new Error("Reveal requires Windows or macOS"));
  }
  if (!isRevealableLocalPath(abs) || (platform === "darwin" && !abs.startsWith("/"))) {
    return Promise.reject(new Error("Not a path that can be revealed"));
  }
  const [command, args, options]: [string, string[], SpawnOptions] =
    platform === "win32"
      ? [
          "explorer.exe",
          [`/select,"${abs}"`],
          {
            detached: true,
            windowsHide: false,
            stdio: "ignore",
            windowsVerbatimArguments: true,
          },
        ]
      : [
          "/usr/bin/open",
          ["-R", abs],
          {
            detached: true,
            stdio: "ignore",
          },
        ];
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const child = spawnImpl(command, args, options);
    child.unref();
    child.once("error", (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
    child.once("spawn", () => {
      if (settled) return;
      settled = true;
      resolve();
    });
  });
}
