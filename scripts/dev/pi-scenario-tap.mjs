// Preloaded only for the local deterministic E2E. Forward bytes unchanged;
// record subprocess traffic in a private temporary directory.
import childProcess from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { syncBuiltinESMExports } from "node:module";
import { jsonLine, parseJsonLine } from "./capture-io.ts";
const root = process.env.PI_CAPTURE_SCENARIO;
const original = childProcess.spawn;
childProcess.spawn = function (binary, args, options) {
  const child = original.call(this, binary, args, options);
  if (
    !root ||
    !args?.includes("rpc") ||
    !args.includes("--session-dir") ||
    !child.stdout ||
    !child.stdin
  )
    return child;
  const log = path.join(root, `${child.pid}.jsonl`);
  const save = (row) =>
    fs.appendFileSync(log, jsonLine({ at: Date.now(), ...row }), { mode: 0o600 });
  const write = child.stdin.write;
  child.stdin.write = function (buf, ...rest) {
    save({ sent: parseJsonLine(buf.toString()) });
    return write.call(this, buf, ...rest);
  };
  readline.createInterface({ input: child.stdout }).on("line", (line) => {
    save({ frame: parseJsonLine(line) });
  });
  return child;
};
syncBuiltinESMExports();
