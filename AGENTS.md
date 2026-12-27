# YAAT agent guide

Start with the [architecture and ownership map](docs/ARCHITECTURE.md). Human-facing install/troubleshooting guides live in [CHEATSHEET.md](docs/CHEATSHEET.md) and [DEPLOY.md](docs/DEPLOY.md); keep internal plumbing out of them.

## Red Lines (YAAT-Specific — Never Cross)

Host-wide red lines (secrets, unrequested external/destructive ops, user sovereignty, evidence honesty) live in global `AGENTS.md`. Within YAAT:

- **Live service & cloud CI require explicit permission in the current request:** Never restart, kill, or deploy the live YAAT service, and never lease `agent-box` / `yaat-box` runners or launch cloud Linux/Windows CI on your own initiative (not after a worker finishes, not before merging `main`, not before pushing).
  - _Why:_ Unrequested cutovers disrupt active sessions; autonomous cloud CI burns runner time and blocks leases.
  - _How:_ Run `.agents/skills/deploy/SKILL.md` or `.agents/skills/verify-ci/SKILL.md` only when explicitly requested. From inside a YAAT panel session, default authorized deploys to `./scripts/yaat-service.sh deploy-deferred --when-idle --timeout 600 --json` so cutover waits for turn completion; if the owner explicitly demands immediate cutover while busy, hand off `./scripts/yaat-service.sh deploy --force` immediately without lecturing (or run it directly in an external shell).
  - _Bad Case:_ Auto-running `yaat-box` after a merge, or lecturing/refusing when the owner explicitly asks for `deploy --force`.
- **Real recordings & intact contracts:** Never fabricate backend protocol frames, and never skip or weaken a failing active test/contract to get green.
  - _Why:_ Synthetic frames drift from real Codex/Pi/ACP streams, and weakened tests hide regressions.
  - _How:_ Capture or extract real streams per `.agents/skills/capture-sdk/SKILL.md`, explain snapshot changes before regenerating, and reproduce failing tests to fix root causes.
  - _Bad Case:_ Inventing a JSON-RPC error shape without probing `agy`, or loosening an assertion after a failure.

## Invariants (Why / How / Bad Case)

