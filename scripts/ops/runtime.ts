import { spawnSync } from "node:child_process";
import { dirname, delimiter, join } from "node:path";

export interface Runtime {
  node: string;
  npm: string;
  pi: string;
  env: NodeJS.ProcessEnv;
  changed?: boolean;
}

// Reuse the launcher's executable discovery and TOML pin editor. The caller
// selects which tools are required; these functions never choose an operation.
export function runtime(
  repo: string,
  base: string,
  { pins = true, npm = false, pi = false, optionalPi = false, repair = false } = {},
): Runtime {
  const result = spawnSync(
    "/bin/bash",
    [
      "-c",
      `
    set -euo pipefail
    source "$1/scripts/ops/runtime-paths.sh"
    runtime_checkout_dir=$1
    read_pins() {
      runtime_load_pins "$2"
      printf '%s\\0' "\${YAAT_RUNTIME_PINS:-}" "\${YAAT_NODE_BIN:-}" "\${YAAT_NPM_BIN:-}" "\${YAAT_PI_BIN:-}"
    }
    if [[ $3 = pins ]]; then read_pins "$@"; else (read_pins "$@"); unset YAAT_RUNTIME_PINS; fi
    runtime_repair_pi=1
    runtime_require_node
    if [[ $4 = npm ]]; then runtime_require_npm; fi
    if [[ $5 = pi ]]; then runtime_require_pi; elif [[ $5 = optional ]]; then runtime_select_pi || true; fi
    printf '%s\\0' "$YAAT_NODE_BIN" "\${YAAT_NPM_BIN:-}" "\${YAAT_PI_BIN:-}"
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
  const [pinFile, oldNode, oldNpm, oldPi, node, npmBin, piBin] = result.stdout.split("\0");
  const changed = Boolean(pinFile) && (node !== oldNode || npmBin !== oldNpm || piBin !== oldPi);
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
  const selected = { changed, node, npm: npmBin, pi: piBin, env };
  if (repair && changed) writePins(repo, base, selected, true);
  return selected;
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
  if (selected.changed)
    console.error(`[runtime] refreshed executable paths in ${join(base, "config.toml")}`);
}
