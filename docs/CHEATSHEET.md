# YAAT Operator Cheatsheet

Run all service commands as the service user from the **installed checkout**. Need a non-default instance or another flag? Pass `--base-dir`, `--port`, `--label`, or run **`./scripts/yaat-service.sh --help`**. Deeper platform setup & recovery: [DEPLOY.md](DEPLOY.md).

## Install (line by line)

```sh
git clone https://github.com/nzh10/agent-team.git && cd agent-team
./scripts/setup-prereqs.sh --install
./scripts/yaat-service.sh install
./scripts/yaat-service.sh health --wait 15
./scripts/yaat-service.sh doctor
```

1. **Missing tools?** `setup-prereqs.sh --install` checks and installs Git, curl, Node.js 26+, npm, Pi (and `afsctool` on macOS). On Linux, run any system install command it prints, then rerun it.
2. **Provider login:** log in interactively in `pi`, run `npx codex login` for Codex, or `agy login` for optional Antigravity ACP ([ACP setup](DEPLOY.md#optional-antigravity-acp-runtime)).
3. **First login password:** `install` prints it once and creates `~/.yaat/config.toml` — save it.
4. **Stay alive after SSH logout (Linux):** run `loginctl enable-linger "$USER"`. On macOS, `launchd` runs in your logged-in desktop session.

## Everyday commands & variations

Run `./scripts/yaat-service.sh --help` for the full option list.

| Need                                       | Command                                                                                     | Common variations                                                                         |
| ------------------------------------------ | ------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| Safe update (waits until sessions idle)    | `git pull --ff-only && ./scripts/yaat-service.sh deploy-deferred --when-idle --timeout 600` | Add `--offline` (cached npm) or `--dry-run` (preview)                                     |
| Check deploy progress / why it is waiting  | `./scripts/yaat-service.sh deploy-status`                                                   | Add `--json` for raw machine details (`blockers`, `blockingWorkspaces`, `blockerDetails`) |
| Cancel a waiting deploy                    | `./scripts/yaat-service.sh deploy-cancel`                                                   | Pass `[id]` to target a specific job                                                      |
| Force update now (external terminal only)  | `git pull --ff-only && ./scripts/yaat-service.sh deploy --force`                            | Add `--verify` (run tests first) or `--offline`                                           |
| Roll back to previous working release      | `./scripts/yaat-service.sh rollback`                                                        | Add `--force` to recover an interrupted cutover                                           |
| Check status / HTTP health / offline check | `./scripts/yaat-service.sh status` · `health` · `doctor`                                    | `health --wait 15`; add `--base-dir` / `--port` / `--label` for another instance          |
| Read server logs                           | `./scripts/yaat-service.sh logs -n 80 --no-follow`                                          | Omit `--no-follow` to stream live                                                         |
| Fast restart (no build, interrupts turns)  | `./scripts/yaat-service.sh restart`                                                         | `start` / `stop`                                                                          |
| Remove OS service (keeps `~/.yaat` data)   | `./scripts/yaat-service.sh uninstall`                                                       | Pass `--label` if custom                                                                  |

## Something broke? Fix by symptom

| Symptom                                                                 | Fix now                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ----------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Service will not start or health fails                                  | Run `./scripts/yaat-service.sh doctor` and `./scripts/yaat-service.sh logs -n 80 --no-follow`. Fix any reported config/runtime blocker, then `restart`.                                                                                                                                                                                                                                                                          |
| `deploy-deferred` stays waiting                                         | Run `./scripts/yaat-service.sh deploy-status` to see `Waiting on:` in plain language. Wait for the listed session/timer, stop it, or run `deploy-cancel`. Force only from an external shell (`deploy --force`).                                                                                                                                                                                                                  |
| Update broke the running service or left an interrupted cutover         | From an external terminal: `./scripts/yaat-service.sh rollback --force` (or `deploy --force` to recover and re-deploy). Never use `pkill -f`.                                                                                                                                                                                                                                                                                    |
| `deploy-status` reports `unitDrift`, or macOS feels sluggish on E-cores | From an external terminal when idle: `./scripts/yaat-service.sh install --no-build` (preserves `~/.yaat/config.toml`; pass custom `--port`/`--host`/`--base-dir`/`--label` if used). [Details](DEPLOY.md#troubleshooting-macos-apple-silicon-e-core-throttling--stale-plist)                                                                                                                                                     |
| Expected Pi models missing (or unwanted models showing)                 | Edit `enabledModels` in `~/.pi/agent/settings.json`, then `touch ~/.yaat/config.toml` (or restart) and check **# → Service diagnostics** or `doctor`.                                                                                                                                                                                                                                                                            |
| Stale Pi model list, `Unknown model ID`, or `503 circuit_breaker`       | Refresh once in online standalone `pi` and copy `~/.pi/agent/models-store.json` to `~/.yaat/state/pi-home/models-store.json`. On `503 circuit_breaker`, wait briefly and retry.                                                                                                                                                                                                                                                  |
| Antigravity ACP missing or auth failed                                  | Put `agy` 1.6.4+ on the service `PATH`, remove stale `[pi.acp].binary` from `config.toml`, run `agy login` (or set `GEMINI_API_KEY`), check `doctor`, and start a fresh ACP session.                                                                                                                                                                                                                                             |
| Want to prefer Google AI Ultra over Antigravity ACP (or vice versa)     | Set `[pi].gemini_pool_priority = ["google-ai-ultra", "antigravity-acp"]` in `~/.yaat/config.toml` (both IDs once). Active pool is underlined under **Quota**.                                                                                                                                                                                                                                                                    |
| OpenRouter `:free` SSE mid-stream drops                                 | Update to latest YAAT and keep parallel `:free` subagents to 3–4 to avoid 429 bursts.                                                                                                                                                                                                                                                                                                                                            |
| Remote browser bridge will not connect                                  | In **# → Browser bridge**, follow the setup instructions if it says **Unconfigured**. On the browser machine, enable remote debugging at `chrome://inspect/#remote-debugging` (Chrome) or `edge://inspect/#remote-debugging` (Microsoft Edge). Stop any old bridge with `Ctrl-C`, then download, run **Install & start**, and approve the browser prompt. For later connections, run the start command printed by the installer. |
| Install reports no active browser or more than one                      | Add `--browser chrome` or `--browser edge` to **Install & start**. For a non-Stable channel, also add `--channel beta`, `--channel dev`, or `--channel canary`; for a custom profile root, use `--user-data-dir <dir>`. The launcher remembers your selection.                                                                                                                                                                   |
| Browser commands are unavailable or ask for a tab extension reload      | Stop the old bridge, then download and run **Install & start** again. If you use the optional tab extension, reload **YAAT Tab Bridge** on the browser's Extensions page.                                                                                                                                                                                                                                                        |
| Agent is waiting for sign-in, a QR code, or CAPTCHA                     | Open the tab identified by the agent and complete the prompt. The agent can bring the tab to the foreground on request.                                                                                                                                                                                                                                                                                                          |
| Browser bridge reports a bind failure                                   | Free the port (default `9223`) or set a different `[browser].port` in `config.toml`, then restart YAAT.                                                                                                                                                                                                                                                                                                                          |
| Node binary missing or moved after upgrade                              | Run `./scripts/setup-prereqs.sh --check` to spot `[stale-pin]`, then `./scripts/yaat-service.sh install --no-build` (or `stop`/`status` for emergency recovery without Node).                                                                                                                                                                                                                                                    |

## Isolated local demo (port 9801)

Run from a separate development checkout — never overwrites your production `~/.yaat`:

```sh
demo_dir="$(mktemp -d)"
npm run build && npm run demo -- "$demo_dir"
./scripts/yaat-service.sh init-config --base-dir "$demo_dir" --no-auth
AGENT_TEAM_HOST=127.0.0.1 AGENT_TEAM_PORT=9801 AGENT_TEAM_BASE_DIR="$demo_dir" node dist/server.js
```
