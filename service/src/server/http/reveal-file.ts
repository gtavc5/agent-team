import { spawn } from "node:child_process";
import { hiddenConsoleOptions } from "../../storage/hidden-console";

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
 * `windowsVerbatimArguments` keeps the embedded quotes around the path intact for explorer.exe.
 */
export function revealInFileExplorer(abs: string, spawnImpl: typeof spawn = spawn): Promise<void> {
  if (process.platform !== "win32") return Promise.reject(new Error("Reveal requires Windows"));
  if (!isRevealableLocalPath(abs)) {
    return Promise.reject(new Error("Not a path that can be revealed"));
  }
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const child = spawnImpl("explorer.exe", [`/select,"${abs}"`], {
      ...hiddenConsoleOptions,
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
