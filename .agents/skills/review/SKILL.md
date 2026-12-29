---
name: review
description: >-
  Use before finish_task, handoff, or commit for non-trivial changes and changes to event flow,
  wire protocol, persistence, or session lifecycle. Use for explicit user or lead review and
  audit requests. Pure docs, comments, and obvious single-line fixes otherwise need no pass.
---

# Review

Give an independent reviewer the goal, external contracts and fixed diff, not the author's reasoning.

## Author workflow

1. Confirm checkout, base, tip and `git status --short`. Freeze the candidate in a unique `/tmp/*.patch` with `git diff --binary HEAD` (working tree), `--cached` (staged only) or `git diff --binary <before> <after>` (range; use the merge base for a branch). Include untracked files with `git diff --no-index --binary -- /dev/null <file>` (exit 1 means differences). `chmod 444` the patch and keep the checkout fixed during review.
2. Unless the host explicitly reviews the frozen candidate at delivery, request fresh read-only review with checkout and patch paths. On Pi use `subagent` with `agent: "reviewer"` and `options: { skill: "review" }`; on Codex use a native read-only subagent. If unavailable, report the unreviewed scope without switching CLIs.
3. Treat findings as hypotheses. Reproduce before fixing; refute with evidence. One pass normally suffices. Request a delta review only for architectural, public or wire changes, a new unreviewed module or an explicit request. Escalate unresolved findings after two autonomous rounds. Run [final gates](../../../AGENTS.md#development-and-test-tiers) on the settled candidate.

## Reviewer lenses

For each finding give a location, reachable scenario, consequence and smallest reproducer. Block only material P0/P1 failures caused or exposed by the diff.

- **Trust and intent.** The owner, delegated agents and YAAT children share one trust domain. Check model mistakes, inconsistent state, races and network/filesystem failures, not hypothetical hostile insiders. Distinguish intentional boundaries with normal exits from defaults that override explicit intent. Apply the [personal-tool principles](../../../AGENTS.md#invariants).
- **Evidence and value.** For each check, hash, limit or reconfirmation, what concrete failure does it prevent that existing mechanisms miss? Flag redundant defenses and abstractions without a real bug, boundary or measurable hot-path benefit.
- **Events and concurrency.** Compare live delivery with reconnect snapshots. Trace queue, cancel and steer races, mid-turn restart and cross-session isolation using [stream-debug](../stream-debug/SKILL.md).
- **Storage.** Check instance and checkout paths against `service/src/storage/layout.ts`, host tools against `host-paths.ts`, and repository paths against `repo/` and `project/paths.ts`. Check file modes, migration safety and writes outside those boundaries.
- **UI.** Require rendered evidence of geometry, focus and visible states per [UI_ZEN.md](../../../docs/UI_ZEN.md).
- **Tests and Delete-First.** Check [regression evidence](../test/SKILL.md#evidence-for-regression-tests), existing coverage and Fast scope. Flag redundant tests, assertions on private implementation details, shims and tombstones. Block test deletion only with a concrete defect it caught or an exposed active failure.
- **Docs and comments.** Explain non-obvious invariants or external quirks, not edit history. Keep internal plumbing out of human install and troubleshooting docs.

Report confirmed findings with reproduction, fix and verification, refuted findings with counterevidence and unverified findings with missing evidence.
