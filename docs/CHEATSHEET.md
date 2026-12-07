# YAAT operator cheatsheet

Run these commands as the service user. Use the **installed checkout** for service operations. Examples assume the default instance; for another instance supply its `--base-dir`, `--label`, and `--port` consistently. [Deployment manual](DEPLOY.md) · [Architecture](ARCHITECTURE.md)

## Quick deploy: fresh install

Clone `https://github.com/nzh10/agent-team.git`, enter `agent-team`, then run:

```sh
./scripts/setup-prereqs.sh --install
./scripts/yaat-service.sh install-deps
./scripts/yaat-service.sh install
```

1. Prepare Git, curl, Node.js 26+, npm and Pi. On Linux the first command **prints** missing system-tool install steps; complete them and rerun it. Pi provider login is interactive, not part of the installer.
2. Install the npm workspaces in this checkout. `install-deps` uses the instance's pinned Node and npm if present.
3. Build, pin the runtime, generate `~/.yaat/config.toml` if absent, and start the service. Save the generated login password shown on first creation. Open `http://127.0.0.1:9800`. Keep authentication on and use TLS if exposing the panel beyond localhost.

```sh
./scripts/yaat-service.sh health --wait 15   # HTTP 200 for the public manifest
./scripts/yaat-service.sh doctor --json      # offline startup and local auth; no account probe
```

**macOS:** launchd uses your logged-in Aqua GUI session and its Keychain. **Linux:** `systemd --user` starts the user unit; use `loginctl enable-linger "$USER"` if it must survive logout.

## Quick update: choose the path before building

