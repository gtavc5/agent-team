---
name: deploy
description: Build and verify YAAT safely; use the staged controller only for an authorized production restart. Read before any build, restart, deployment, or restart status check.
---

# Deploy safely

An agent in the panel usually works inside the service it would restart. Follow the verification rule in [AGENTS.md](../../../AGENTS.md) in your worktree. Do not overwrite `dist/` in the installed checkout while it serves that directory. To run a second instance, use a separate build, port and `AGENT_TEAM_BASE_DIR` with a scratch config. Sending a prompt there still uses the selected provider and account.

Only when the user explicitly authorizes a production update or restart in this turn, finish the changes and verification, then use the only panel deployment path from the installed checkout with the correct base directory, label and port:

```bash
./scripts/yaat-service.sh deploy-deferred --when-idle --timeout 600
```

This schedules a detached controller on Linux systemd or macOS launchd. Record its job ID and finish your turn: your own activity blocks cutover. If safe scheduling is refused, do not substitute an immediate or fixed-delay restart.

On the next turn, or when the user asks whether the restart happened:

```bash
./scripts/yaat-service.sh deploy-status <id>
./scripts/yaat-service.sh health
./scripts/yaat-service.sh status
```

`succeeded` proves the candidate process and assets were verified; `rolled_back` verifies the prior generation, not the update. A pre-cutover timeout or cancellation does not restart the app. If rollback cannot be verified, keep `.yaat/releases/transaction.json` and inspect it and the target unit. Do not hand-edit the journal or pointers, prune, or redeploy while recovery is unresolved. See [cutover recovery](../../../docs/DEPLOY.md#cutover-recovery).

`deploy --offline` is for a separately authorized maintenance window from an **external shell**, never the panel. Drain sessions and prevent new work. It can handle a stopped service or broken admission seal, but the registered launcher must verify and both releases must work with the installed dependencies and data. Use `--dry-run` to preview; `--verify` runs checks before staging; `--no-build` is rejected. See the [offline cutover sequence](../../../docs/DEPLOY.md#offline-maintenance-deployment).
