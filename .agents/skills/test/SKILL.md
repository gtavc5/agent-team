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

## Commands

State the intended scope first. Slow requires individual tags. Bare calls, unknown names and `all` are rejected. For full coverage spell out each tag. Suites shared across tags run once. Each local pool defaults to two workers. Set `YAAT_TEST_MAX_WORKERS=1` only for serial diagnosis.

- Session and UI: `sidebar archive workspace composer voice selection board usage reader diff push queue aside`
- Runtime and tools: `acp pi codex deploy http tooling`

```sh
npm run test:slow -- voice selection
npm run test:impact -- --files webview/tests/browser/sidebar.browser.test.tsx
npm run test:impact -- --dry-run --files webview/src/sidebar/Sidebar.tsx
npm run --silent test:impact -- --json HEAD
```

For impact, use one Git base (default `HEAD`, includes staged, unstaged and untracked files) or `--files` with repository paths. Both preview flags are read-only. Empty execution plans fail unless the diff contains only ignored documents. For committed changes pass the earlier base SHA. Inspect the plan before execution, then omit the preview flag for targeted runs. Report the delta, selected files, prior passes reused, outstanding coverage and timings.

[Selector](../../../scripts/dev/test-impact.mjs) rules:

- Test files take precedence, including tooling tests. Run whole files, including Fast cases. Deleted tests are reported. Linux offline Pi journeys require their CI environment and are never inferred locally.
- Trace relative imports through sources and helpers. For browser and E2E paths through App, WorkspaceView or Server, domain tags supply black-box coverage. Update tags when moving journeys. Check dynamic boundaries manually.
- Full mode only reports required tags and reasons. Execution requires listing the tags with `npm run test:slow -- <tags>`. Triggers include four or more source subsystems (workspace + first directory below `src`), server and UI entries, WorkspaceView, global styles and tokens, core WebSocket routing and client state, missing or uncovered sources, and any non-test outside source subsystems (shared, harness, build, lockfiles, test helpers). Root Markdown, docs and agent guides are ignored. Use full Slow for broad changes even if static analysis misses their reach.
