# Deploying YAAT (Agent Team)

For copy-paste commands and the update decision table, start with the [operator cheatsheet](CHEATSHEET.md). This manual covers configuration, manager-specific behavior and recovery.

Three commands from a fresh clone:

```bash
./scripts/setup-prereqs.sh --install
./scripts/yaat-service.sh install-deps
./scripts/yaat-service.sh install
```

(Run `./scripts/setup-prereqs.sh` without flags first if you only want a read-only check.)

Verify the server is serving on `http://127.0.0.1:9800`:

```bash
./scripts/yaat-service.sh health
```

`install` creates `~/.yaat/config.toml` with a generated login password (printed once) and `session_secret`, builds the UI and server into `dist/`, and registers and starts the background service (`launchd` on macOS, `systemd --user` on Linux).

---

## How Deployment Is Split

- **Layer 1 — [`scripts/setup-prereqs.sh`](../scripts/setup-prereqs.sh):** one-time machine prerequisites (Node.js 26+, Pi runtime and packages).
- **Layer 2 — [`scripts/yaat-service.sh`](../scripts/yaat-service.sh) + [`scripts/start-server.sh`](../scripts/start-server.sh):** config generation, build, OS service registration, health check, and safe deferred self-redeploy.

The shell entry point locates Node.js 26+ and hands off to the typed operator CLI. `install-deps` and `init-config` work before checkout dependencies are installed. If no compatible Node can be found, `stop` and `status` still work for pre-migration recovery: pass the installed `--label` (default labels still apply). The fallback accepts target selectors (`--base-dir`, `--port`, `--host`, `--label`, `--plist-dir`, `--unit-dir`) and `--dry-run`, and only calls the registered OS manager. It never loads a new registration or deploys.

When installing with an existing `config.toml`, YAAT checks authentication, restart settings and user language using the checkout TOML parser or Python 3.11+ `tomllib` if available. With neither parser, bootstrap can continue, but those settings are unverified: the installer binds to loopback unless you explicitly select a host. Run `install-deps` first if you need the checks.

Run installation from a shell where your preferred Node 26+ and Pi are available. Service startup and deferred deploy use the instance's verified executables without loading a login shell. After removing or moving a pinned installation, run the installer again with the intended toolchain. Python/pip and OpenSSL are not server prerequisites; Node crypto can generate login secrets.

### Migrate an existing instance

The private layout is a breaking change. Use a maintenance window, not deferred deployment. Drain sessions, stop the target service, and ensure no foreground server or deployment controller uses the same data. Back up the **stopped** instance, checkout release control and previous installation together. Release rollback alone cannot undo a storage migration.

From the updated checkout, inspect the plan first. The one-shot utility runs on Node.js 26+ before the launcher loads runtime pins. The typed migrator runs directly on Node, without a loader, Python or a built server bundle. It uses the checkout's pinned TOML parser and schema dependencies. `node scripts/migrate-layout.mjs` accepts the same arguments as the service command. If dependencies are absent, prepare them in the updated checkout with `npm ci` using Node.js 26+ before the maintenance window; the migration itself installs nothing. For a previously installed service with the default data directory:

```sh
./scripts/yaat-service.sh migrate-layout --check --base-dir "$HOME/.yaat" --repo-dir "$PWD"
./scripts/yaat-service.sh migrate-layout --apply --base-dir "$HOME/.yaat" --repo-dir "$PWD"
```

For an old foreground instance stored in the checkout, use `--base-dir "$PWD/.yaat" --repo-dir "$PWD"` with both commands. Resolve reported conflicts from backup; never merge databases or discard an active transaction. The migration checkpoints SQLite, moves the ledgers and keys, updates Pi resume paths, and folds pricing and executable pins into TOML. Running it again is safe. An unfinished `transaction.json` blocks migration. Old `gen-*` directories are **preserved**, but their `current` and `previous` pointers are disarmed: **never launch or relink an old bundle against migrated data**. The launcher requires a bundle built for the current layout. While still stopped, install any changed dependencies and build in the installed checkout:

```sh
npm run build
./scripts/yaat-service.sh doctor --json
./scripts/yaat-service.sh start
./scripts/yaat-service.sh health --wait 15
```

Verify a known project, transcript, Pi session resume path and usage totals, and check that the original Web Push public key and subscriptions survived. The next staged job snapshots the freshly built `dist/` as its compatible rollback generation. To return to the old layout, restore the stopped backup **and** the matching release.

**Archive cleanup is separate from migration.** Keep the old generations and offline backup until verification and a compatible staged cutover both succeed. `deploy-gc` protects the generations named by `pre-layout-current` and `pre-layout-previous`. Before releasing an archival pointer or manually removing its generation, verify its exact directory in `<installed-checkout>/.yaat/releases/`, check the live process path, current and previous targets, transaction journal and unfinished jobs. If an active pointer, process or unfinished job references it, or recovery is unresolved, keep it. Otherwise remove only the verified archival pointer, then use `deploy-gc` for eligible completed jobs. Remove an unowned, inactive generation only by its verified individual path, never the entire releases directory.

### Diagnose a new installation

Open **# → Service diagnostics** in the sidebar for the running service's effective settings and last model probe; `?debug=1` opens that debug toolbar on load. Offline, unhealthy, or degraded installations show an indicator dot on **#** while collapsed and on **Service diagnostics** when expanded. `GET /api/diagnostics` exposes the same report as JSON to an agent, with the panel's normal authentication. Each issue gives a stage, stable code, effective value/source, affected capability, and next step. Proxy values are not printed.

