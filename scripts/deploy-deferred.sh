#!/usr/bin/env bash
# Runtime locator for the detached worker, including direct legacy invocation.
set -euo pipefail
repo="$(cd "$(dirname "$0")/.." && pwd -P)"
source "$repo/scripts/runtime-paths.sh"
runtime_init_path
base=${AGENT_TEAM_BASE_DIR:-$HOME/.yaat}
runtime_load_pins "$base"
runtime_require_node
NODE_OPTIONS= NODE_V8_COVERAGE= NODE_DISABLE_COMPILE_CACHE=1 \
  exec "$YAAT_NODE_BIN" "$repo/scripts/yaat-service.ts" __worker "$@"
