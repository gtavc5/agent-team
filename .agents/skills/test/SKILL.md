---
name: test
description: Required before selecting, running or retrying YAAT tests.
---

# Selective verification

- During development run `npm run check` and affected tests. No full Slow in subagents or intermediate rounds.
- After review, follow the [final gates](../../../AGENTS.md#development-and-test-tiers). Explicitly name every Slow tag **once** for an initial baseline or broad, complex or cross-cutting production change.
- After failure **never blindly repeat Slow**. Preserve passed, unaffected suites. Include every failed or never-run file separately if absent from the plan. Skipped files are not evidence of a pass.
  - Test-only edit → run **only** the exact changed/failing files.
  - Local production fix → run **only** affected suites and journeys from the delta since the tested candidate. Include shared dependencies. Do not diff against the original branch base again.
  - Broad production fix → run full Slow on the settled change.
  - Unchanged failure → reproduce the exact file/case using the reporter command. Diagnose the cause before retrying. Never reroll for green.

## Evidence for regression tests

A green run tells you what the current build did. To know whether a test can detect a defect, observe it fail for that defect. A recording can preserve the exact input while an assertion misses the failure entirely. Every extra case costs review time, fixture maintenance and time on each run.

### What earns a place

- **Historical defect.** Run the same input and assertion against the faulty revision and its fix. Verify the old failure matches the reported behavior and the fixed version passes. A missing dependency, incompatible harness or unrelated timeout leaves the comparison inconclusive.
- **Development defect.** An existing test exposed a real mistake during implementation, or a focused reproducer failed on the actual in-progress defect before the fix. Verify the fix with the same assertion. A broken test, incidental wording drift or an invented fault alone does not establish this.
- **When both versions pass.** Check whether the input reaches the failing path and the assertion observes its consequence. Correct the replay and try again if the evidence supports it. Keep the case for a different defect only if it caught that one. Otherwise remove the redundant regression case, including helpers and fixtures used only by it. Preserve independent checks in mixed tests.

### Choose the smallest faithful replay

1. Start with the user action and the first observable wrong result. Look for an existing test that already exercises that path. Extend it when a better assertion is sufficient.
2. Prefer recorded actions, telemetry and [captured backend events](../capture-sdk/SKILL.md). Keep only the sequence, state and data properties needed to reproduce the failure. For a size limit, measure the encoded request after masking. For a race, preserve ordering and the relevant time gaps. A local review reproducer can use real files or pure input data. Do not invent protocol frames or claim a recording exists.
3. Use the cheapest boundary that still exposes the defect. Check what was delivered, persisted, reopened or displayed. For a race, keep one demonstrated interleaving. Avoid exporting private helpers just to assert call counts or cache hits.
4. Recheck the minimized case against both behaviors. Use a separate worktree for historical code when needed. Keep the input and expected outcome fixed across revisions. If the harness needs an adapter, verify it only translates the interface. When replacing a mock, check which outcomes and platforms its replacement actually exercises.
5. Report evidence and gaps to the owner in the working session. Keep private timelines, reproduction notes and lists of past failures out of public docs and test names. When comparing cost, include fixtures and shared helpers, count compressed text after decompression and distinguish file timings from suite wall time.

### Good and bad examples

| Good case                                                                                                                             | Bad case                                                                                             |
| ------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| Replay a saved conversation, reopen it and verify the next request reaches the provider once with the outstanding input intact.       | Check that a summary exists. The next request can still fail.                                        |
| Replay a delivery failure with the original event order and verify the recipient sees one copy after reconnect.                       | Generate many queue sizes and assert that a retry helper ran.                                        |
| Keep a case that caught an edit being counted twice during development, even if an older release already handled that edit correctly. | Claim a test protects every behavior in a shared function without checking which failure it detects. |

## Commands

State the intended scope first. Slow requires individual tags. Bare calls, unknown names and `all` are rejected. For full coverage spell out each tag. Suites shared across tags run once. Each local pool defaults to two workers. Set `YAAT_TEST_MAX_WORKERS=1` only for serial diagnosis.

- Session and UI: `sidebar archive workspace composer voice selection board usage reader diff push queue aside`
- Runtime and tools: `acp pi codex deploy http tooling`

```sh
npm run test:slow -- voice selection
npm run test:impact -- --files webview/tests/browser/voice-input.browser.test.tsx
npm run test:impact -- --dry-run --files webview/src/sidebar/Sidebar.tsx
npm run --silent test:impact -- --json HEAD
```

For impact, use one Git base (default `HEAD`, includes staged, unstaged and untracked files) or `--files` with repository paths. Both preview flags are read-only. Empty execution plans fail unless the diff contains only ignored documents. For committed changes pass the earlier base SHA. Inspect the plan before execution, then omit the preview flag for targeted runs. Report the delta, selected files, prior passes reused, outstanding coverage and timings.

[Selector](../../../scripts/dev/test-impact.mjs) rules:

- Test files take precedence, including tooling tests. Run whole files, including Fast cases. Deleted tests are reported. Linux offline Pi journeys require their CI environment and are never inferred locally.
- `ciOnlyFiles` are whole files in both CI inventories, excluded from local Slow and automatic impact fanout. An exact or directly changed test path runs on demand. If that diff also requires full Slow, the explicit CI-only files run and impact still reports the outstanding Slow tags.
- Trace relative imports through sources and helpers. For browser and E2E paths through App, WorkspaceView or Server, domain tags and shared-shell mappings supply black-box coverage. Update mappings when moving journeys. Check dynamic boundaries manually.
- Full mode reports required Slow tags and reasons; it never starts the full Slow suite. Execution requires listing the tags with `npm run test:slow -- <tags>`. Triggers include four or more source subsystems (workspace + first directory below `src`), server and UI entries, WorkspaceView, global styles and tokens, core WebSocket routing and client state, missing or uncovered sources, and any non-test outside source subsystems (shared, harness, build, lockfiles, test helpers). Root Markdown, docs and agent guides are ignored. Use full Slow for broad changes even if static analysis misses their reach.
