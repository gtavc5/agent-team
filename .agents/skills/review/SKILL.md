---
name: review
description: >-
  Use before finish_task, handoff, or commit for non-trivial changes and changes to event flow,
  wire protocol, persistence, or session lifecycle. Use for explicit user or lead review and
  audit requests. Pure docs, comments, and obvious single-line fixes otherwise need no pass.
---

# Review

Independent review exposes blind spots that survive the author's own checks. Give the reviewer the fixed diff, task goal and external contracts, leaving the author's reasoning and earlier rounds' defensive checklists out of the brief.

## Author workflow

1. **Identify the worktree.** Resolve the requested session or branch to its repository, checkout and HEAD. Confirm the base, tip and working-tree status there. The main checkout may differ. Split multi-stage work at milestones that can be assessed independently.

2. **Freeze the evidence.** Before freezing, sanity-check non-blank, non-comment production vs. test LOC and trim any low-payoff cold-path abstractions or tests already covered by existing suites. Write a unique `/tmp/*.patch`. For a commit range use `git diff --binary <before> <after>`. For a branch use its merge base with the target and the branch tip. For all tracked working-tree edits use `git diff --binary HEAD`. Select `--cached` for a staged-only review.

   Consult `git status --short` for untracked files in scope. Append each with `git diff --no-index --binary -- /dev/null <file>` (exit 1 means differences), then `chmod 444` the patch. Pi's reviewer has no bash tool and watchdog_diff cannot inspect committed ranges. Hold both the patch and checkout fixed during review so line citations and surrounding code describe the same candidate.

3. **Delegate with fresh context.** If the host Work Context states that it will review the frozen candidate at delivery, skip internal reviewer delegation. Otherwise, name the checkout and patch paths. Request read-only findings with locations, scenarios and the smallest reproducer. On Pi use `subagent` with `agent: "reviewer"` and `options: { skill: "review" }`. Oracle inherits the author's context. Keep default routing unless quota pressure or a cross-provider requirement warrants an override. On Codex use a fresh native read-only subagent. If independent delegation is unavailable, report the unreviewed scope at handoff without invoking another CLI.

4. **Verify and stop.** Treat each finding, including a `Merge verdict: BLOCK`, as a hypothesis. Reproduce the failure before editing and fix its cause. A test that merely restates the reviewer's expectation proves nothing. Refute unreachable or out-of-scope claims with evidence instead of adding compatibility shims.

   One round normally suffices because targeted regression tests prove localized fixes. Follow up only for a changed architecture, public or wire contract, a newly added unreviewed module, or an explicit user or lead request. Prefer resuming the reviewer with the R1→R2 delta patch. After two autonomous rounds, escalate unresolved findings as unverified. Run full Slow on the settled candidate per [AGENTS.md](../../../AGENTS.md).

## Reviewer lenses

A blocking P0/P1 finding needs a reachable scenario and a material consequence caused or exposed by the diff. Omit impossible internal payloads and unrelated improvements. Apply these lenses where the change touches them.

- **Value and necessity (code & tests).** Apply this lens to every non-trivial diff. For **code**: ask whether each new cache, helper class, guard, or abstraction fixes a real bug, enforces a real boundary, or eliminates a measurable hot-path bottleneck; flag cold-path micro-optimizations (e.g. adding a caching class for once-per-turn millisecond work), multi-tenant/enterprise ceremony in a single-owner personal tool, paternalistic blocks that lecture or coerce the user, and "cleanups" that net-grow code complexity as concrete findings to revert or simplify. For **tests**: inspect existing tests in the same and related suites first and ask what uncovered failure or new external contract each new test proves; flag redundant tests and tests that export private internals solely to assert internal cache hits, call counts, or helper choreography already covered by existing suites.
- **Events and concurrency.** Compare live delivery with reconnect snapshots. Trace queue, cancel and steer races, mid-turn restart and cross-session isolation using [stream-debug](../stream-debug/SKILL.md).
- **Storage.** Check instance and checkout paths against `service/src/storage/layout.ts`, host tools against `host-paths.ts`, and repository paths against `repo/` and `project/paths.ts`. Check file modes, migration safety and writes outside those boundaries.
- **UI.** Require rendered evidence of perceived geometry, focus and visible states on the affected surface. Use [UI_ZEN.md](../../../docs/UI_ZEN.md).
- **Tests and Delete-First.** Follow [evidence for regression tests](../test/SKILL.md#evidence-for-regression-tests). Flag assertions that freeze private CSS classes, DOM identity, CSS or animation literals, spy choreography or prompt phrasing. Question redundant viewport/theme combinations and Fast cases outside daily usability. Ask which failure a regression test reproduces. Look for shims and tombstone assertions left by retired mechanisms. Removing regression tests with no evidence of catching a historical or development defect is **not** a regression or `BLOCK`—to block a test deletion, cite the concrete defect it caught or an active failure exposed by the diff.
- **Docs and comments.** Flag obvious code-narration comments or edit-diary comments, missing intent comments on non-obvious invariants or external quirks, and internal wire/storage/state-machine plumbing leaked into human docs (`README.md`, `docs/CHEATSHEET.md`, `docs/DEPLOY.md`).

## Handoff

The author reports **confirmed** with reproduction, fix and verification, **refuted** with counterevidence, and **unverified** with missing evidence and the next check. Use “none” for empty categories.