After building, you can diagnose an instance even if the service did not start:

```bash
./scripts/yaat-service.sh doctor --base-dir "$HOME/.yaat"
./scripts/yaat-service.sh doctor --base-dir "$HOME/.yaat" --json
```

`doctor` uses the instance's Node pin and the current release (or `dist/` before the first staged deployment). It reads configuration and local startup inputs and exits nonzero on a startup blocker. Optional ACP profile, runtime and local credential problems are reported separately and do not block panel startup. The offline check starts no backend or provider extension, makes no network or quota calls, and does not write to the instance or host profiles. Remote authorization and the live model catalog are unverified offline. Use the panel report to see the running instance's model discovery and to compare its `systemd --user` or `launchd` environment with the terminal's.

### Optional Antigravity ACP runtime

YAAT does not install a missing ACP runtime on startup, first prompt, or quota refresh. Other configured providers remain usable.

YAAT runs Antigravity through Pi (`pi-antigravity-acp-provider`) and supports both ACP runtime paths:

- **Recommended (active path):** official Go `agy acp` (v1.5.25+) configured via `[pi.acp].binary` behind an operator-installed wrapper + local JSON-RPC stdio proxy (`yaat-agy-acp` → `yaat-agy-acp-proxy.mjs`), with `<gemini-dir>/config/mcp_config.json` for eager Pi tools and `<gemini-dir>/config/hooks.json` for built-in tool restrictions.
- **Sunset (legacy fallback, still supported):** `pi-antigravity-acp-provider`'s bundled Python `agy_acp_server.par`. YAAT has **not** removed support for it and existing setups continue to work, but this path is sunset because of its 300s `urlopen` stall, 5–16s PyInstaller cold starts, and multi-process `localharness_external` RSS overhead.

