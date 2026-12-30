---
name: test
description: Before selecting, running or retrying YAAT tests. Choose tiers and verify regression evidence.
---

# Selective verification

- Use canonical scripts directly. Keep Fast and Slow disjoint and CI mechanically identical to the applicable workflow steps. During development run `npm run check` and affected tests. No full Slow in subagents or intermediate rounds.
- Delete flaky tests outright unless they expose a reproducible production defect. Never hide failures with sleeps, relaxed assertions or retries.
- After review, follow the [final gates](../../../AGENTS.md#development-and-test-tiers). Explicitly name every Slow tag **once** for an initial baseline or broad, complex or cross-cutting production change.
- After failure **never blindly repeat Slow**. Preserve passed, unaffected suites. Include every failed or never-run file separately if absent from the plan. Skipped files are not evidence of a pass.
  - Test-only edit → run **only** the exact changed/failing files.
  - Local production fix → run **only** affected suites and journeys from the delta since the tested candidate. Include shared dependencies. Do not diff against the original branch base again.
  - Broad production fix → run full Slow on the settled change.
  - Unchanged failure → reproduce the exact file/case using the reporter command. Diagnose the cause before retrying. Never reroll for green.

## Evidence for regression tests

**Post-hoc regression tests for production incidents MUST replay a real recorded trace.** The trace must contain the disputed event or ordering. If it is missing, reproduce and capture it in a real session or on the affected Linux or Windows environment before adding the test. Never add speculative backend scripts, fabricated frames or synthetic race mocks. An unrelated recorded envelope cannot establish the incident.

Keep regressions only when they catch a real defect.

- **Historical defect.** Run the same input and assertion against the faulty revision and its fix. Verify the old failure matches the reported behavior and the fixed version passes. A missing dependency, incompatible harness or unrelated timeout leaves the comparison inconclusive.
- **Development defect.** An existing test exposed a real mistake during implementation, or a focused reproducer failed on the actual in-progress defect before the fix. Verify the fix with the same assertion. A broken test, incidental wording drift or an invented fault alone does not establish this.
- **When both versions pass.** Check whether the input reaches the failing path and the assertion observes its consequence. Correct the replay and try again if the evidence supports it. Keep the case for a different defect only if it caught that one. Otherwise remove the redundant regression case, including helpers and fixtures used only by it. Preserve independent checks in mixed tests.

### Choose the smallest faithful replay

1. Start with the user action and the first observable wrong result. Look for an existing test that already exercises that path. Extend it when a better assertion is sufficient.
2. Use recorded actions, telemetry or [captured backend events](../capture-sdk/SKILL.md). Keep only the sequence, state and data properties needed to reproduce the failure. For a size limit, measure the encoded request after masking. For a race, preserve ordering and the relevant time gaps. Independent pure logic and local file contracts can use direct inputs.
3. Use the cheapest boundary that still exposes the defect. Check what was delivered, persisted, reopened or displayed. For a race, keep one demonstrated interleaving. Avoid exporting private helpers just to assert call counts or cache hits.
4. Keep input and expected outcome fixed across revisions. Check which outcomes and platforms the replay covers. Report evidence and gaps in the session. Keep private timelines out of docs and test names.

## Commands

Slow requires individual tags. Bare calls, unknown names and `all` are rejected. For full coverage spell out each tag. Suites shared across tags run once. Each local pool defaults to two workers. Set `YAAT_TEST_MAX_WORKERS=1` only for serial diagnosis.

- Session and UI: `sidebar archive workspace composer voice selection board usage memory reader diff push queue aside`
- Runtime and tools: `acp pi codex deploy http tooling`

```sh
npm run test:slow -- voice selection
npm run test:impact -- --files webview/tests/browser/voice-input.browser.test.tsx
npm run test:impact -- --dry-run --files webview/src/sidebar/Sidebar.tsx
npm run --silent test:impact -- --json HEAD
```

For impact, use one Git base (default `HEAD`, includes staged, unstaged and untracked files) or `--files` with repository paths. Both preview flags are read-only. Empty execution plans fail unless the diff contains only ignored documents. For committed changes pass the earlier base SHA. Check the plan and omit the preview flag for targeted runs. Report coverage, gaps and timings.

[Selector](../../../scripts/dev/test-impact.mjs) rules:

- Test files take precedence, including tooling tests. Run whole files, including Fast cases. Deleted tests are reported. Linux offline Pi journeys require their CI environment and are never inferred locally.
- `ciOnlyFiles` are whole files in both CI inventories, excluded from local Slow and automatic impact fanout. An exact or directly changed test path runs on demand. If that diff also requires full Slow, the explicit CI-only files run and impact still reports the outstanding Slow tags.
- Trace relative imports through sources and helpers. For browser and E2E paths through App, WorkspaceView or Server, domain tags and shared-shell mappings supply black-box coverage. Update mappings when moving journeys. Check dynamic boundaries manually.
- Full mode reports required Slow tags and reasons; it never starts the full Slow suite. Execution requires listing the tags with `npm run test:slow -- <tags>`. Triggers include four or more source subsystems (workspace + first directory below `src`), server and UI entries, WorkspaceView, global styles and tokens, core WebSocket routing and client state, missing or uncovered sources, and any non-test outside source subsystems (shared, harness, build, lockfiles, test helpers). Root Markdown, docs and agent guides are ignored. Use full Slow for broad changes even if static analysis misses their reach.
