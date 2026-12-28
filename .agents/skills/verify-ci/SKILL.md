---
name: verify-ci
description: Run pushless pre-merge Linux and Windows CI verification on a fixed linear candidate SHA via agent-box. Read before fast-forwarding main or reloading live service when a candidate hits the cross-platform CI gate in AGENTS.md — skip for pure webview UI polish, intermediate local iterations, or pure docs changes.
---

# Verify CI via `agent-box`

Run cloud CI only on explicit owner instruction or under the lead's pre-authorized gate in AGENTS.md. Use one persistent, dedicated CI verification session per project. Reuse it across candidates instead of spawning and archiving disposable CI sessions. Keep verification read-only on the candidate: the lead assembles the fixed linear commit first. Judge invalidation by file contents: a tree-identical squash/reword or a docs-only follow-up keeps a prior green result valid; a code, test, config or conflict-resolution change invalidates it. See [AGENTS.md](../../../AGENTS.md#development-and-test-tiers) for gate triggers and owner overrides.

From an installed candidate checkout:

```sh
npm run verify:ci -- --preflight --ref <candidate-ref>
npm run verify:ci -- --ref <candidate-ref>
```

- `--preflight` is read-only on the checkout and GitHub and leases **zero** runners. It checks the `box` executable, GitHub CLI authentication, worktree status, exact commit, repository visibility, pushed ancestor, delta bundle bytes, and matching warm leases reported by `box ls`. Without `--ref` a dirty worktree is rejected. An explicit `--ref` always tests the named **committed** content, never uncommitted files.
- `BOX_NOT_FOUND` (exit `2`): stop and ask the user whether to install `agent-box` (`box`), push to run hosted GitHub Actions `ci.yml`, or skip CI. Do not install, push or skip on your own. Discovery is `--box <path>`, `YAAT_BOX_BIN`, `PATH`, then `~/.local/bin/box`. Never improvise SSH or Cloudflare tunnel wrappers.
- The runner fetches the public base directly from GitHub. Only the incremental bundle crosses the tunnel; an already pushed target needs no bundle. With a private repository or no reachable base, stop. With explicit authorization, `--full-snapshot` transfers the committed tree and the single original commit object, **not** full `.git` history. Never upload a full-history bundle.
- The [checked-in verifier](../../../scripts/dev/verify-ci.ts) reads [.github/workflows/ci.yml](../../../.github/workflows/ci.yml) at the candidate SHA and verifies the clean, detached checkout before executing the applicable steps in order. `setup-node` checks the version seeded by `agent-box`; incompatible workflow changes fail closed. On warm reuse the verifier replaces the checkout and clears stale outputs. It skips `npm ci` only if the lockfile and tracked install inputs still match, and takes the workflow's cache-hit branch only when the exact cache key and complete Chromium installation match. Use `--fresh` for an intentional cold run (for example, to verify an install or cache change).
- Linux and Windows run serially. An existing `in_progress` lease with a ready host for the exact repository and OS is reused automatically. Use `--os <linux|windows> --lease <id>` to require a specific ready runner; `--fresh` bypasses reuse. `--minutes` (default 45, range 5–120) sets a new lease duration, not an extension of a retained lease.
- The verifier requests automatic release only after PASS and checks that the Actions run is `completed`. Failures, interrupts and timeouts retain the lease. If `box up` itself errors before reporting a ready host, its own provisioning cleanup may have run; treat retention as unverified. The verifier prints the lease ID and exact rerun command when it can safely unlock the workspace; when transport or lock ownership is unverified, it keeps the lease and reports that reuse is unverified. Do not reset a busy workspace. Run `box down <id>` before PASS only on explicit owner instruction.
- Stop on the first failing OS unless `--keep-going` is set. Continue to the other OS only after the first has been safely retained or released. Rerun after fixing the failure, not to reroll for green.

Report the exact SHA, each OS/image and Node version (PowerShell on Windows), failures and relevant logs, and step and total wall times against the workflow job budget. Report a retained lease ID or completed Actions run ID for each OS. Missing completion evidence is unverified cleanup, not a pass.
