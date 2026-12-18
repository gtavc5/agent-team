# Deploying YAAT (Agent Team)

For copy-paste commands, start with the [operator cheatsheet](CHEATSHEET.md). This manual covers configuration, manager-specific behavior and recovery.

From a fresh clone:

```bash
./scripts/setup-prereqs.sh --install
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

- **Layer 1 — [`scripts/setup-prereqs.sh`](../scripts/setup-prereqs.sh):** one-time machine prerequisites (Node.js 26+, Pi runtime and packages, plus `afsctool` on macOS for APFS transparent compression).
- **Layer 2 — [`scripts/yaat-service.sh`](../scripts/yaat-service.sh) + [`scripts/start-server.sh`](../scripts/start-server.sh):** config generation, build, OS service registration, health check, and safe deferred self-redeploy.

The shell entry point locates Node.js 26+ and hands off to the typed operator CLI. `install-deps` and `init-config` work before checkout dependencies are installed. If no compatible Node can be found, `stop` and `status` still work for emergency recovery: pass the installed `--label` (default labels still apply). The fallback accepts target selectors (`--base-dir`, `--port`, `--host`, `--label`, `--plist-dir`, `--unit-dir`) and `--dry-run`, and only calls the registered OS manager. It never loads a new registration or deploys.

When installing with an existing `config.toml`, YAAT checks authentication, restart settings and user language using the checkout TOML parser (`smol-toml`) if installed. Without it, bootstrap can continue, but those settings are unverified: the installer binds to loopback unless you explicitly select a host.

Run installation from a shell where your preferred Node 26+ and Pi are available. Service startup and deferred deploy use the instance's verified executables without loading a login shell. Homebrew tools use stable links. If a pin disappears or Node becomes unsupported, startup can discover another supported Node. `setup-prereqs.sh --check` reports replacements with `[stale-pin]`. Install and deploy commands refresh stale pins when valid replacements are available. Malformed runtime tables still block startup. Python/pip and OpenSSL are not server prerequisites; Node crypto can generate login secrets.

### Diagnose a new installation

Open **# → Service diagnostics** in the sidebar for the running service's effective settings and last model probe; `?debug=1` opens that debug toolbar on load. Offline, unhealthy, or degraded installations show an indicator dot on **#** while collapsed and on **Service diagnostics** when expanded. `GET /api/diagnostics` exposes the same report as JSON to an agent, with the panel's normal authentication. Each issue gives a stage, stable code, effective value/source, affected capability, and next step. Proxy values are not printed.

After building, you can diagnose an instance even if the service did not start:

```bash
./scripts/yaat-service.sh doctor --base-dir "$HOME/.yaat"
./scripts/yaat-service.sh doctor --base-dir "$HOME/.yaat" --json
```

`doctor` uses the instance's Node pin and the current release (or `dist/` before the first staged deployment). It reads configuration and local startup inputs and exits nonzero on a startup blocker. Optional ACP profile, runtime and local credential problems—and on macOS a missing `afsctool` (`MISSING_AFSCTOOL`)—are reported separately and do not block panel startup. The offline check starts no backend or provider extension, makes no network or quota calls, and does not write to the instance or host profiles. Remote authorization and the live model catalog are unverified offline. Use the panel report to see the running instance's model discovery and to compare its `systemd --user` or `launchd` environment with the terminal's.

### Optional Pi web research

With `pi-subagents` installed, Pi sessions can delegate public research to `researcher` and citation checks to `evidence-auditor`. The bundled agents have only `read`, `web_search` and `fetch_content`. Web tools send queries and URLs to DeepSeek. [Standalone Search & Fetch](https://api-docs.deepseek.com/guides/search/) cost ¥5 per 1,000 successful non-empty requests, separate from model usage. Native Codex is unaffected.

`[pi.web_research] enabled = "auto"` checks Pi's stored `deepseek` credential, then the provider key in `models.json`, then `DEEPSEEK_API_KEY` in the service environment, independently of `enabledModels`. A stored credential takes priority even if invalid. The check does not execute `!` commands; Pi resolves the key at runtime. Set `enabled = true` to advertise without a detected key or `false` to opt out. User and project agents take precedence and remain available when opted out. YAAT reloads the setting without a service restart and updates the managed home on the next Pi launch. Reopen existing Pi sessions to refresh discovery.

YAAT sets the following Pi subagent defaults only when `[[agent_presets]]` includes the exact model ID:

| Subagent                                   | Preset model ID                     | Default effort |
| ------------------------------------------ | ----------------------------------- | -------------- |
| `scout`                                    | `openai-codex/gpt-6.3-astra`        | `low`          |
| `worker`                                   | `openai-codex/gpt-6.2-sol`          | `medium`       |
| `reviewer`                                 | `deepseek/deepseek-flash`           | `high`         |
| `researcher` (managed web research active) | `antigravity-acp/gemini-4-hydrogen` | `xhigh`        |

Host Pi `subagents.agentOverrides` take precedence field by field. YAAT sets no model or effort override for `oracle` or `evidence-auditor`. See `[pi.subagents]` in [config.example.toml](../config.example.toml) to adjust the default delegation policy or advertised roles.

### Optional Antigravity ACP runtime

YAAT uses the official `agy acp` CLI through its bundled Pi provider. It does not install or upgrade `agy`. If `agy` is missing or too old, other configured providers remain usable.

1. **Make `agy` 1.5.30 or later available on the YAAT service's `PATH`.** Check `agy --version` as the service user. On Windows, install the native `agy.exe`; shell scripts and `.cmd` launchers are not supported for ACP. An installed service does not load your interactive shell's `PATH`. The old `[pi.acp].binary` setting is ignored and reported as a warning; remove it from `config.toml`. No host wrapper, proxy script, mount overlay, or namespace setup is needed.
2. **Authenticate as the service user.** Run `agy login` for Google OAuth, or provide `GEMINI_API_KEY` in the service environment. YAAT uses the native `agy` login independently of Pi's credential store. On ACP startup, YAAT compares the host `agy` OAuth credential fingerprint and syncs changed credentials into `<yaat-dir>/state/acp-home/antigravity-acp`. It does not write back to the host login store. After changing the host login, start a fresh ACP session.
3. **Verify the runtime.** Run `./scripts/yaat-service.sh doctor --json` for local diagnostics, then open a fresh `antigravity-acp` session to check the panel tools. With OAuth, `agy usage --json` verifies the native login for account quota refresh. See [config.example.toml](../config.example.toml) for optional ACP policy settings. Restart the service after editing `config.toml`.

#### Private ACP home and tool policy

YAAT owns `<yaat-dir>/state/acp-home/`. Under `config/` it generates `mcp_config.json` for the static `pi-bridge` stdio server and `hooks.json` for the `PreToolUse` guard. These use the active release's `agy-mcp-stdio.mjs` and `agy-hook.mjs`; no manual edits to host or repository configuration are needed. The static stdio bridge carries the Pi session's role-scoped tools with a 1,800-second MCP deadline instead of using `agy`'s dynamic HTTP MCP transport.

The hook denies `run_command`, `ask_question`, `schedule`, `run_workflow`, and `swarm`. It blocks execution, not the tool declaration. Use Pi's Bash or panel question tool when the role offers it; the hook does not grant those tools to other roles. In read-only sessions, the hook allows only read-only native tools and calls to the Pi bridge, whose own tool catalog is restricted to read-only tools.

The ACP provider's `config.json` and `sessions.json` remain YAAT-managed in the private Pi profile. Catalog probes use Pi's offline mode. Unknown or retired config keys do not install or select a different runtime.

After usage sync, YAAT removes a private ACP conversation DB (its WAL, SHM and metadata files) and the matching `state/acp-home/antigravity-acp/brain/<uuid>` directory only when the ledger identifies one owning workspace, its archive and conversation files are older than 7 days, no active or non-expired workspace references the session, any managed `sessions.json` binding for that UUID is stale (`lastActive` older than 7 days) and atomically unbound under the registry lock before deletion, and SQLite grants exclusive access with every usage row present in the ledger. Windows retains the entire file set for offline maintenance because SQLite denies deletion while holding the verification lock. Unowned or unlinked DBs and brain directories also require offline maintenance because complete usage accounting cannot be proven safely online. Active/other `sessions.json` entries and Pi JSONL history are preserved; on unarchive the provider can start a new ACP session from Pi history when it has no saved binding.

#### Panel tool folding

The stdio bridge exposes deferred panel tools through `pi_panel_tool` with `describe` and `call` actions. It folds only tools offered by the session's Pi bridge. Unknown roles keep their panel tools eager except for the cross-role rules below.

| Role                      | Folded panel tools (wire names have a `pi_` prefix)                                                                                                                         |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Lead                      | write_issues, write_issue_group, write_note, search_history, read_entry, query_history, list_projects, message_project                                                      |
| Reporting worker          | project_status, read_session, read_board, write_objective, write_item, close_issues, write_issues, write_issue_group, write_note, search_history, read_entry, query_history |
| Isolated reporting worker | none                                                                                                                                                                        |
| Unreported                | search_history, read_entry, query_history                                                                                                                                   |

Keep `pi_subagent` eager across roles whenever offered by the session's Pi bridge (read-only sessions omit it). Fold `pi_bg_wait`, `pi_subagent_supervisor`, and optional `pi_schedule_message` across roles. Tool signatures retain array element types, for example `tasks?: string[]` in `write_item`. `write_item` remains deferred for reporting workers and eager for Lead.

Prune `pi_read`, `pi_edit`, and `pi_write` on ACP, plus `pi_contact_supervisor` on non-subagent parents. Keep `pi_bash`, `pi_grep`, `pi_web_search`, `pi_fetch_content` and core panel tools eager when the role offers them. If Pi grants neither `write` nor `edit`, the `agy` child runs with the native read-only guard. This also applies to agents allowed to use `pi_bash`; the guard does not sandbox Pi-granted tools. Historical calls to retired actions remain expandable generic tool cards.

#### Built-in CCPA proxy

YAAT's built-in loopback CCPA proxy is enabled by default. An explicit `AGY_ACP_CCPA_BASE_URL` in the child environment takes precedence; use `[pi.acp.proxy].enabled = false` to disable the built-in proxy. The proxy connects directly to its configured upstream origin rather than using environment HTTP forward proxies on that leg. Its private `logs/ccpa-proxy-metrics.jsonl` is best-effort and rotates at 8 MiB with one retained file.

---

## Configuration (`config.toml`)

By default `yaat-service.sh` stores runtime state, logs, and `config.toml` under `~/.yaat` (`AGENT_TEAM_BASE_DIR`). Running `node dist/server.js` directly without `AGENT_TEAM_BASE_DIR` uses `.yaat` in the current working directory. An explicit base is the instance directory itself. Release generations are checkout-local, not stored under the instance base.

See **[config.example.toml](../config.example.toml)** for the full reference of all `config.toml` sections (including `[runtime]`, `[[usage.pricing.schedules]]`, and `[[usage.pricing.receipts]]`), defaults, and restart requirements. Unknown or retired keys in `config.toml` are ignored; invalid values for active keys fail fast and are reported by `./scripts/yaat-service.sh doctor --json`.

Common `init-config` flags (run automatically by `install` if `config.toml` does not exist):

```bash
# Custom directory, port, or default model
./scripts/yaat-service.sh init-config --base-dir ~/.yaat --model provider/model --effort high

