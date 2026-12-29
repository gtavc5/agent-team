/**
 * Options for short, non-interactive console subprocesses (git, rg, ffmpeg,
 * PowerShell probes, worker helpers). When Windows Terminal is the default
 * console host it ignores CREATE_NO_WINDOW (windowsHide) and briefly opens a
 * visible terminal window; `detached` gives the child no console at all so
 * nothing can appear. Long-lived sessions and PTYs should not use `detached`.
 */
export const hiddenConsoleOptions: { windowsHide: true; detached: boolean } =
  process.platform === "win32"
    ? { windowsHide: true, detached: true }
    : { windowsHide: true, detached: false };