For the one-time storage layout change, use the [offline migration procedure](DEPLOY.md#migrate-an-existing-instance) **before** starting the new server. Migration rejects unfinished transactions, keeps old `gen-*` directories and disarms their release pointers. Build fresh while stopped; run `doctor --json`, start, check health and inspect a known project, transcript and usage record. A staged application rollback alone does not restore data paths. Keep the old generations until you have verified a compatible staged release and backup; then use the [archive cleanup checks](DEPLOY.md#migrate-an-existing-instance), not a bulk deletion.

To check for incoming dependency changes before pulling, run `git fetch && git diff --name-only HEAD..@{upstream} -- package-lock.json package.json service/package.json webview/package.json` and inspect any changed manifests.

| Installed instance / change                                               | Action                                                                                                                                                                                                              |
| ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Code only; running server and launcher support deploy control             | Use **safe deferred deployment** below.                                                                                                                                                                             |
| OS service file changed (macOS launchd plist / Linux systemd unit)        | Wait for idle and run `./scripts/yaat-service.sh install --no-build` from an external shell (`deploy-deferred` / `kickstart` does not reload plist/unit definitions). See [macOS launchd](DEPLOY.md#macos-launchd). |
| Service stopped, old control socket unavailable, or admission seal broken | Use **offline maintenance** below if the launcher and rollback release are compatible.                                                                                                                              |
| Dependency manifest or `package-lock.json` changed                        | Schedule downtime; see **dependency maintenance** below.                                                                                                                                                            |
| Data or dependencies incompatible with the prior release                  | Prepare a separate migration and restore plan; release rollback cannot restore data or dependencies.                                                                                                                |
| `recoveryRequired` or a journal remains after the controller exits        | Stop updating; see [cutover recovery](DEPLOY.md#cutover-recovery).                                                                                                                                                  |

**Safe deferred deployment — clean installed checkout, unchanged dependencies.** From the panel, use only this deploy path and only with explicit authorization in the current turn:

```sh
git pull --ff-only && ./scripts/yaat-service.sh deploy-deferred --when-idle --timeout 600
```

Copy the printed job ID. If you scheduled from the panel, finish your turn: it blocks cutover. In an external shell, set the ID and check the job until terminal, then check health:

```sh
printf 'Deploy job ID: '; read -r id
./scripts/yaat-service.sh deploy-status "$id"
./scripts/yaat-service.sh health
```

`succeeded` verifies the candidate. `rolled_back` verifies the prior release, **not** the update. A healthy manifest alone cannot distinguish them. `cancelled` or `timed_out` before cutover leaves the running service alone.

**Offline maintenance — external shell, authorized downtime, sessions drained and new work prevented:**

```sh
git pull --ff-only && ./scripts/yaat-service.sh deploy --offline --dry-run
```

If the preview is correct, run `./scripts/yaat-service.sh deploy --offline --verify`. `--verify` is optional and runs checks before staging; `--no-build` is rejected. The controller stages and preflights a fresh release before stopping the service, then verifies the new process and assets. No old socket or seal is required. `rolled_back` is not update success. See the [offline cutover sequence](DEPLOY.md#offline-maintenance-deployment).

**Dependency maintenance:** Drain sessions, prevent new work, and run `./scripts/yaat-service.sh stop`. Back up the stopped instance and keep a restore plan for the prior checkout, dependencies and data before replacing shared dependencies:

```sh
git pull --ff-only && ./scripts/yaat-service.sh install-deps
```

If both releases are compatible with the new dependencies and existing data, run `./scripts/yaat-service.sh deploy --offline --verify` directly; do not start the old release just to get its socket back. If incompatible, use a separate migration and restore plan, not automatic release rollback.

**Cancel, recover, prune:**

```sh
./scripts/yaat-service.sh deploy-cancel "$id"   # before cutover only; confirm with deploy-status
./scripts/yaat-service.sh deploy-gc             # optional cleanup after resolution, not a rollback
```

If automatic rollback cannot be verified, keep `.yaat/releases/transaction.json`. Inspect it, the pointers, job status (if available), and the target unit. Do not hand-edit the journal or pointers, prune, or redeploy while recovery is unresolved.

## Day-2 operations

| Task                                                 | Command or location                                                                                                                                                                                                                                            |
| ---------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Inspect the service / last 80 log lines              | `./scripts/yaat-service.sh status` · `./scripts/yaat-service.sh logs -n 80 --no-follow`                                                                                                                                                                        |
| Check HTTP / diagnose offline                        | `./scripts/yaat-service.sh health` · `./scripts/yaat-service.sh doctor --json`                                                                                                                                                                                 |
| Restart the installed release (disruptive, no build) | `./scripts/yaat-service.sh restart`                                                                                                                                                                                                                            |
| Remove service registration; retain instance data    | `./scripts/yaat-service.sh uninstall`                                                                                                                                                                                                                          |
| Log in to the pinned Codex CLI                       | `npx codex login` in the installed checkout                                                                                                                                                                                                                    |
| Optional Antigravity ACP                             | Prefer official `agy acp` wrapper (`[pi.acp].binary` + `permissions = "auto_edit"` + `<gemini-dir>/config/hooks.json`); bundled `agy_acp_server.par` is sunset (still supported fallback). [Operator & wire guide](DEPLOY.md#optional-antigravity-acp-runtime) |
| Standalone CCPA proxy (separate built checkout)      | `node dist/ccpa-proxy.js --port 18080 --base-dir ./proxy-state`; export the URL it prints in the Pi shell. [Proxy settings](DEPLOY.md#standalone-ccpa-proxy)                                                                                                   |

**Isolated demo:** use a separate development checkout with dependencies installed, an unused port and a fresh base directory. This seeds history without starting agent turns. Sending a prompt still uses the selected account.

```sh
demo_dir="$(mktemp -d)"
npm run build && npm run demo -- "$demo_dir"
./scripts/yaat-service.sh init-config --base-dir "$demo_dir" --no-auth
AGENT_TEAM_HOST=127.0.0.1 AGENT_TEAM_PORT=9801 AGENT_TEAM_BASE_DIR="$demo_dir" node dist/server.js
```

## Development and tests

Run from the repository root in a development checkout (not an installed checkout serving its `dist/`). Install Chromium once with `npx playwright install chromium` for Slow/CI; on Linux use `--with-deps` if browser libraries are missing. Linux CI also provisions offline Pi; see the [workflow](../.github/workflows/ci.yml).

| Task                                                     | Command                                                       |
| -------------------------------------------------------- | ------------------------------------------------------------- |
| Typecheck, lint, format check                            | `npm run check`                                               |
| Core usability, no browser                               | `npm run test:fast`                                           |
| One Fast file, workspace-relative                        | `npm run test:fast -w webview -- tests/docs-contract.test.ts` |
| Local stability, browser geometry and journeys           | `npm run test:slow`                                           |
| Cross-platform reliability, including build and Chromium | `npm run test:ci`                                             |
| Build UI then server                                     | `npm run build`                                               |

Local Slow, Browser, E2E and CI commands share one lock per OS user, including workspace-level commands. The waiting runner prints the holder's PID and checkout. Set `YAAT_TEST_LOCK=0` to bypass the lock. CI finishes the webview build, units, tooling and the Chromium install before launching browser tests or journeys. Windows runs its offline migration cases in that gap. The hosted Windows job sets `YAAT_CI_CHECK=1` to overlap its check with Chromium setup. Local worker pools use CPU and physical memory to budget parallelism. Use `YAAT_TEST_MAX_WORKERS` to lower the worker budget. On hosts with 24 GiB or less, Slow separates checks, units, browser tests and built browser journeys.
