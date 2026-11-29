// Darwin has no PID namespaces. Give only the scratch migration subprocess a
// view of itself and its fixture server, without a bypass in the installed CLI.
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";

const pid = new URL(import.meta.url).searchParams.get("pid");
const execFileSync = childProcess.execFileSync;
childProcess.execFileSync = (file, args, options) => {
  if (file === "/bin/ps") {
    if (args.join(" ") !== "-Aww -o pid=,command=")
      throw new Error("Unexpected migration ps query");
    args = [
      "-ww",
      "-p",
      pid ? `${process.pid},${pid}` : String(process.pid),
      "-o",
      "pid=,command=",
    ];
  }
  return execFileSync(file, args, options);
};
syncBuiltinESMExports();
