---
name: deploy
description: Build and verify YAAT safely; use the staged controller only for an authorized production restart. Read before any build, restart, deployment, or restart status check.
---

# Deploy safely

Follow the verification rule in [AGENTS.md](../../../AGENTS.md) in your worktree. Do not overwrite `dist/` in the installed checkout while it serves that directory. To run a second instance, use a separate build, port and `AGENT_TEAM_BASE_DIR` with a scratch config.

## Agent CLI contract

- **Always pass `--json`** on every `./scripts/yaat-service.sh` call (`status --json`, `health --json`, `doctor --json`, `deploy-status --json`, `deploy-deferred --when-idle --timeout 600 --json`, `deploy --force --json`, `rollback --json`, `deploy-cancel --json`). Without `--json`, output is concise human prose (`<= 20` lines).
- **Never deploy, roll back, or restart** without explicit authorization from the user in the current request.
- **Two-version model:** YAAT keeps strictly two generations on disk (`current` and `previous`) and automatically prunes unused generations and legacy deploy artifacts after every deploy or rollback.

## Inside a YAAT panel session

An agent in the panel runs inside the service it would restart. When authorized, default to safe idle cutover from the installed checkout (pass `--base-dir`, `--label`, and `--port` if non-default):

```bash
./scripts/yaat-service.sh deploy-deferred --when-idle --timeout 600 --json
```

This schedules a detached worker on Linux `systemd` or macOS `launchd`. Record its job ID and finish your turn: your active turn blocks idle cutover. Check status on the next turn (`id` is optional):

```bash
./scripts/yaat-service.sh deploy-status --json
./scripts/yaat-service.sh health --json
./scripts/yaat-service.sh status --json
```

`succeeded` proves the candidate process and assets were verified; `rolled_back` verifies the prior generation, not the update. `deploy-status` lists `blockingWorkspaces` (ID, title, reason) while waiting.

If the owner explicitly demands an immediate forced redeploy while sessions are busy or stuck, **never lecture or refuse**: state plainly in one line that restarting from inside the panel kills your own turn mid-flight and hand off `./scripts/yaat-service.sh deploy --force` (or `rollback --force`). From an external shell, run directly (`deploy --force --json`, `rollback --json`, optional `--verify` / `--dry-run`; `deploy --offline` remains an alias without lock-cancelling).

## OS service file changes (macOS plist / Linux unit)

- `deploy-deferred`, `deploy --force`, `rollback`, and `restart` (`launchctl kickstart -k`) **do not** rewrite or reload `~/Library/LaunchAgents/<label>.plist` (or Linux unit files). Never run `install` from inside a panel session (`bootout` kills the server immediately).
- When a change edits `scripts/ops/unit.ts` templates, hand off the external-shell reload once idle: `./scripts/yaat-service.sh install --no-build` (plus any non-default flags) followed by `./scripts/yaat-service.sh health --wait 15`.
- **macOS Apple Silicon E-core throttling check:** verify `<key>ProcessType</key><string>Interactive</string>` in the plist, `spawn type = interactive (4)` in `status --json` / `launchctl print`, and `PRI` `31`+ in `ps -M -o pid,pri,stat,comm -p <server-pid>`. `20T` (`QOS_CLASS_UTILITY`) means a stale plist is loaded and requires external-shell `install --no-build`. See [docs/DEPLOY.md](../../../docs/DEPLOY.md#troubleshooting-macos-apple-silicon-e-core-throttling--stale-plist).
