import { spawnSync } from "node:child_process";
import { closeSync, constants, fstatSync, fchmodSync, openSync } from "node:fs";
import {
  ensurePrivateDir,
  resolveInstanceDir,
  yaatLayout,
} from "../../service/src/storage/layout.ts";

export class DeployLockBusy extends Error {
  constructor() {
    super("Another deploy holds the release lock");
  }
}

export async function withDeployLock<T>(repo: string, operation: () => T | Promise<T>): Promise<T> {
  const { root, deployLockFile } = yaatLayout(resolveInstanceDir(undefined, repo));
  ensurePrivateDir(root);
  const fd = openSync(
    deployLockFile,
    constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    0o600,
  );
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.nlink !== 1)
      throw new Error(`Invalid deployment lock: ${deployLockFile}`);
    // flock locks the open file description; exiting the helper does not release
    // the lock while this owner still has its descriptor open.
    const options = { stdio: ["ignore", "ignore", "pipe", fd] as const };
    const result =
      process.platform === "linux"
        ? spawnSync("flock", ["-n", "3"], { stdio: [...options.stdio] })
        : process.platform === "darwin"
          ? spawnSync(
              "/usr/bin/perl",
              [
                "-MFcntl=:flock",
                "-e",
                'open(my $fd, ">&=3") or die $!; flock($fd, LOCK_EX | LOCK_NB) or exit($!{EWOULDBLOCK} ? 1 : 2)',
              ],
              { stdio: [...options.stdio] },
            )
          : undefined;
    if (!result) throw new Error("Deployment locking requires Linux or macOS");
    if (result.error) throw result.error;
    if (result.status === 1) throw new DeployLockBusy();
    if (result.status !== 0)
      throw new Error(`Could not acquire deployment lock: ${result.stderr.toString().trim()}`);
    fchmodSync(fd, 0o600);
    return await operation();
  } finally {
    closeSync(fd);
  }
}
