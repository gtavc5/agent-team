import childProcess from "node:child_process";
import { join } from "node:path";
import { isMainThread } from "node:worker_threads";

if (isMainThread && process.platform !== "win32") process.umask(0o022);

const spawn = childProcess.spawn;
childProcess.spawn = function (file, args, options) {
  if (file === process.execPath && args[0] === "--mode" && args[1] === "rpc") {
    return spawn(file, [join(import.meta.dirname, "foreground-pi.mjs"), ...args], options);
  }
  if (args[0] === "app-server" || args[0] === "--mode") {
    throw new Error(`Unexpected external backend: ${file}`);
  }
  return spawn(file, args, options);
};
