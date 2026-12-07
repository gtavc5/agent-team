---
name: verify-ci
description: Run pushless pre-merge Linux and Windows CI verification on a fixed candidate SHA via agent-box. Read before merging a candidate that touches CI, dependencies, test harnesses, processes, paths/locks, Git/worktrees, persistence, or cross-platform core behavior.
---

# Verify CI via `agent-box`

GitHub Actions ([ci.yml](../../../.github/workflows/ci.yml)) triggers only on pushes and pull requests to `main`; pushing a temporary branch does not run it. Use `agent-box` to verify the exact linear integration candidate SHA on both Linux and Windows before fast-forwarding `main`.

## When to run

Evaluate the **cumulative diff** of the linear integration candidate relative to `main`. Run dual-platform verification when that diff touches any of these contracts:

- CI workflow (`.github/workflows/ci.yml`), dependency installation or lockfiles, or test runners/harnesses (`scripts/` edits are a check cue).
- Process spawning, signals, or process trees; filesystem paths or file locks; Git/worktree handling; persistence, crash recovery, or offline migration.
- Cross-platform core behavior: Stop/interrupt, disconnect/reconnect recovery, or wire protocol/event-flow changes.

Do not trigger based on file count or branch count alone. A one-line Windows path change qualifies; pure docs or comment-only changes run only their applicable local checks in [AGENTS.md](../../../AGENTS.md).

## Ownership and SHA discipline

- Assemble the linear candidate first (single branch or batch), then verify that **exact SHA** once across Linux and Windows.
- Any subsequent rebase, conflict resolution, or fix invalidates the prior green result — verify the new SHA before fast-forwarding `main`.
- The lead is pre-authorized to run one serialized, independent **read-only** verification session when an authorized merge matches the trigger criteria. Do not pin verification to a single named worker, and do not run concurrent `agent-box` verification sessions that compete for leases or host proxy rules.
- **Read-only boundary:** Never edit source code, tests, or workflow files inside the verification session to force green. Report exact failures and logs back to the lead/author.

## `agent-box` workflow mechanics

`.github/workflows/ci.yml` **at the target SHA** is the sole source of truth for versions, environment variables, and commands. Do not duplicate or hardcode Node, Pi, Playwright/Chromium versions, or test sequences from memory.

1. **Pack the exact SHA locally (pushless):**
   - Resolve `TARGET_SHA=$(git rev-parse <candidate>)`.
   - Create an ephemeral work directory outside the repository (e.g. `mktemp -d`) containing:
     - `git bundle create "$WORK/candidate.bundle" "$TARGET_SHA"`
     - An ephemeral Ed25519 keypair: `ssh-keygen -q -t ed25519 -N '' -C '' -f "$WORK/id_ed25519"`
     - Strip any key comment when passing `pubkey`: `PUBKEY=$(cut -d' ' -f1-2 "$WORK/id_ed25519.pub")`
2. **Lease Linux and Windows runners (`agent-box.yml` on ref `agent-box`):**
   - Dispatch bounded leases (e.g. `minutes=45` or `60`, not the 340-minute default):
     ```bash
     gh workflow run agent-box.yml --ref agent-box \
       -f "lease=<unique-lease-id>" \
       -f "pubkey=$PUBKEY" \
       -f "minutes=60" \
       -f "os=linux"   # or windows
     ```
   - Read the Actions run log (`gh run view <run-id> --log`) to obtain the SSH endpoint and record the actual runner OS/image and Node version.
3. **Transfer and verify the exact SHA on each runner:**
   - Stream `$WORK/candidate.bundle` over SSH (`cat "$WORK/candidate.bundle" | ssh ... 'cat > ~/yaat.bundle'`), clone/checkout `$TARGET_SHA` into a clean directory, and assert `git rev-parse HEAD == $TARGET_SHA` before running any step.
4. **Align step-for-step with `.github/workflows/ci.yml` at `$TARGET_SHA`:**
   - Read `.github/workflows/ci.yml` directly from the checked-out `$TARGET_SHA` and execute every OS-applicable step in order, including environment variables and setup outside `npm run test:ci` (such as Windows pre-checkout Git/temp settings if not already configured by the box, and Linux's Pi install, `npm run check`, Playwright install, and `Prove missing Pi fails closed`).
   - **Windows shell fidelity:** On Windows, invoke `run:` commands through `pwsh` (matching GitHub Actions `windows-latest` default shell) so PowerShell/`npm.ps1` argument parsing matches hosted CI.
   - Capture per-step exit codes and wall-clock durations (check against the 10-minute CI job budget, noting setup overhead).
5. **Fetch logs and clean up unconditionally (`try/finally`):**
   - Copy failing (or summary) logs back locally before releasing the runner.
   - On each runner: remove uploaded bundles, scripts, and temporary scratch files, then trigger graceful lease stop with `touch ~/.box/stop` (or `gh run cancel <run-id>` if SSH is unreachable).
   - Confirm every dispatched `agent-box` run reaches `completed`.
   - Delete local ephemeral SSH keys, SSH configs, and bundles (`rm -rf "$WORK"`), and remove any temporary Surge/proxy rules if added.

## Required report

Return a concise report containing:

- **Candidate SHA:** exact 40-char SHA verified on both runners.
- **Linux result:** runner environment, confirmation of alignment with `ci.yml` at that SHA (including `missing-Pi` fail-closed), pass/fail per step, wall-clock duration, and log excerpts on failure.
- **Windows result:** runner environment (`pwsh` shell), confirmation of alignment with `ci.yml` at that SHA, pass/fail per step, wall-clock duration vs. 10-minute budget, and log excerpts on failure.
- **Cleanup confirmation:** all lease run IDs confirmed `completed`, runner temp artifacts removed, local ephemeral keys/bundles deleted, and proxy/Surge rules untouched or restored.
