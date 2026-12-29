# Deploying & Operating YAAT

For copy-paste install commands and quick symptom fixes, start with the [Operator Cheatsheet](CHEATSHEET.md). Run `./scripts/yaat-service.sh --help` for every command and flag. This guide covers platform details, provider setup, and recovery.

## Install & diagnose

```sh
./scripts/setup-prereqs.sh --install
./scripts/yaat-service.sh install
./scripts/yaat-service.sh health --wait 15
```

- `setup-prereqs.sh` installs/checks Node.js 26+, Pi, and (on macOS) `afsctool`. Run without flags for a read-only check.
- `install` generates `~/.yaat/config.toml` (printing the first-run login password once), builds YAAT, and registers the OS background service (`launchd` on macOS, `systemd --user` on Linux).
- **Emergency recovery when Node is broken:** `stop` and `status` still work without Node 26+ (pass `--label` if non-default).

### Diagnose a new installation

- **In the UI:** open **# → Service diagnostics** (or append `?debug=1` to the URL) to inspect the running service's effective config, model discovery, and warnings.
- **Offline CLI (works even if the service failed to start):**

```sh
./scripts/yaat-service.sh doctor --base-dir "$HOME/.yaat"
```

`doctor` checks local config and pinned executables without starting backends or calling external APIs. Add `--json` for machine output. On macOS, a missing `afsctool` (`MISSING_AFSCTOOL`) is reported as a non-blocking warning.

## Configuration & multi-instance

- Default instance directory: `~/.yaat` in service mode (`./.yaat` for direct `node dist/server.js`). See [config.example.toml](../config.example.toml) for every `config.toml` section and default.
- `--host`, `--port`, `--base-dir`, and `--label` are written into the OS service unit by `install`, not into `config.toml`.
- Common `init-config` / `install` variations:

```sh
./scripts/yaat-service.sh init-config --base-dir ~/.yaat --model provider/model --effort high
./scripts/yaat-service.sh install --no-auth                 # loopback-only (127.0.0.1) without login
./scripts/yaat-service.sh install --base-dir ~/.yaat-dev --port 9801 --label com.yaat.dev
```

## Optional providers

- **Codex:** run `npx codex login` inside the installed checkout (YAAT uses the `@openai/codex` version pinned in `service/package.json`, not a global `codex`).
- **Pi web research (`researcher` / `evidence-auditor`):** with `pi-subagents` installed, `[pi.web_research]` (`enabled = "auto"` by default) activates when Pi has a DeepSeek credential or `DEEPSEEK_API_KEY` is in the service environment (DeepSeek Search & Fetch is billed separately from model tokens). Adjust `[pi.web_research]` and `[pi.subagents]` in [config.example.toml](../config.example.toml).

### Optional Antigravity ACP runtime

YAAT runs the official `agy acp` CLI directly. If `agy` is absent or too old, other providers stay unaffected.

1. **Put `agy` 1.6.4+ on the service's `PATH`** (note: background services do not load your interactive shell's `PATH`). Check `agy --version` as the service user. On Windows, install native `agy.exe` (not a `.cmd` wrapper). Remove any legacy `[pi.acp].binary` line from `config.toml`.
2. **Authenticate as the service user:** run `agy login` (Google OAuth) or set `GEMINI_API_KEY` in the service environment. After changing the host `agy` login, start a fresh ACP session.
3. **Verify:** run `./scripts/yaat-service.sh doctor`, check `agy usage --json` (for OAuth quota), and open a fresh `antigravity-acp` session. Restart the service after editing `[pi.acp]` in `config.toml`.

