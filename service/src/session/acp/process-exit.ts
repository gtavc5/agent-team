import { execFile } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

// Read-only evidence. Never signal a PID discovered in a process listing.
async function snapshot() {
  const windows = process.platform === "win32";
  const [command, args] = windows
    ? ([
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          "$ErrorActionPreference='Stop'; Get-CimInstance Win32_Process | ForEach-Object { \"$($_.ProcessId) $($_.ParentProcessId) 0 R $($_.Name)\" }",
        ],
      ] as const)
    : (["ps", ["-ww", "-axo", "pid=,ppid=,pgid=,stat=,comm="]] as const);
  const { stdout } = await promisify(execFile)(command, args, {
    timeout: 5000,
    maxBuffer: 8 << 20,
    windowsHide: true,
  });
  const rows = stdout
    .trim()
    .split(/\r?\n/)
    .map((line) => {
      const row = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.+)$/.exec(line);
      if (!row) throw Error("Could not read process inventory");
      return {
        pid: +row[1],
        parent: +row[2],
        group: +row[3],
        zombie: row[4].startsWith("Z"),
        name: row[5],
      };
    });
  if (!rows.some((row) => row.pid === process.pid)) throw Error("Incomplete process inventory");
  return rows;
}

/** Snapshot the *attached* Pi → supervisor → agy → harness before stdin EOF. Both supervisor and
 * agy detach on POSIX. An agy exit clears the supervisor's 750 ms escalation timer, so neither
 * Pi's exit nor the supervisor's exit alone is evidence the old harness stopped executing. */
export async function captureAcpExit(pi: number) {
  const before = await snapshot();
  const byPid = new Map(before.map((row) => [row.pid, row]));
  const owned = new Set<number>();
  for (const harness of before) {
    if (!/(?:^|[/\\])localharness_(?:ex|external(?:\.exe)?)$/i.test(harness.name)) continue;
    const agy = byPid.get(harness.parent),
      supervisor = agy && byPid.get(agy.parent);
    if (supervisor?.parent === pi) owned.add(supervisor.pid);
  }
  if (!owned.size) throw Error("Could not identify the attached ACP harness");
  // Ordinary Pi foreground tools share Pi's own group; separately detached
  // pi-subagents runners are independent jobs, not members of the ACP tree.
  const groups = new Set<number>(byPid.get(pi)?.group === pi ? [pi] : []);
  const descendants = (rows: typeof before) => {
    let size: number;
    do {
      size = owned.size;
      for (const row of rows) if (owned.has(row.parent)) owned.add(row.pid);
    } while (owned.size !== size);
    for (const row of rows) if (row.group && owned.has(row.pid)) groups.add(row.group);
  };
  descendants(before);
  return async () => {
    const deadline = Date.now() + 4000;
    for (;;) {
      const live = await snapshot();
      descendants(live);
      if (!live.some((r) => !r.zombie && (owned.has(r.pid) || groups.has(r.group)))) return;
      if (Date.now() >= deadline) throw Error("ACP process tree still running");
      await delay(100);
    }
  };
}
