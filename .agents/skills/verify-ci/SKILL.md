---
name: verify-ci
description: Run pushless Linux and Windows CI verification on a fixed linear candidate SHA via agent-box ONLY when explicitly requested by the owner. Never launch cloud CI runners autonomously.
---

# Verify CI via `agent-box`

GitHub Actions ([ci.yml](../../../.github/workflows/ci.yml)) triggers only on pushes and PRs to `main`, so temporary branches run no hosted CI. Use this procedure **only when explicitly instructed by the owner** to verify an exact candidate SHA on Linux and Windows without pushing unverified commits.

## Core invariants

- **Explicit owner authorization required (never auto-run):** Never lease `agent-box` / `yaat-box` runners or launch cloud CI on your own initiative (not after a worker finishes, not before merge, and not before push). When a candidate is ready, report the candidate SHA and local verification results; run cloud CI only when the owner explicitly asks for it.
- **Exact-content discipline:** Assemble the linear candidate first, resolve its full 40-char `TARGET_SHA`, and verify that exact commit on both platforms. Judge re-run invalidation by **file content (`tree` / diff)**, not commit history metadata: a tree-identical squash/reword (`git diff <verified> <final>` empty) or pure docs-only follow-up keeps the prior green result valid, while any code, test, config, or conflict-resolution diff invalidates it.
- **Serialized and read-only:** Run one verification session at a time so leases do not collide. Never edit code, tests, or workflows inside the verification session, and never re-run a failing step to chase flakiness — report the exact failure and log excerpts verbatim.
- **Single source of truth:** Read `.github/workflows/ci.yml` **from the checked-out `$TARGET_SHA`** and execute every OS-applicable step, env var, and check in order. Never memorize Node, Pi, Playwright, or command lists from past runs (they drift across commits and OSes).

## Execution flow

1. **Pack pushlessly (pass a ref, never a bare SHA):** `git bundle create` rejects a raw 40-char SHA (`Refusing to create empty bundle`). Pack a ref resolving to `$TARGET_SHA` (e.g. `HEAD`, the candidate branch, or a temporary ref) in an ephemeral temp directory outside the repo alongside an ephemeral Ed25519 keypair (strip key comments from `pubkey`).
2. **Lease bounded runners (`agent-box.yml` on ref `agent-box`):** Dispatch bounded leases (e.g. `minutes=45` or `60`, never the 340-minute default) with `lease`, `pubkey`, `minutes`, and `os` (`linux` / `windows`). Prefer releasing one OS before starting the next when lease headroom is tight. If SSH setup fails (e.g. tunnel startup error) or the `agent-box` branch pins an outdated runner action, cancel the failed lease cleanly and report the blocker instead of looping.
3. **Assert `HEAD` and run `ci.yml` faithfully:** Transfer the bundle into a clean checkout on the runner and assert `git rev-parse HEAD == $TARGET_SHA` first. On **Windows**, run `run:` steps via `pwsh` (matching hosted `windows-latest` quoting and `npm.ps1` semantics) and confirm `ci.yml`'s pre-checkout Git/temp settings (`core.autocrlf`, `TMP`/`TEMP`) are active. Record runner OS/image, Node version, per-step exit codes, and wall-clock durations against the 10-minute hosted CI budget (noting cold-cache setup overhead).
4. **Unconditional cleanup (`try/finally`):** Fetch failing or summary logs before stopping each runner. Delete uploaded bundles, scratch checkouts, and temp scripts on the runner, trigger graceful lease stop (`touch ~/.box/stop`, or cancel the Actions run if SSH is unreachable), confirm every dispatched `agent-box` run reaches `completed`, and remove the local ephemeral work directory.

## Required report

- **Candidate SHA:** exact 40-char SHA verified on both runners.
- **Linux result:** runner OS/Node, step-for-step `ci.yml` alignment at `$TARGET_SHA`, per-step pass/fail and wall-clock durations, plus failure log excerpts.
- **Windows result:** runner OS/Node/`pwsh`, `ci.yml` alignment at `$TARGET_SHA`, per-step pass/fail and duration vs. the 10-minute budget, plus failure log excerpts.
- **Cleanup confirmation:** every lease run ID confirmed `completed`, runner scratch deleted, and local ephemeral keys/bundles removed.
