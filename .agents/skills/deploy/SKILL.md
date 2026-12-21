---
name: deploy
description: Build and verify YAAT safely; use the staged controller only for an authorized production restart. Read before any build, restart, deployment, rollback, or restart status check.
---

# Deploy safely

Follow the verification and authorization rules in [AGENTS.md](../../../AGENTS.md) in your worktree. Never overwrite `dist/` in the installed checkout while it serves that directory. To run a second instance, use a separate build, port, and `AGENT_TEAM_BASE_DIR` with a scratch config.

For a compatible webview-only update, `npm run build:ui` in the installed checkout is a live production publish and requires explicit authorization. It leaves the server running. Use `npm run preview:ui` only for trusted code because previews share production sessions and data. See [Live UI releases](../../../docs/ARCHITECTURE.md#live-ui-releases).

## CLI contract

- **Pass `--json`** on every agent `./scripts/yaat-service.sh` command except `logs` (which rejects `--json`): `status`, `health`, `doctor`, `deploy-status`, `deploy-deferred`, `deploy`, `rollback`, `deploy-cancel`. Without `--json`, output is concise human prose (appropriate when handing a command off to a human shell).
- **Two-version model:** YAAT retains strictly `current` and `previous` on disk and prunes older generations and legacy deploy artifacts after every deploy or rollback.
- **`--offline` precision:** Supported on `deploy`, `deploy-deferred`, `install`, and `install-deps` to pass `--offline` to npm (cached packages only). Calling `deploy --offline` **without** `--force` omits all `--force` overrides (lock-cancelling, interrupted-cutover recovery, hung-socket fallback, and drifted unit/plist reload); combine `--force --offline` when both are needed.

## Inside a YAAT panel session

A panel session runs inside the server it would restart, so an inline restart kills your own turn mid-flight. When authorized, schedule an idle cutover from the installed checkout (pass `--base-dir`, `--label`, and `--port` if non-default):

```bash
./scripts/yaat-service.sh deploy-deferred --when-idle --timeout 600 --json
```

This starts a detached worker (`systemd` on Linux, one-shot `launchd` agent on macOS). Record its job ID and end your turn promptly because your active turn blocks idle cutover. On the next turn, check status (`deploy-status` takes no `id`; only `deploy-cancel [id]` accepts an optional `id`):

```bash
./scripts/yaat-service.sh deploy-status --json
./scripts/yaat-service.sh health --json
./scripts/yaat-service.sh status --json
```

`succeeded` proves candidate process and asset verification; `rolled_back` proves the prior generation recovered, not the update; `timed_out` means the deferred `--timeout` deadline expired before cutover (during build/sync or idle wait) while the prior generation keeps serving — inspect `blockers`, `blockingWorkspaces`, `blockerDetails`, and `logFile` via `deploy-status --json` before rescheduling (human `deploy-status` without `--json` renders plain-language `Waiting on:` lines capped at 20 lines).

If the owner explicitly demands an immediate forced redeploy while sessions are busy or stuck, state in one line that restarting from inside the panel kills your own turn mid-flight and hand off `./scripts/yaat-service.sh deploy --force` (or `rollback --force`) without lecturing or refusing. From an external shell, run directly (`deploy --force --json`, `rollback --json`, optional `--verify` / `--dry-run` / `--offline`).

## Drift repair and diagnostics

- Deploy auto-repairs stale `[runtime]` pins and syncs drifted `node_modules`. Deferred jobs acquire and renew a server seal before syncing dependencies (unsealing on failure). Check `deploy-status --json` for `logFile`, `errorDetail`, and any `unitDrift` hint.
- External `deploy --force` reloads drifted service registrations; Linux `deploy-deferred` reloads drifted `systemd` units at cutover. On macOS, `deploy-deferred` reports `unitDrift` instead of running `bootout` mid-flight — hand off `./scripts/yaat-service.sh install --no-build` (with non-default flags) to an external shell once idle, never inside the panel.
- **macOS Apple Silicon E-core throttling:** `status --json` should show `spawnType: "interactive (4)"` (matching `launchctl print`'s `spawn type = interactive (4)`, plist `ProcessType = Interactive`, and thread `PRI` `31`+). `20T` (`QOS_CLASS_UTILITY`) means a stale plist needing external-shell `install --no-build`; see [docs/DEPLOY.md](../../../docs/DEPLOY.md#troubleshooting-macos-apple-silicon-e-core-throttling--stale-plist).
- **macOS `afsctool` warning:** On macOS, `doctor --json`, `deploy --json`, `deploy-deferred --json`, and `deploy-status --json` report a non-blocking `MISSING_AFSCTOOL` warning if `afsctool` is absent. It never blocks deploys or rollbacks; install it with `brew install afsctool` or `./scripts/setup-prereqs.sh --install` to enable APFS transparent compression for Pi session logs.
