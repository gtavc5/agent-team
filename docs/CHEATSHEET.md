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

| Installed instance / change                                        | Action                                                                                                                                                                                                              |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Code only; running server and launcher support deploy control      | Use **safe deferred deployment** below (or `deploy --force` from an external shell).                                                                                                                                |
| OS service file changed (macOS launchd plist / Linux systemd unit) | Wait for idle and run `./scripts/yaat-service.sh install --no-build` from an external shell (`deploy-deferred` / `kickstart` does not reload plist/unit definitions). See [macOS launchd](DEPLOY.md#macos-launchd). |
| Service stopped or stuck waiting deploy                            | Run `./scripts/yaat-service.sh deploy --force` (or `rollback --force`) from an external shell.                                                                                                                      |
| Dependency manifest or `package-lock.json` changed                 | Schedule downtime; see **dependency maintenance** below.                                                                                                                                                            |
| Data or dependencies incompatible with the prior release           | Prepare a separate migration and restore plan; release rollback cannot restore data or dependencies.                                                                                                                |

**Safe deferred deployment (panel default; agents pass `--json`):**

```sh
git pull --ff-only && ./scripts/yaat-service.sh deploy-deferred --when-idle --timeout 600
./scripts/yaat-service.sh deploy-status
./scripts/yaat-service.sh health
```

Finish your turn after scheduling (active turns block cutover; `deploy-status` lists `blockingWorkspaces`). `succeeded` verifies the candidate; `rolled_back` verifies the prior release.

**Immediate force deploy, cancel, & rollback (external shell; auto-prunes to strictly `current` + `previous`):**

```sh
git pull --ff-only && ./scripts/yaat-service.sh deploy --force --verify   # optional: --dry-run
./scripts/yaat-service.sh deploy-cancel                                   # cancel waiting deploy
./scripts/yaat-service.sh rollback                                        # or: rollback --force
```

`--verify` runs `npm run check && npm test` before building; `--no-build` is rejected. Pass `--json` on any operator command for structured JSON output (default is concise prose `<= 20` lines). See [immediate force deployment](DEPLOY.md#immediate-force-deployment--rollback).

**Dependency maintenance:** Drain sessions, run `./scripts/yaat-service.sh stop`, back up the stopped instance, then pull and install:

```sh
git pull --ff-only && ./scripts/yaat-service.sh install-deps
```

If both releases are compatible with the new dependencies and existing data, run `./scripts/yaat-service.sh deploy --force --verify` directly; otherwise use a separate migration and restore plan.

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

`npm run check` uses native TypeScript 7 (`tsc`) for all three projects and Oxlint with `oxlint-tsgolint` for type-aware lint. CI runs the package launchers through Node on Linux and Windows. The existing Rolldown parser serves the source guards; they do not use a second TypeScript compiler.

[`.oxlintrc.json`](../.oxlintrc.json) keeps the previous TypeScript policy explicitly: 20 base rules, four extra TypeScript syntax rules and 23 type-aware rules. The three core rules (`no-array-constructor`, `no-unused-expressions`, `no-unused-vars`) use `eslint/` rule IDs without the ESLint engine. JavaScript and Vite/Vitest entry configs remain syntax-only. The webview keeps ten native React Hooks rules at the prior severities; `config` and `gating` are omitted because YAAT does not use React Compiler. The four previously disabled Compiler rules remain off. Unused `oxlint-disable` directives fail the check.

| Task                                                     | Command                                                       |
| -------------------------------------------------------- | ------------------------------------------------------------- |
| Typecheck, lint, format check                            | `npm run check`                                               |
| Core usability, no browser                               | `npm run test:fast`                                           |
| One Fast file, workspace-relative                        | `npm run test:fast -w webview -- tests/docs-contract.test.ts` |
| Local stability, browser geometry and journeys           | `npm run test:slow`                                           |
| Cross-platform reliability, including build and Chromium | `npm run test:ci`                                             |
| Build UI then server                                     | `npm run build`                                               |

Local Slow, Browser, E2E and CI commands share one lock per OS user, including workspace-level commands. The waiting runner prints the holder's PID and checkout. Set `YAAT_TEST_LOCK=0` to bypass the lock. CI finishes the webview build, units, tooling and the Chromium install before launching browser tests or journeys. Windows runs its offline migration cases in that gap. The hosted Windows job sets `YAAT_CI_CHECK=1` to overlap its check with Chromium setup. Local worker pools use CPU and physical memory to budget parallelism. Use `YAAT_TEST_MAX_WORKERS` to lower the worker budget. On hosts with 24 GiB or less, Slow separates checks, units, browser tests and built browser journeys.
