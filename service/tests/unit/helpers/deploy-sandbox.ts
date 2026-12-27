import { join } from "node:path";
import { seedFile } from "./fs-test";

export const shellQuote = (value: string) => `'${value.replaceAll("'", `'"'"'`)}'`;
export const executable = (dir: string, name: string, body: string) =>
  seedFile(join(dir, name), `#!/bin/bash\nset -eu\n${body}\n`, 0o755);
