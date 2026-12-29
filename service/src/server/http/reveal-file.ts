import { spawn } from "node:child_process";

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
 * Reveal and select a local file in Windows File Explorer without allocating a console.
 * `explorer.exe` is a GUI subsystem binary, so `windowsHide: true` passes `SW_HIDE` in
 * `STARTUPINFO` and causes Explorer to create an invisible (`IsWindowVisible === false`)
 * window. `detached: true` with `windowsHide: false` avoids any console while keeping the
 * Explorer window visible. `windowsVerbatimArguments` preserves the quotes around `abs`.
 */
export function revealInFileExplorer(abs: string, spawnImpl: typeof spawn = spawn): Promise<void> {
  if (process.platform !== "win32") return Promise.reject(new Error("Reveal requires Windows"));
  if (!isRevealableLocalPath(abs)) {
    return Promise.reject(new Error("Not a path that can be revealed"));
  }
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const child = spawnImpl("explorer.exe", [`/select,"${abs}"`], {
      detached: true,
      windowsHide: false,
      stdio: "ignore",
      windowsVerbatimArguments: true,
    });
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