_(Older pre-Pi direct `agy` sessions remain read-only history, separate from Pi's Antigravity ACP provider.)_

#### For operators (human-friendly guide)

When running official Go `agy acp`, requests pass through a small operator-provided wrapper and proxy between Pi and `agy`:

```text
YAAT / Pi (pi-antigravity-acp-provider)
  → ~/.local/bin/yaat-agy-acp            (thin #!/bin/sh entry)
  → ~/.local/bin/yaat-agy-acp-proxy.mjs  (local stdio JSON-RPC adapter)
  → agy acp                              (official Go Antigravity CLI)
  → YAAT ccpa-proxy                      (loopback telemetry & retry proxy)
```

In plain terms, the proxy bridges four gaps in `agy acp 1.5.25` so YAAT sessions work identically to native Pi: it advertises MCP support so `pi_*` panel tools load, translates YAAT's local HTTP `pi-bridge` into ACP stdio with Antigravity-compatible schemas (plus optional long-tail tool folding), answers sidebar `/usage` quota refreshes using `agy usage --json`, and keeps file-based OAuth + CCPA proxy flags aligned. Runtime tool blocking (`run_command`, `ask_question`, `schedule`, `run_workflow`, `swarm`) is enforced by `agy`'s own `hooks.json`.

Follow these steps as the YAAT service user:

1. **Keep both Google OAuth stores intact.**
   - Run `/login antigravity-acp` in standalone host `pi` once so `acp_token.json` and the Pi OAuth marker exist (`pi-antigravity-acp-provider`, YAAT's offline preflight, and `agy acp --app-data-dir antigravity-acp --gemini-dir <gemini-dir>` read `<gemini-dir>/antigravity-acp/acp_token.json` whenever `AGY_ACP_FORCE_FILE_STORAGE=1` is set). **Do not delete `acp_token.json`.**
   - Install the official `agy` CLI (for example `~/.local/bin/agy`) and complete `agy`'s own Google OAuth login once (`~/.gemini/antigravity-cli/`) so `agy usage --json` (invoked with `GEMINI_HOME` unset for sidebar quota refresh) can authenticate cleanly.

2. **Install the executable wrapper and JSON-RPC stdio proxy.**
   Install the operator-provided proxy script (for example `~/.local/bin/yaat-agy-acp-proxy.mjs`, mode `0755`, matching the wire contract below), then create an executable wrapper (`~/.local/bin/yaat-agy-acp`, mode `0755`):

   ```sh
   #!/bin/sh
   set -eu

   NODE_BIN="${NODE:-/opt/homebrew/bin/node}"
   if [ ! -x "$NODE_BIN" ]; then
     NODE_BIN="$(command -v node)"
   fi
   exec "$NODE_BIN" "$HOME/.local/bin/yaat-agy-acp-proxy.mjs" "$@"
   ```

3. **Configure eager Pi tools with `mcp_config.json`.**
   After installing the socket-aware proxy, install `<gemini-dir>/config/mcp_config.json` (mode `0600`) using a temporary file in the same directory and rename it into place. `<gemini-dir>` is normally `~/.yaat/state/pi-home/antigravity-acp-provider/gemini`, linked to `~/.pi/agent/antigravity-acp-provider/gemini`. Replace the example `command` with the absolute path to the wrapper. Preserve unrelated server entries when updating an existing configuration.

   ```json
   {
     "mcpServers": {
       "pi-bridge": {
         "command": "/absolute/path/to/yaat-agy-acp",
         "args": ["--mcp-stdio-bridge", "--name", "pi-bridge", "--from-mcp-config"],
         "timeoutSeconds": 1800,
         "tools": {
           "pi_bash": { "eager": true },
           "pi_grep": { "eager": true },
           "pi_find": { "eager": true },
           "pi_ls": { "eager": true },
           "pi_ask_questions": { "eager": true },
           "pi_schedule_message": { "eager": true },
           "pi_project_status": { "eager": true },
           "pi_read_session": { "eager": true },
           "pi_read_board": { "eager": true },
           "pi_list_issues": { "eager": true },
           "pi_read_issue": { "eager": true },
           "pi_read_note": { "eager": true },
           "pi_start_session": { "eager": true },
           "pi_manage_session": { "eager": true },
           "pi_stop_session": { "eager": true },
           "pi_write_objective": { "eager": true },
           "pi_write_item": { "eager": true },
           "pi_close_issues": { "eager": true },
           "pi_delete_objective": { "eager": true },
           "pi_finish_task": { "eager": true },
           "pi_report_progress": { "eager": true },
           "pi_current_task": { "eager": true },
           "pi_subagent": { "eager": true },
           "pi_contact_supervisor": { "eager": true },
           "pi_panel_tool": { "eager": true },
           "pi_write_issues": { "eager": true },
           "pi_write_issue_group": { "eager": true },
           "pi_write_note": { "eager": true },
           "pi_search_history": { "eager": true },
           "pi_read_entry": { "eager": true },
           "pi_query_history": { "eager": true },
           "pi_list_projects": { "eager": true },
           "pi_message_project": { "eager": true },
           "pi_bg_wait": { "eager": true },
           "pi_subagent_supervisor": { "eager": true }
         }
       }
     }
   }
   ```

   `agy acp` applies the 1,800-second limit to each tool call. The exact MCP tool names marked `eager` are available without a separate `read_file` discovery call when the current Pi role exposes them. The config does not grant tool access or disable role folding. Keep bridge URLs and headers out of this file.

   Remove the `pi-bridge` stanza before using `YAAT_AGY_MCP_STATIC_CONFIG=0`, `YAAT_AGY_MCP_TRANSPORT=http`, or running `agy acp` directly against this shared `<gemini-dir>`. In `agy acp 1.5.25`, even an empty static `pi-bridge` shadows a session-supplied server with the same name. Use a separate Gemini directory if the YAAT static setup must remain in place.

4. **Block YAAT-forbidden built-in tools with `hooks.json`.**
   Create `<gemini-dir>/config/hooks.json` (mode `0600`):

   ```json
   {
     "yaat-panel-tool-guard": {
       "PreToolUse": [
         {
           "matcher": "^run_command$",
           "hooks": [
             {
               "type": "command",
               "command": "printf '%s\\n' '{\"decision\":\"deny\",\"reason\":\"run_command is disabled in YAAT; use mcp_pi-bridge_pi_bash instead.\"}'"
             }
           ]
         },
         {
           "matcher": "^ask_question$",
           "hooks": [
             {
               "type": "command",
               "command": "printf '%s\\n' '{\"decision\":\"deny\",\"reason\":\"ask_question is disabled in YAAT; use mcp_pi-bridge_pi_ask_questions or ask in plain text and end your turn.\"}'"
             }
           ]
         },
         {
           "matcher": "^swarm$",
           "hooks": [
             {
               "type": "command",
               "command": "printf '%s\\n' '{\"decision\":\"deny\",\"reason\":\"swarm is disabled in YAAT.\"}'"
             }
           ]
         },
         {
           "matcher": "^run_workflow$",
           "hooks": [
             {
               "type": "command",
               "command": "printf '%s\\n' '{\"decision\":\"deny\",\"reason\":\"run_workflow is disabled in YAAT.\"}'"
             }
           ]
         },
         {
           "matcher": "^schedule$",
           "hooks": [
             {
               "type": "command",
               "command": "printf '%s\\n' '{\"decision\":\"deny\",\"reason\":\"schedule is disabled in YAAT; report status and end your turn or delegate to a worker.\"}'"
             }
           ]
         }
       ]
     }
   }
   ```

   - Place this file at `<gemini-dir>/config/hooks.json` (not `<gemini-dir>/hooks.json` or `<gemini-dir>/antigravity-acp/hooks.json`): once `agy` initializes/migrates the store (`config/.migrated`), it reads user hooks from `<gemini-dir>/config/hooks.json` globally for every `cwd` without touching any user repository.

5. **Point `[pi.acp]` in `~/.yaat/config.toml` at the wrapper and set `permissions = "auto_edit"`.**

   ```toml
   [pi.acp]
   binary = "/absolute/path/to/yaat-agy-acp"
   permissions = "auto_edit"
   runtime_updates = "manual"
   # binding_idle_seconds = 600 # 1–86400; default 600 (PI_ANTIGRAVITY_BINDING_IDLE_MS overrides)
   ```

   - `permissions = "auto_edit"` is required with `agy acp`: `agy acp` advertises `default | accept-edits | auto | plan` (no `yolo`), so leaving `permissions = "yolo"` causes `pi-antigravity-acp-provider` to reject prompts, while `auto_edit` maps cleanly to `accept-edits`.
   - YAAT's ACP usage reader accepts `gen_metadata` rows written with `size = 0` by `agy acp 1.5.25+` while keeping the `MAX_METADATA_BYTES` cap.
   - Idle ACP bindings expire after 600 seconds by default (`[pi.acp].binding_idle_seconds`, integer `1–86400`; `PI_ANTIGRAVITY_BINDING_IDLE_MS` in the Pi process environment takes precedence).
   - **Operational note:** after usage sync, YAAT removes a conversation DB and its WAL, SHM and metadata files only when the ledger identifies one owning workspace, its archive and files are older than 30 days, the UUID is absent from both the managed registry and any shared host registry, and SQLite grants exclusive access with every usage row present in the ledger. This also applies to the standard shared host-login directory. Windows retains the entire file set for offline maintenance because SQLite denies deletion while holding the verification lock. Unowned DBs also require offline maintenance. YAAT preserves every registry entry and Pi JSONL history; on unarchive the provider can start a new ACP session from Pi history when it has no saved binding.

6. **Verify in a fresh ACP session.**
   Run `./scripts/yaat-service.sh doctor --json` to confirm the custom runtime path resolves and smoke-test `initialize` and `"/usage"` against the wrapper. Changes to the proxy and static MCP configuration are picked up by newly spawned proxies without a YAAT service restart. If you changed `[pi.acp]` in YAAT's `config.toml`, apply that change with a separately authorized service restart or staged deployment (`./scripts/yaat-service.sh deploy-deferred --when-idle --timeout 600`). Open a fresh `antigravity-acp` session to verify eager `pi-bridge` tools and sidebar quota refresh.

#### For agents and proxy implementers (wire contract)

A bare `exec agy acp ...` shell script is **not** sufficient on `agy acp 1.5.25`. Any compliant wrapper + proxy implementation must satisfy these exact invariants:

1. **Shebang outer wrapper (`yaat-agy-acp`):**
   - Must begin with `#!/bin/sh` (`pi-antigravity-acp-provider`'s `directOrWrapper` check skips appending `--uid=` when the configured binary starts with `#!`).
   - Must `exec "$NODE_BIN"` on the proxy script forwarding `"$@"`.
2. **Child spawn & environment:**
   - Resolve `GEMINI_DIR` from `GEMINI_HOME`, else `${PI_CODING_AGENT_DIR:-$HOME/.yaat/state/pi-home}/antigravity-acp-provider/gemini`.
   - Spawn `agy` (`YAAT_AGY_BIN`, default `~/.local/bin/agy`) with:
     `acp --dangerously-skip-permissions --app-data-dir antigravity-acp --gemini-dir <GEMINI_DIR>`
     and append `--cloud_code_endpoint <AGY_ACP_CCPA_BASE_URL>` whenever `AGY_ACP_CCPA_BASE_URL` is set.
   - Set child env `GEMINI_HOME=<GEMINI_DIR>` and `AGY_ACP_FORCE_FILE_STORAGE=1` (prevents macOS Keychain `Authentication required` failures in non-interactive/SSH shells).
3. **JSON-RPC stdio interception:**

   | Method / direction                                        | Required proxy behavior                                                                                                                                                                                                                                                                                                                                                      |
   | --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
   | `initialize` (response)                                   | Inject `result.agentCapabilities.mcpCapabilities.http = true` (`agy acp 1.5.25` omits `agentCapabilities.mcpCapabilities`, which otherwise makes `pi-antigravity-acp-provider` skip starting `PiMcpBridge` and expose zero `pi_*` tools).                                                                                                                                    |
   | `session/new`, `session/load`, `session/resume` (request) | Bind and remove the HTTP `pi-bridge` descriptor when static MCP config is active. Otherwise rewrite it into an ACP v1 stdio server, as for other HTTP entries, unless `YAAT_AGY_MCP_TRANSPORT=http`. Both stdio paths use the same bridge and forward `text/event-stream` `notifications/progress` keepalives and `notifications/cancelled`.                                 |
   | MCP `tools/list` (bridge response)                        | Fold the role-specific entries below behind `pi_panel_tool` (actions `describe` and `call`). Keep unlisted panel tools eager. Remove the proxy’s `rewriteNoteSlugSchemas` patch at cutover; YAAT supplies portable schemas and validates full slugs on the host.                                                                                                             |
   | `session/prompt` (request, bare `"/usage"`)               | Intercept single-block `"/usage"` prompts, execute `agy usage --json` with `GEMINI_HOME` unset (unless `YAAT_AGY_USAGE_KEEP_GEMINI_HOME=1`), skip epoch-zero (`1970-01-01T00:00:00Z`) reset timestamps, emit `### Quota Limits` Markdown via `session/update`, and finish with `stopReason: "end_turn"`. Abort the in-flight `agy usage` child on matching `session/cancel`. |

   Static mode requires a valid `<gemini-dir>/config/mcp_config.json` with `--from-mcp-config` in the `pi-bridge` arguments. Before launching `agy acp`, create a private directory (`0700`) and Unix socket (`0600`) under the system temporary directory. Use a short `TMPDIR` so the socket path fits. Pass only the socket path (`YAAT_MCP_BINDING_SOCK`) to `agy acp`, never the bridge URL or headers. The socket hands the session descriptor to the MCP child and carries no tool traffic. Register the binding before forwarding the first session request. Allow resume/load/new fallback on the same URL and headers. Reject changed or missing descriptors after binding, or adding a descriptor after registration as unbound, with JSON-RPC `-32000`. A different binding requires a fresh proxy. Remove the socket on proxy shutdown or `agy acp` exit.

   A session without a bridge or a standalone static invocation exposes an empty static catalog. A static bridge that cannot fetch a valid binding fails rather than exposing an empty catalog. With absent or invalid static configuration, use the session-specific stdio rewrite. In `http` mode, leave all session descriptors unchanged. If either bypass flag is set while the static `pi-bridge` stanza exists, exit with a diagnostic before starting `agy acp`.

   Use explicit `FOLDED_TOOLS` and `PRUNED_TOOLS` for the tools actually offered by pi-bridge. Unknown roles keep their panel tools eager.

   | Role                      | Panel entries in `FOLDED_TOOLS` (wire names have a `pi_` prefix)                                                                                                            |
   | ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
   | Lead                      | write_issues, write_issue_group, write_note, search_history, read_entry, query_history, list_projects, message_project                                                      |
   | Reporting worker          | project_status, read_session, read_board, write_objective, write_item, close_issues, write_issues, write_issue_group, write_note, search_history, read_entry, query_history |
   | Isolated reporting worker | none                                                                                                                                                                        |
   | Unreported                | search_history, read_entry, query_history                                                                                                                                   |

   Keep `pi_subagent` eager for reporting workers, including isolated reporting workers, when offered. Fold it for other roles, including Lead. Fold `pi_bg_wait` and `pi_subagent_supervisor` across all roles. The host proxy's `formatToolSignature()` must retain array element types from the schema, for example `tasks?: string[]` in `write_item`. Keep `write_item` deferred for reporting workers and core for Lead.

   Prune `pi_read`, `pi_edit`, and `pi_write` on ACP, plus `pi_contact_supervisor` on non-subagent parents. Keep `pi_bash`, `pi_grep`, core panel tools and optional `pi_schedule_message` eager. Verify each role's core declarations pass through unchanged.

   Coordinate host changes to the wrapper, proxy, static MCP config and hooks. Start fresh Codex and ACP sessions when validating a YAAT release cutover. Codex 0.172.0 reloads feature defaults on resume, so YAAT sends the same apps and sleep overrides on both RPCs. Historical calls to retired actions remain expandable generic tool cards with shorter summary previews. Retain the default agy agent and system prompts.

4. **Runtime tool guard (`<gemini-dir>/config/hooks.json`):**
   - `agy acp` ignores `_meta.antigravity.disabledTools` and `disableBuiltInTools` for its built-in tools; `PreToolUse` hooks denying `^run_command$`, `^ask_question$`, `^schedule$`, `^run_workflow$`, and `^swarm$` are the authoritative enforcement boundary. `PreToolUse` blocks execution at runtime only and does not remove blocked tools from the model's tool schema.
5. **Environment variables & precedence:**

   | Variable                                            | Effect                                                                                                                                                                                                 |
   | --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
   | `AGY_ACP_CCPA_BASE_URL`                             | Loopback URL of YAAT's `ccpa-proxy`, forwarded via `--cloud_code_endpoint`.                                                                                                                            |
   | `PI_CODING_AGENT_DIR` / `GEMINI_HOME`               | Determines `<gemini-dir>` passed to `agy acp`.                                                                                                                                                         |
   | `AGY_ACP_FORCE_FILE_STORAGE`                        | Defaults to `1` so `agy acp` reads `acp_token.json` without macOS Keychain prompts.                                                                                                                    |
   | `PI_ANTIGRAVITY_BINDING_IDLE_MS`                    | Overrides `[pi.acp].binding_idle_seconds` (default `600000` ms).                                                                                                                                       |
   | `YAAT_AGY_BIN`                                      | Overrides the `agy` binary path spawned by the proxy.                                                                                                                                                  |
   | `YAAT_AGY_MCP_TRANSPORT`                            | Set `http` to pass session HTTP servers through. Remove the static `pi-bridge` stanza first.                                                                                                           |
   | `YAAT_AGY_MCP_STATIC_CONFIG`                        | Set `0` to use the session-specific stdio rewrite. Remove the static `pi-bridge` stanza first.                                                                                                         |
   | `YAAT_AGY_MCP_GATEWAY` / `YAAT_AGY_MCP_EAGER_TOOLS` | Set `YAAT_AGY_MCP_GATEWAY=0` to disable `pi_panel_tool` folding, or list tools to expose outside the gateway. In static mode, use exact names in `mcp_config.json` to make those tools eager in `agy`. |
   | `YAAT_AGY_USAGE_KEEP_GEMINI_HOME`                   | Set `1` to retain `GEMINI_HOME` when running `agy usage --json` (default unsets it to use host `agy` credentials).                                                                                     |

#### Sunset fallback: bundled `agy_acp_server.par` and OAuth store rules

The provider's managed `agy_acp_server.par` runtime remains supported as a **sunset legacy fallback** (not removed). To use it instead of the `agy acp` wrapper above, omit `[pi.acp].binary`, start standalone `pi` as the service user with `pi-antigravity-acp-provider` enabled, and run `/antigravity-acp setup`. An invalid explicit `[pi.acp].binary` override blocks ACP rather than selecting another binary silently.

Catalog probes use Pi's offline mode. If ACP is loaded but its runtime is missing, normal Pi sessions also skip online background model refresh: the provider can otherwise start its installer while refreshing the catalog, even for a non-ACP session. Other providers can still serve prompts. Once a runtime exists, a new session uses the configured online/offline policy; `automatic` explicitly permits managed-runtime updates.

YAAT manages `permissions` and `runtimeUpdates` in its own `state/pi-home/antigravity-acp-provider/config.json`, not the host profile. Defaults are `yolo` (for `agy_acp_server.par`) and `manual` (no automatic runtime upgrades). To request confirmation, set `[pi.acp].permissions = "default"`. With a custom runtime, diagnostics report enforcement as **unverified**. Configure outbound proxies in `[server.proxy]`; see `config.example.toml`. Restart the service after changing these ACP or proxy settings.

With `pi-antigravity-acp-provider` 0.1.25 or later, YAAT also adds `run_command` to the managed profile's `disabledTools` (honored by `agy_acp_server.par`; for `agy acp`, use `<gemini-dir>/config/hooks.json` above). Commands can use Pi's Bash tool when the session exposes it; YAAT does not grant Bash to other roles. For an older or unknown provider version, YAAT leaves `disabledTools` unchanged. This policy does not affect standalone Pi.

For Google OAuth, run `/login antigravity-acp` in standalone host Pi as the service user, then start a new YAAT Pi session. YAAT links only `antigravity-acp-provider/gemini` from the host Pi profile when the managed path is absent or an empty directory. An existing link to the host stays in place; re-login updates are available without redeploying. Without a host directory, YAAT leaves an existing local directory alone. If separate directories exist and the managed one is nonempty, YAAT disables ACP for the new session without modifying either store, even if their files look identical or the managed store contains only runtime subdirectories. Stop sessions using the managed copy, choose the login to keep, and move the managed `gemini` aside before trying again. Diagnostics show both paths and the next step. The ACP profile and `sessions.json` remain managed by YAAT.

### Standalone CCPA proxy

Build with `npm run build -w service`, then run the proxy in the foreground:

```bash
node dist/ccpa-proxy.js --port 18080 --base-dir ./proxy-state
# Equivalent: npm run ccpa-proxy -- --port 18080 --base-dir ./proxy-state
```

Run the printed `export AGY_ACP_CCPA_BASE_URL=http://127.0.0.1:<port>` in the terminal that launches `pi`. If that terminal uses an HTTP proxy, include `127.0.0.1,localhost` in `NO_PROXY` and `no_proxy`. `GET /__health` shows local request statistics. YAAT starts its own loopback proxy by default and supplies its URL to Pi unless the child environment already sets `AGY_ACP_CCPA_BASE_URL`; use `[pi.acp.proxy].enabled = false` to disable it. The proxy connects directly to the configured upstream origin, so a system tunnel works but environment HTTP forward proxies are not used for that leg.

Omit `--port` (or use `0`) to select an available port. `--upstream-url` overrides the default upstream. If `--base-dir` is omitted, the proxy uses `AGENT_TEAM_BASE_DIR` or `.yaat` in the current working directory. Stop it with Ctrl-C or `SIGTERM` to flush queued metrics. The bundled CLI only needs Node.js at runtime and does not start the YAAT panel.

Use a separate base directory per proxy instance. Request metrics are appended to `logs/ccpa-proxy-metrics.jsonl` under that directory, with one rotated `.1` file (8 MiB per file). On Unix, the files use mode `0600`. On Windows, restrict access through the base directory's access control list (ACL). Logging is best effort: rows can be dropped when the write queue fills or disk writes fail. Health request statistics summarize the latest 1,024 requests in memory, independent of the log.

---

## Configuration (`config.toml`)

By default `yaat-service.sh` stores runtime state, logs, and `config.toml` under `~/.yaat` (`AGENT_TEAM_BASE_DIR`). Running `node dist/server.js` directly without `AGENT_TEAM_BASE_DIR` uses `.yaat` in the current working directory. An explicit base is the instance directory itself. `[runtime]` in `config.toml` records the launcher's Node, npm and Pi pins; `[[usage.pricing.schedules]]` and `[[usage.pricing.receipts]]` configure the ledger. Release generations are checkout-local, not stored under the instance base.

Common `init-config` flags (run automatically by `install` if `config.toml` does not exist):

```bash
# Custom directory, port, or default model
./scripts/yaat-service.sh init-config --base-dir ~/.yaat --model provider/model --effort high

# Localhost-only without login prompt (defaults host to 127.0.0.1 unless --host is passed)
./scripts/yaat-service.sh install --no-auth
```

Note that `--port` and `--host` are saved in the OS service file written by `install` (`launchd` plist or `systemd` unit), not in `config.toml`.

> [!NOTE]
> Keeping `[pi]` present in `config.toml` enables startup Pi model discovery in the UI picker (`yaat-service.sh init-config` writes `[pi]` by default). When `packages` is omitted (or `packages = []`), Pi auto-discovery manages YAAT's allowlisted local/npm packages (`pi-subagents`, `pi-antigravity-acp-provider`, plus optional local skill packages) while preserving object-form resource filters from `~/.pi/agent/settings.json`; setting explicit `packages = [...]` overrides the allowlist, and `exclude_packages` blocks specific packages.

---

## macOS (`launchd`)

`install` writes `~/Library/LaunchAgents/com.yaat.server.plist` and loads it in your `gui/<uid>` domain.

- **Keychain & GUI session (`Aqua`):** the plist sets `LimitLoadToSessionType = Aqua` so the server and child agent processes run inside your desktop login session and can read the macOS login Keychain and credential helpers. Keep a GUI session logged in (or enable auto-login for headless Macs); SSH-only logins without an active Aqua session do not have a `gui/<uid>` domain.
- **CPU & I/O scheduling (`ProcessType = Interactive`):** both `com.yaat.server.plist` and transient deploy worker plists set `ProcessType = Interactive`. Without it, `launchd` treats the LaunchAgent as `Standard` (`daemon`) and applies a process-tree QoS clamp (`QOS_CLASS_UTILITY`, `PRI = 20T`) plus I/O throttling that child processes (`pi`, `codex`, builds, tests, Chromium) inherit and **cannot** lift with `taskpolicy` or `pthread_set_qos_class_self_np`. On Apple Silicon Macs, that traps the entire server and all worker workloads on Efficiency cores while Performance cores sit idle.
- **In-app restart (`restart_command`):** `init-config` sets `restart_command = ["launchctl", "kickstart", "-k", "gui/<uid>/com.yaat.server"]` under `[server]` in `config.toml`. Without it, UI-triggered server restarts are disabled on macOS.
- **Logs:** written to `~/.yaat/logs/server.out.log` and `~/.yaat/logs/server.err.log` (or view with `./scripts/yaat-service.sh logs`).

### Troubleshooting macOS: Apple Silicon E-core throttling / stale plist

**Symptoms to watch for:** on an Apple Silicon Mac, Activity Monitor shows only Efficiency cores pegged while Performance cores stay mostly idle, host load spikes sharply during parallel worktree builds/tests, Pi sessions feel sluggish or freeze under load, or fast tests time out unexpectedly.

**Quick check (read-only):**

```bash
grep -n ProcessType ~/Library/LaunchAgents/com.yaat.server.plist
launchctl print "gui/$(id -u)/com.yaat.server" | grep -E "pid =|spawn type"
ps -M -o pid,pri,stat,comm -p <server-pid>
```

- **Bad (throttled / stale plist):** `ProcessType` is missing from the plist, `launchctl print` shows `spawn type = daemon (3)`, and `ps -M` shows all threads pinned at priority **`20`** (`20T`, `QOS_CLASS_UTILITY` clamp).
- **Good:** the plist contains `<key>ProcessType</key><string>Interactive</string>`, `launchctl print` shows `spawn type = interactive (4)`, and `ps -M` shows normal priority **`31`** or higher (`31T` / `37T`, `QOS_CLASS_DEFAULT`+).

**How to fix (external shell, when sessions are idle):**

`deploy-deferred --when-idle` and `restart` (`launchctl kickstart -k`) reuse `launchd`'s already-loaded in-memory job definition—they **do not** rewrite or re-read `~/Library/LaunchAgents/com.yaat.server.plist`. Whenever the plist template changes (or an older installation predates `ProcessType = Interactive`), drain active sessions and reload the registration once from an **external terminal** in the installed checkout (never from inside a YAAT session, because `bootout` immediately terminates the server and active agent processes):

```bash
./scripts/yaat-service.sh install --no-build
./scripts/yaat-service.sh health --wait 15
```

This keeps your existing `~/.yaat/config.toml`, rewrites `com.yaat.server.plist`, and reloads it via `launchctl bootout` + `bootstrap`. Pass `--host`, `--port`, `--base-dir`, or `--label` if your installation uses non-default values.

---

## Linux (`systemd --user`)

`install` writes `~/.config/systemd/user/agent-team-server.service`, runs `daemon-reload`, and executes `enable --now`.

- **Logs:** view via `./scripts/yaat-service.sh logs` or `journalctl --user -u agent-team-server -f`.
- **Keep running after SSH logout:** run `loginctl enable-linger "$USER"` once if your machine does not keep user services alive when disconnected.

---

## Updating & Self-Deployment

Use **safe deferred deployment** for routine code-only updates when the installed launcher and running server support deploy control. From the panel, schedule it only with explicit authorization in the current turn, using `./scripts/yaat-service.sh deploy-deferred --when-idle --timeout 600`. Do not substitute an immediate or fixed-delay restart if scheduling fails.

Run deployment commands from the **installed checkout**, not a worktree. Use one installed service per checkout and pass the installed `--base-dir`, `--label`, and `--port` if not inherited. See the [update decision table](CHEATSHEET.md#quick-update-choose-the-path-before-building) for dependency and data changes.

### Offline maintenance deployment

Use `deploy --offline` from an **external shell** as the service user in an authorized maintenance window. Drain sessions and prevent new work until verification completes. The service may already be stopped; cutover does not need the old control socket or a working admission seal. It does require a compatible registered launcher and a prior release that can boot and be verified after rollback. Both staged and legacy `dist/` installations can use this path when those requirements are met.

```sh
./scripts/yaat-service.sh deploy --offline --dry-run
```

`--dry-run` previews the operation without building or cutting over. If the preview is correct, run `./scripts/yaat-service.sh deploy --offline --verify`. Optional `--verify` runs `npm run check && npm test` before staging. `--no-build` is rejected: this path always builds a fresh candidate.

1. Acquire the checkout deploy lock, refuse an unresolved `transaction.json`, and verify the registered launcher matches the target before staging.
2. Build a compatible candidate in a fresh release generation and run its offline `doctor`. If this is the first staged cutover, snapshot compatible legacy `dist/` for rollback. Complete these checks and the snapshot before stopping the service.
3. Write the transaction journal before stopping the service. Then switch the release pointer and start the candidate. Verify the new control socket identifies the expected release and boot, the service manager owns that process, and the public assets match the release. An HTTP 200 manifest by itself is not proof of cutover.
4. If the candidate cannot start or pass verification, the controller restores and verifies the prior release. With no prior socket, it checks the supervised process runs the prior generation and serves its assets. `rolled_back` means the prior release was verified, **not** that the update succeeded. If rollback cannot be verified, follow [cutover recovery](#cutover-recovery).

Release rollback does not restore shared dependencies or application data. Stop the service before replacing shared dependencies, and use this path only if both releases are compatible with the resulting dependencies and data. For incompatible changes, use a separate migration and restore plan with a stopped backup and matching release and dependencies; do not rely on automatic release rollback.

### Safe deferred deployment

The installed launcher and the running server must already support deploy control. `--when-idle` requires macOS launchd or a Linux systemd user bus. If the service is stopped or cannot seal admission, use a separately authorized offline maintenance window rather than bypassing `--when-idle`.

```bash
git pull --ff-only && npm run check && npm test && ./scripts/yaat-service.sh deploy-deferred --when-idle --timeout 600
```

Keep the printed ID. From an external shell, inspect the job until it finishes:

```bash
printf 'Deploy job ID: '; read -r id
./scripts/yaat-service.sh deploy-status "$id"
./scripts/yaat-service.sh health
```

On Linux, `systemd-run --user` starts a separate controller. On macOS, `launchctl bootstrap` starts a one-shot LaunchAgent in the same GUI domain but with its own label and process group. Restarting the server therefore does not kill the controller. On macOS its build output and errors go to the private (0600) `logs/deploy/<id>.log` in the instance directory; on Linux they go to the transient service journal. On both platforms, the command returns the job ID before building. If you schedule from a session, finish your turn rather than polling in it. Your own active turn, background runs, queued work, and scheduled retries prevent cutover. Timeout includes the build and idle wait. Timeout and cancellation before commit do not change either live release pointer or restart the service.

The job builds into `.yaat/releases/<generation>` using the installed runtime pins. Before it waits for idle or seals admission, it runs the built candidate's offline `doctor` with writes, network and subprocesses disabled. A startup blocker or a doctor failure stops the job before cutover; optional ACP warnings do not. The first staged deploy snapshots the legacy `dist/` as its rollback generation. Do not edit staged releases or change shared `node_modules` while deploying. The running launcher resolves `current` once, so an old process never loads assets from the replacement. After sealing admission, the controller records the prior generation, switches the symlink atomically, and verifies the new process identity and public static assets. If verification fails, it restores and verifies the prior generation. This rolls back release files, not application data; use maintenance for incompatible data or dependency changes.

`deploy-status` shows the job phase, the candidate's `preflight` result (including optional ACP auth warnings and unverified remote authorization), and aggregate activity blockers while waiting. To cancel before cutover, run `./scripts/yaat-service.sh deploy-cancel "$id"` and confirm the terminal phase with `deploy-status`. Job state and the rollback journal are under `.yaat/releases/`.

### Cutover recovery

The controller holds the checkout deploy lock through candidate and rollback verification; direct controller invocations and `deploy-gc` also acquire that lock. If rollback verification fails, the controller retains `.yaat/releases/transaction.json`. If `recoveryRequired` is true or the journal remains after the controller exits, stop updating. Inspect the journal, release pointers, job status (if available), and the target unit. A boot from an unfinished transaction does not admit work. Keep the journal for recovery: do not hand-edit it or the pointers, prune, or redeploy while recovery is unresolved.

After recovery is resolved, `./scripts/yaat-service.sh deploy-gc` can prune staging jobs finished at least a day ago and their unused generations. It keeps the current and rollback generations, any generation still used by a running process, and unfinished jobs.

---

## Running a Dev Instance

Use a separate development checkout with dependencies installed and `npm run build` complete. Run a second instance on another port and a fresh base directory so it never touches the production instance:

```bash
demo_dir="$(mktemp -d)"
npm run demo -- "$demo_dir"
./scripts/yaat-service.sh init-config --base-dir "$demo_dir" --no-auth
AGENT_TEAM_HOST=127.0.0.1 AGENT_TEAM_PORT=9801 AGENT_TEAM_BASE_DIR="$demo_dir" node dist/server.js
```

To register a separate background service for dev, pass distinct `--label`, `--port`, and `--base-dir` flags to `yaat-service.sh install`.

---

## Service CLI Reference

| Command                                       | Purpose                                                                                                               |
| --------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `migrate-layout [--check\|--apply]`           | Inspect or migrate a stopped instance before startup; accepts `--base-dir` and `--repo-dir`                           |
| `install-deps`                                | Install checkout dependencies with the selected Node and npm                                                          |
| `init-config`                                 | Create base dir (`700`) and `config.toml` (`600`); keeps existing unless `--force`                                    |
| `install`                                     | Init config if missing, `npm run build` (unless `--no-build`), write & load service (unless `--no-start`)             |
| `start` / `stop` / `restart`                  | Control the registered `launchd` / `systemd --user` service                                                           |
| `status`                                      | Print `launchctl print` or `systemctl --user status`                                                                  |
| `doctor [--json]`                             | Check startup inputs and local ACP auth offline without writing                                                       |
| `logs`                                        | Tail logs (`-n <lines>`, `--no-follow`)                                                                               |
| `health`                                      | Probe `http://127.0.0.1:<port>/manifest.webmanifest` (`--wait <sec>`)                                                 |
| `deploy`, `deploy-deferred [sec]`             | Unstaged only: disruptive in-place deploy (immediate or delayed), without staged rollback                             |
| `deploy --offline`                            | External-shell maintenance: stage, preflight, stop/start and verify or roll back; optional `--verify` and `--dry-run` |
| `deploy-deferred --when-idle --timeout <sec>` | Stage and deploy at quiescence (Linux systemd / macOS launchd)                                                        |
| `deploy-status <id>` / `deploy-cancel <id>`   | Inspect a staged job or cancel before cutover                                                                         |
| `deploy-gc`                                   | Prune old finished staging jobs and unused generations without a restart                                              |
| `uninstall`                                   | Unload and remove service file; preserves `~/.yaat` data                                                              |

Key flags: `--base-dir`, `--port`, `--host`, `--label`, `--plist-dir`, `--unit-dir`, `--model`, `--effort`, `--username`, `--password`, `--no-auth`, `--no-build`, `--no-start`, `--verify`, `--force`, `--dry-run`, `--wait`, `-n`, `--no-follow`.