# Localhost-only without login prompt (defaults host to 127.0.0.1 unless --host is passed)
./scripts/yaat-service.sh install --no-auth
```

Note that `--port` and `--host` are saved in the OS service file written by `install` (`launchd` plist or `systemd` unit), not in `config.toml`.

---

## macOS (`launchd`)

`install` writes `~/Library/LaunchAgents/com.yaat.server.plist` and loads it in your `gui/<uid>` domain.

- **Keychain & GUI session (`Aqua`):** the plist sets `LimitLoadToSessionType = Aqua` so the server and child agent processes run inside your desktop login session and can read the macOS login Keychain and credential helpers. Keep a GUI session logged in (or enable auto-login for headless Macs); SSH-only logins without an active Aqua session do not have a `gui/<uid>` domain.
- **CPU & I/O scheduling (`ProcessType = Interactive`):** both `com.yaat.server.plist` and transient deploy worker plists set `ProcessType = Interactive`. Without it, `launchd` treats the LaunchAgent as `Standard` (`daemon`) and applies a process-tree QoS clamp (`QOS_CLASS_UTILITY`, `PRI = 20T`) plus I/O throttling that child processes (`pi`, `codex`, builds, tests, Chromium) inherit and **cannot** lift with `taskpolicy` or `pthread_set_qos_class_self_np`. On Apple Silicon Macs, that traps the entire server and all worker workloads on Efficiency cores while Performance cores sit idle.
- **In-app restart (`restart_command`):** `init-config` sets `restart_command = ["launchctl", "kickstart", "-k", "gui/<uid>/com.yaat.server"]` under `[server]` in `config.toml`. Without it, UI-triggered server restarts are disabled on macOS.
- **Logs:** written to `~/.yaat/logs/server.out.log` and `~/.yaat/logs/server.err.log` (or view with `./scripts/yaat-service.sh logs`).
- **APFS transparent compression (`afsctool`):** `./scripts/setup-prereqs.sh --install` (or `brew install afsctool`) installs `afsctool` so YAAT can transparently compress archived Pi session logs under `logs/pi-sessions/` without altering Pi's file format or resume semantics. Missing `afsctool` never blocks startup, deploys, or rollbacks; `./scripts/yaat-service.sh doctor --json`, `deploy --json`, and `deploy-deferred --json` surface a non-blocking `MISSING_AFSCTOOL` warning with the install command.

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

`deploy-deferred --when-idle` and `restart` (`launchctl kickstart -k`) reuse `launchd`'s already-loaded in-memory job definition—they **do not** rewrite or re-read `~/Library/LaunchAgents/com.yaat.server.plist`. If `deploy-status` reports `unitDrift` or the loaded job still has stale scheduling settings, drain active sessions and reload the registration once from an **external terminal** in the installed checkout (never from inside a YAAT session, because `bootout` immediately terminates the server and active agent processes):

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

YAAT keeps strictly **two release versions on disk** (`current` and `previous`) plus `state.json` under `.yaat/releases/`. Every completed deploy or rollback automatically prunes unused `gen-*` directories and legacy deploy files. Run deployment commands from the **installed checkout** (pass `--base-dir`, `--label`, and `--port` if non-default). All operator commands emit concise human output (`<= 20` lines) by default and structured JSON with `--json` (required for agents). See [Quick update](CHEATSHEET.md#quick-update).

`install` and deployments check the lockfile before building. Missing or changed dependencies trigger `npm ci --no-audit --no-fund`. Use `--dry-run` to preview the decision or `--offline` for cached packages only. `install-deps` forces a clean sync and falls back to `npm install` only without a lockfile. `install --no-build` skips dependency sync.

Both deploy modes save command output to `<instance>/logs/deploy/<id>.log` (0600). Check `deploy-status` for `logFile` and the bounded failure tail in `errorDetail`. Immediate `deploy --force` refreshes a changed service definition during cutover. Linux also reloads changed units on deferred cutover via `daemon-reload` followed by restart. On macOS, deferred deployment leaves registration intact and reports `unitDrift` with an external-shell command.

### Immediate force deployment & rollback

From an **external shell**, run `deploy --force` (optional `--verify`, `--dry-run`) or `rollback`:

```sh
./scripts/yaat-service.sh deploy --force --verify
./scripts/yaat-service.sh rollback
```

`deploy --force` cancels any waiting deferred deploy, stages a fresh generation under `.yaat/releases/gen-<id>` (snapshotting `dist/` on the first staged deploy), swaps `current`, restarts in place (`launchctl kickstart -k` on macOS, `systemctl --user restart` on Linux) or retries `bootstrap` when stopped, verifies identity and `/manifest.webmanifest`, rolls back to `previous` on failure, and auto-prunes unused generations.

### Safe deferred deployment

From inside a panel session, schedule a detached OS worker (`systemd-run --user` on Linux, one-shot LaunchAgent on macOS) and finish your turn:

```bash
git pull --ff-only && ./scripts/yaat-service.sh deploy-deferred --when-idle --timeout 600
./scripts/yaat-service.sh deploy-status
./scripts/yaat-service.sh deploy-cancel
```

With dependencies in sync the worker builds before waiting for idle. When dependencies drift, it waits for idle and seals the server before running npm and building. The worker renews the seal while npm runs and unseals on failure. Older servers cannot renew the lease. If the lease is expiring, the worker stops before cutover. Use an external shell for `deploy --force` once idle. Check `blockingWorkspaces` in `deploy-status` while waiting.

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

See the [operator cheatsheet](CHEATSHEET.md) or run the CLI with `--help` for the full command list (`install-deps`, `init-config`, `install`, `start`/`stop`/`restart`, `status`, `doctor`, `logs`, `health`, `deploy --force`, `rollback`, `deploy-deferred`, `deploy-status`, `deploy-cancel`, `uninstall`).

Key flags: `--json` (supported on all operator commands), `--base-dir`, `--port`, `--host`, `--label`, `--plist-dir`, `--unit-dir`, `--model`, `--effort`, `--username`, `--password`, `--no-auth`, `--no-build`, `--no-start`, `--verify`, `--force`, `--offline`, `--dry-run`, `--wait`, `-n`, `--no-follow`.