- **Personal-tool scope & value bar:** YAAT is a single-owner personal tool, not multi-tenant SaaS. Keep real personal security (remote auth, `0600` private storage, OS-escape boundaries) without multi-tenant ceremony, paternalistic CLI/UI blocks, or cold-path caching/wrapper abstractions whose code and test footprint outweighs measurable gain. Every new abstraction, cache, or exported helper must justify its lines by fixing a bug, enforcing a real boundary, or eliminating a real hot-path bottleneck. (_Bad:_ adding a 45-line caching class to save ~1ms once per turn.)
- **Storage & path boundaries:** Resolve YAAT instance/checkout storage through `service/src/storage/layout.ts` (keep data private and config in the instance TOML), host tool directories through `service/src/storage/host-paths.ts`, and user repo paths through `service/src/repo/` and `service/src/project/paths.ts`. Keep new top-level repo entries on the explicit Git allowlist and omit legacy path fallbacks.
- **Runtime, bundling & service CLI:** Use Node.js 26+ and install workspaces from the repo root; keep CommonJS on the root package (adding `"type": "module"` breaks the generated CJS server bundle). Pass `--json` on all agent `./scripts/yaat-service.sh` calls except `logs` (`status --json`, `health --json`, `doctor --json`, `deploy-status --json`, `deploy-deferred --when-idle --timeout 600 --json`, `deploy --force --json`, `rollback --json`). Target a specific PID when stopping a server (_Bad:_ `pkill -f` kills unrelated processes).
- **Event-flow parity:** Trace changes end to end (`session → workspace → WebSocket → client state → renderer`) so a continuously connected browser and a fresh reconnect snapshot show identical transcripts and queue affordances.
- **Quota discipline:** Prefer existing fixtures and deterministic offline tests; use real-account captures sparingly, one at a time, because live sessions spend user quota.
- **Refactors & Delete-First:** Before changing structure or behavior, state kept external contracts and retired mechanisms. Execute explicit owner confirmations literally without retaining deleted state or unrequested shims; remove retired code paths and obsolete or [unproven regression tests](.agents/skills/test/SKILL.md#evidence-for-regression-tests).
- **Docs split & Agent-first comments:** Keep human docs (`README.md`, `docs/CHEATSHEET.md`, `docs/DEPLOY.md`, `scripts/ops/usage.ts`) strictly install and problem-first troubleshooting; put wire protocols, storage invariants, and subsystem contracts in `AGENTS.md`, `docs/ARCHITECTURE.md`, subsystem READMEs, and `.agents/skills/*/SKILL.md`. Write code comments for agents—record non-obvious intent, trade-offs, external OS/SQLite/protocol quirks, and "do not simplify" invariants rather than narrating obvious logic or current edits.
- **UI & scope:** Keep changes small and reversible, clean up replaced references everywhere, preserve layout unless asked, follow [docs/UI_ZEN.md](docs/UI_ZEN.md) for `webview/` changes, and state the host surface (trigger, reading location, reused primitive) on visible UI changes.
- **Git & independent review:** Commit and push only when requested. Run one independent read-only review (`.agents/skills/review/SKILL.md`) before `finish_task`, handoff, or commit for non-trivial changes or edits touching event-flow, WebSocket protocol, persistence, or session lifecycle. Use imperative conventional commit subjects and keep `main` linear (rebase + `git merge --ff-only`, cherry-pick, or squash; avoid merge commits on `main`).
- **Merge reports.** Use “merged” or “integrated” without naming a target only after verifying that `main` contains the changes. If the changes are only on another branch, name that branch and explicitly say they have not reached `main`.

## Task routing

| Area touched                                             | Read first                                                           | Mandatory skill / check                                   |
| -------------------------------------------------------- | -------------------------------------------------------------------- | --------------------------------------------------------- |
| Test selection, execution or retries                     | [Test policy](#development-and-test-tiers)                           | `.agents/skills/test/SKILL.md`                            |
| Session/workspace/client event projection or rendering   | `docs/ARCHITECTURE.md` (`#a-turn-live-and-after-reconnect`)          | `.agents/skills/stream-debug/SKILL.md`                    |
| Backend frame mapping or `.snap.md` fixtures             | `service/tests/snap/PI-CAPTURE.md`, `service/tests/corpus/README.md` | `.agents/skills/capture-sdk/SKILL.md`                     |
| Models, `presets.ts`, `enabledModels`, `@openai/codex`   | `service/src/config/presets.ts`                                      | `.agents/skills/add-model/SKILL.md`                       |
| `webview/` visible UI or interaction                     | `docs/UI_ZEN.md`                                                     | Functional browser tests (`test:impact`) & visual preview |
| Build, restart, deploy, rollback, or `deploy-status`     | `scripts/ops/deploy.ts`, `service/src/server/deploy-control.ts`      | `.agents/skills/deploy/SKILL.md`                          |
| Cross-platform cloud CI (only when explicitly requested) | `.github/workflows/ci.yml`                                           | `.agents/skills/verify-ci/SKILL.md`                       |
| Non-trivial diff before `finish_task` / commit           | Frozen `/tmp/*.patch`                                                | `.agents/skills/review/SKILL.md`                          |

## Development and test tiers

**MUST read and apply the [test skill](.agents/skills/test/SKILL.md) before testing.** During development run `npm run check` and affected tests only (keep full Slow out of subagents and intermediate rounds). Pure docs and comments need only applicable checks. Every behavior change needs a test of its observable outcome. Fast and Slow are disjoint and together cover all local tests.

After review findings are settled, run `npm run test:fast` and `npm run build` before handoff. **MUST explicitly name every intended tag** with `npm run test:slow -- <tags>` (no implicit selection or wildcard). Run the entire tag set **once** for an initial baseline or broad, complex, or cross-cutting production changes. After a failure, reuse unaffected passes and account for every failed or unrun file rather than blindly repeating Slow: test-only edits rerun only exact changed/failing files; local production fixes rerun only suites mapped via `npm run test:impact`; broad production fixes list every Slow tag.

Regression tests must justify their maintenance cost. Keep a [regression test](.agents/skills/test/SKILL.md#evidence-for-regression-tests) only if it reproduces a historical defect or caught a real defect during development.

| Tier / command        | Scope & target                                                                                                                                                                                                           |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `npm run check`       | Format, lint, TypeScript types (`service`, `webview`, `root`), guide links/commands, service/webview import layers, telemetry actions, font assets, UI button/icon TSX AST contracts.                                    |
| `npm run test:fast`   | Daily usability (Node/jsdom, no Chromium): send, stream, Stop, cancel, steer, switch/reconnect, Lead–Worker, Aside, model/effort. Target 3–5 s (≤10 s p99). Filter: `npm run test:fast -w <service\|webview> -- <file>`. |
| `npm run test:impact` | Preview with `-- --dry-run [base]` or `-- --json --files <paths>`. Only targeted plans execute directly.                                                                                                                 |
| `npm run test:slow`   | Explicit tags only. Preview with `-- --dry-run <tags>`. Full inventory includes remaining units, Chromium, journeys and stress. Target 90–180 s. Report actual durations.                                                |
| `npm run test:ci`     | Cross-platform Linux + Windows suite (Fast + Slow + real offline Pi on Linux). 10-minute hard ceiling per CI job.                                                                                                        |
| `npm run build`       | Builds `webview` then `service` bundles into `dist/`.                                                                                                                                                                    |

- **Cross-platform cloud CI (`verify-ci` / `agent-box`):** When explicitly requested, assemble the linear integration candidate on a branch and run one serialized, independent read-only Linux + Windows pass on that exact 40-char SHA. Cloud CI is relevant for high-blast-radius or cross-platform contracts (CI workflows, runtime/dependency lockfiles, `scripts/`, process trees/signals, paths/file locks, Git/worktrees, persistence/recovery, OS-specific logic, or core session/protocol lifecycle)—skip for pure `webview/` UI polish, docs/skills edits, or intermediate iterations. Judge invalidation by **file content (`tree` / diff)**, not commit metadata: a tree-identical squash/reword (`git diff <verified> <final>` empty) or pure docs-only follow-up keeps a green pass valid, whereas any code/config/dependency change or conflict resolution invalidates it.
- **Fault placement:** Put deliberate user interrupt/abort and a single deterministic crash, nonzero process exit, or disconnect/recovery in Fast and cross-platform CI. Keep crash storms, repeated/mid-write kills, and orphan/leak stress in Slow only. Reduce each confirmed race to one reproducible Fast and CI regression.
- **Local dev/test gotchas:**
  - `VERBOSE=1` prints detailed Vitest output.
  - Missing Chromium: run `npx playwright install chromium` once (add `--with-deps` on Linux).
  - Each local test pool defaults to two workers. Service and webview can overlap. Set `YAAT_TEST_MAX_WORKERS=1` only to serialize. CI sizes pools from host capacity. Wait for the printed lock holder PID when another checkout is running.
  - Host `commit.gpgsign=true` hangs temp Git repo tests: prefix with `GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=commit.gpgsign GIT_CONFIG_VALUE_0=false`.