Internal ACP home layout, tool-folding rules, and proxy behavior live in [docs/ARCHITECTURE.md](ARCHITECTURE.md#acp-private-home-tool-policy-and-proxy).

## macOS (`launchd`)

`install` writes `~/Library/LaunchAgents/com.yaat.server.plist` and loads it in `gui/<uid>`.

- **Desktop session required (`Aqua`):** keep a GUI session logged in (or enable auto-login on headless Macs) so `launchd` can load `gui/<uid>` and access the macOS Keychain.
- **Performance (`ProcessType = Interactive`):** required so macOS does not clamp the server and all spawned agents/builds to Efficiency cores (`QOS_CLASS_UTILITY`).
- **Logs:** `~/.yaat/logs/server.out.log` and `server.err.log` (or `./scripts/yaat-service.sh logs`).
- **APFS log compression:** install `afsctool` (`brew install afsctool` or `./scripts/setup-prereqs.sh --install`) to compress archived Pi session logs transparently. Missing `afsctool` never blocks startup or deploys.

### Troubleshooting macOS: Apple Silicon E-core throttling / stale plist

**Symptoms:** only Efficiency cores busy while Performance cores sit idle, slow builds or tests.

**Check (read-only):**

```sh
grep -n ProcessType ~/Library/LaunchAgents/com.yaat.server.plist
launchctl print "gui/$(id -u)/com.yaat.server" | grep -E "pid =|spawn type"
ps -M -o pid,pri,stat,comm -p <server-pid>
```

- **Bad:** missing `ProcessType`, `spawn type = daemon (3)`, threads clamped at `PRI = 20` (`20T`).
- **Good:** `ProcessType = Interactive`, `spawn type = interactive (4)`, threads at `PRI = 31+`.

**Fix (external terminal only, once sessions are idle):**

`deploy-deferred` and `restart` keep the already-loaded `launchd` job definition. Reload the plist once from an external shell (never inside a YAAT session, because `bootout` kills your active turn):

```sh
./scripts/yaat-service.sh install --no-build
./scripts/yaat-service.sh health --wait 15
```

Pass custom `--host`, `--port`, `--base-dir`, or `--label` flags if your installation uses them. Your existing `~/.yaat/config.toml` is preserved, but `install` overwrites any local plist edits (including through symlinks).

## Linux (`systemd --user`)

`install` writes `~/.config/systemd/user/agent-team-server.service`, runs `daemon-reload`, and enables the unit.

- **Logs:** `./scripts/yaat-service.sh logs` or `journalctl --user -u agent-team-server -f`.
- **Keep running after SSH logout:** run `loginctl enable-linger "$USER"` once.

## Updating & self-deployment

Deployments preserve your installed systemd unit or launchd plist, including symlinks and local settings. Use `install` only when you intend to write the current template; it replaces local edits, including in a linked file.

YAAT keeps strictly two release generations on disk (`current` and `previous` under `.yaat/releases/`), syncs `node_modules` automatically when `package-lock.json` changes, and prunes older generations after each deploy or rollback. Deploy logs are saved under `~/.yaat/logs/deploy/<id>.log`.

### Safe deferred deployment

Best when updating from inside a YAAT session or while work is running:

```sh
git pull --ff-only && ./scripts/yaat-service.sh deploy-deferred --when-idle --timeout 600
./scripts/yaat-service.sh deploy-status
./scripts/yaat-service.sh deploy-cancel
```

`deploy-status` prints plain-language `Waiting on:` items (active sessions, timers, probes) while waiting. Add `--json` for structured machine fields (`blockers`, `blockingWorkspaces`, `blockerDetails`).

If the deploy log says `seal error: Target identity mismatch` after an upgrade or rollback, check that the running instance and checkout are the intended ones. Older pre-`5b8141d3` servers expected additional target-identity fields on `seal`/`unseal` beyond `bootId` + `deployId`; to upgrade one, let active work finish and use the immediate deployment below from an external terminal.

### Immediate force deployment & rollback

From an **external terminal** only:

```sh
./scripts/yaat-service.sh deploy --force --verify   # cancels any waiting deploy, recovers interrupted cutovers
./scripts/yaat-service.sh rollback                  # swaps back to previous (add --force if recovering)
```

If cutover health verification fails, YAAT automatically rolls back to `previous`.
