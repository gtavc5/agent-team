import { spawnSync } from "node:child_process";
import { dirname, delimiter, join } from "node:path";

export interface Runtime {
  node: string;
  npm: string;
  pi: string;
  env: NodeJS.ProcessEnv;
}

// Reuse the launcher's executable discovery and TOML pin editor. The caller
// selects which tools are required; these functions never choose an operation.
export function runtime(
  repo: string,
  base: string,
  { pins = true, npm = false, pi = false, optionalPi = false } = {},
): Runtime {
  const result = spawnSync(
    "/bin/bash",
    [
      "-c",
      `
    set -euo pipefail
    source "$1/scripts/ops/runtime-paths.sh"
    runtime_checkout_dir=$1
    if [[ $3 = pins ]]; then runtime_load_pins "$2"; else runtime_install_cwd=$1; fi
    runtime_require_node
    if [[ $4 = npm ]]; then runtime_require_npm; fi
    if [[ $5 = pi ]]; then runtime_require_pi; elif [[ $5 = optional ]]; then runtime_select_pi || true; fi
    printf '%s\\0' "$YAAT_NODE_BIN" "\${YAAT_NPM_BIN:-}" "\${YAAT_PI_BIN:-}" "\${YAAT_RUNTIME_PINS:-}"
  `,
      "runtime",
      repo,
      base,
      pins ? "pins" : "fresh",
      npm ? "npm" : "",
      pi ? "pi" : optionalPi ? "optional" : "",
    ],
    { encoding: "utf8" },
  );
  if (result.error) throw result.error;
  if (result.status !== 0)
    throw new Error(
      result.stderr.trim().replace(/^error: /, "") || "Could not select runtime tools",
    );
  const [node, npmBin, piBin, pinFile] = result.stdout.split("\0");
  const env = {
    ...process.env,
    YAAT_NODE_BIN: node,
    YAAT_NPM_BIN: npmBin,
    YAAT_PI_BIN: piBin,
    YAAT_RUNTIME_PINS: pinFile,
    PATH: [...[node, npmBin, piBin].filter(Boolean).map(dirname), process.env.PATH || ""].join(
      delimiter,
    ),
  };
  return { node, npm: npmBin, pi: piBin, env };
}

export function writePins(repo: string, base: string, selected: Runtime, quiet = false): void {
  const result = spawnSync(
    "/bin/bash",
    [
      "-c",
      'source "$1/scripts/ops/runtime-paths.sh"; runtime_checkout_dir=$1; runtime_write_pins "$2"',
      "runtime",
      repo,
      base,
    ],
    { env: selected.env, stdio: quiet ? ["ignore", process.stderr, process.stderr] : "inherit" },
  );
  if (result.status !== 0)
    throw result.error ?? new Error(`Could not pin runtime in ${join(base, "config.toml")}`);
}
