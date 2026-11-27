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

| Installed instance / change                                                              | Action                                                                                                                                |
| ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| Code only; current server and launcher support deploy control                            | Use **staged update** below. Works before or after first cutover; the first job saves the running `dist/` as its rollback generation. |
| Old server without deploy control, **no** staged release or unfinished transaction       | Schedule **unstaged maintenance** below. `deploy --verify` rebuilds in place and restarts immediately.                                |
| Dependency manifest or `package-lock.json` changed                                       | Schedule downtime: dependencies are shared, not versioned with release files. See **dependency maintenance** below.                   |
| Job reports `recoveryRequired` or a transaction remains after the controller has stopped | Stop updating. Inspect the journal and unit; see [recovery](DEPLOY.md#safe-deferred-deployment).                                      |

**Staged update — from a clean installed checkout, with unchanged dependencies:**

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

**Unstaged maintenance — external shell, explicit downtime, sessions drained:**

```sh
git pull --ff-only && ./scripts/yaat-service.sh deploy --verify
```

**Dependency maintenance:** Back up the instance and keep a restore plan for the previous checkout, dependencies and data. Drain sessions, prevent new work, and stop the service before replacing shared dependencies. For compatible changes, run in order and stop on any error:

```sh
./scripts/yaat-service.sh stop && git pull --ff-only && ./scripts/yaat-service.sh install-deps
```

- **Unstaged:** `./scripts/yaat-service.sh deploy --verify` builds, restarts and checks health.
- **Already staged:** if the previous release can run with the new dependencies, `./scripts/yaat-service.sh start` to bring its control endpoint back; run `./scripts/yaat-service.sh health --wait 15`, then `./scripts/yaat-service.sh deploy-deferred --when-idle --timeout 600` and the status checks above. Keep users out until verification completes. Never use `deploy --verify` or edit `current` here.
- **Incompatible with the previous release or its data:** use a separately prepared checkout/instance and an explicit migration and restore plan. The controller requires a running compatible server; a release rollback does not restore dependencies or migrate data back.

**Cancel, recover, prune:**

```sh
./scripts/yaat-service.sh deploy-cancel "$id"   # before cutover only; confirm with deploy-status
./scripts/yaat-service.sh deploy-gc             # optional cleanup after resolution, not a rollback
```

If automatic rollback cannot be verified, inspect `.yaat/releases/transaction.json`, `current`, job status and the active unit **in the installed checkout**. Do not change pointers, prune or clear the journal as a shortcut.

## Day-2 operations

| Task                                                 | Command or location                                                                                                                                                                                      |
| ---------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Inspect the service / last 80 log lines              | `./scripts/yaat-service.sh status` · `./scripts/yaat-service.sh logs -n 80 --no-follow`                                                                                                                  |
| Check HTTP / diagnose offline                        | `./scripts/yaat-service.sh health` · `./scripts/yaat-service.sh doctor --json`                                                                                                                           |
| Restart the installed release (disruptive, no build) | `./scripts/yaat-service.sh restart`                                                                                                                                                                      |
| Remove service registration; retain instance data    | `./scripts/yaat-service.sh uninstall`                                                                                                                                                                    |
| Log in to the pinned Codex CLI                       | `npx codex login` in the installed checkout                                                                                                                                                              |
| Optional Antigravity ACP                             | In standalone `pi` as the service user: `/antigravity-acp setup`, then `/login antigravity-acp`. Start a new panel Pi session. [Runtime and OAuth conflicts](DEPLOY.md#optional-antigravity-acp-runtime) |
| Standalone CCPA proxy (separate built checkout)      | `node dist/ccpa-proxy.js --port 18080 --base-dir ./proxy-state`; export the URL it prints in the Pi shell. [Proxy settings](DEPLOY.md#standalone-ccpa-proxy)                                             |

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
