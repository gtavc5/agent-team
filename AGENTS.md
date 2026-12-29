# YAAT agent guide

Start with the [architecture and ownership map](docs/ARCHITECTURE.md). Human-facing install/troubleshooting guides live in [CHEATSHEET.md](docs/CHEATSHEET.md) and [DEPLOY.md](docs/DEPLOY.md); keep internal plumbing out of them.

## Red Lines (YAAT-Specific — Never Cross)

Host-wide red lines (secrets, unrequested external/destructive ops, user sovereignty, evidence honesty) live in global `AGENTS.md`. Within YAAT:

- **Live service & cloud CI authorization:** Never restart, kill, or deploy the live YAAT service without explicit permission in the current request (follow `.agents/skills/deploy/SKILL.md`; honor explicit owner requests for `deploy --force` immediately without lecturing). Never lease `agent-box` / `yaat-box` or launch cloud CI unrequested except when pre-merge cross-platform verification is warranted below. Once an `agent-box` runner is leased, never release or cancel it before tests pass — keep it warm across failures, interrupts, and timeouts for fix-and-rerun, releasing only after PASS or on explicit owner instruction.
- **Real recordings & intact contracts:** Never fabricate backend protocol frames (capture or extract real streams per `.agents/skills/capture-sdk/SKILL.md`, and explain snapshot changes before regenerating), and never skip or weaken a test that exposes a reproducible failure of an active contract.

## Invariants

- **Single-owner engineering standard:** YAAT serves one owner. Add abstractions, caches, or exported helpers only to fix a bug, enforce a real boundary, or remove a measured bottleneck.
  1. **One trust domain.** The owner, delegated agents, and YAAT children are collaborators. Guard against model mistakes, inconsistent state, races, and network/filesystem failures — not hostile insiders. Keep real remote auth, `0600` private storage, and OS boundaries.
  2. **Respect explicit intent.** Conservative defaults yield to explicit normal operations unless a concrete failure prevents them.
  3. **Respect product design.** A purposeful boundary with a normal exit (forward an Aside to Chat, click Run JS from static HTML preview) is intentional. Dead ends requiring manual database or config hacks are not exits.
  4. **Require evidence.** Every check, hash, limit, or reconfirmation must name the concrete failure it prevents and why existing mechanisms are insufficient.
- **Storage & path boundaries:** Resolve YAAT instance/checkout storage through `service/src/storage/layout.ts` (private data, config in instance TOML), host tool directories through `service/src/storage/host-paths.ts`, and user repo paths through `service/src/repo/` and `service/src/project/paths.ts`. Keep new top-level repo entries on the explicit Git allowlist and omit legacy path fallbacks.
- **Runtime, bundling & service CLI:** Use Node.js 26+ and install workspaces from the repo root; keep CommonJS on the root package (adding `"type": "module"` breaks the CJS server bundle). Pass `--json` on all agent `./scripts/yaat-service.sh` calls except `logs`. Target a specific PID when stopping a server (never `pkill -f`).
- **Event-flow parity:** Trace changes end to end (`session → workspace → WebSocket → client state → renderer`) so a live browser and a fresh reconnect snapshot show identical transcripts and queue affordances.
- **Quota discipline:** Prefer existing fixtures and deterministic offline tests; use live-account captures sparingly, one at a time.
- **Refactors & Delete-First:** Before changing structure or behavior, state kept external contracts and retired mechanisms. Execute explicit owner confirmations literally without retaining deleted state or unrequested shims; remove retired code paths and obsolete or [unproven regression tests](.agents/skills/test/SKILL.md#evidence-for-regression-tests).
- **Docs split & Agent-first comments:** Keep human docs (`README.md`, `docs/CHEATSHEET.md`, `docs/DEPLOY.md`, `scripts/ops/usage.ts`) strictly install and problem-first troubleshooting; put wire protocols, storage invariants, and subsystem contracts in `AGENTS.md`, `docs/ARCHITECTURE.md`, subsystem READMEs, and `.agents/skills/*/SKILL.md`. Write code comments for agents — record non-obvious intent, trade-offs, OS/SQLite/protocol quirks, and "do not simplify" invariants rather than narrating obvious logic.
- **UI & scope:** Keep changes small and reversible, clean up replaced references everywhere, preserve layout unless asked, follow [docs/UI_ZEN.md](docs/UI_ZEN.md) for `webview/` changes, and state the host surface (trigger, reading location, reused primitive) on visible UI changes.
- **Git & review:** Commit and push only when requested. Run one independent read-only review (`.agents/skills/review/SKILL.md`) before `finish_task`, handoff, or commit for non-trivial changes or edits touching event-flow, WebSocket protocol, persistence, or session lifecycle. Use imperative conventional commits and keep `main` linear (rebase + `git merge --ff-only`, cherry-pick, or squash). Use “merged” or “integrated” without naming a target only after verifying `main` contains the changes; otherwise name the branch and note it has not reached `main`.

## Task routing

| Area touched                                           | Read first                                                           | Mandatory skill / check                                   |
| ------------------------------------------------------ | -------------------------------------------------------------------- | --------------------------------------------------------- |
| Test selection, execution or retries                   | [Test policy](#development-and-test-tiers)                           | `.agents/skills/test/SKILL.md`                            |
| Session/workspace/client event projection or rendering | `docs/ARCHITECTURE.md` (`#a-turn-live-and-after-reconnect`)          | `.agents/skills/stream-debug/SKILL.md`                    |
| Backend frame mapping or `.snap.md` fixtures           | `service/tests/snap/PI-CAPTURE.md`, `service/tests/corpus/README.md` | `.agents/skills/capture-sdk/SKILL.md`                     |
| Models, `presets.ts`, `enabledModels`, `@openai/codex` | `service/src/config/presets.ts`                                      | `.agents/skills/add-model/SKILL.md`                       |
| `webview/` visible UI or interaction                   | `docs/UI_ZEN.md`                                                     | Functional browser tests (`test:impact`) & visual preview |
| Build, restart, deploy, rollback, or `deploy-status`   | `scripts/ops/deploy.ts`, `service/src/server/deploy-control.ts`      | `.agents/skills/deploy/SKILL.md`                          |
| Pre-merge cross-platform CI                            | `.github/workflows/ci.yml`                                           | `.agents/skills/verify-ci/SKILL.md`                       |
| Non-trivial diff before `finish_task` / commit         | Frozen `/tmp/*.patch`                                                | `.agents/skills/review/SKILL.md`                          |

## Development and test tiers

**Read [test skill](.agents/skills/test/SKILL.md) before testing.** Match test scope to blast radius and always run the checked-in canonical scripts directly (no wrapper scripts, custom polling loops, or manual step splits):

- **Iterate narrowly, verify proportionally:** During development run `npm run check` and affected tests (`npm run test:impact`); never run full Slow in subagents or intermediate rounds. Pure docs/comments need only applicable checks. Before handoff (after review findings settle), run `npm run test:fast` and `npm run build`. Run `npm run test:slow -- <tags>` (naming every intended tag explicitly; no wildcards) once for an initial baseline or broad/cross-cutting changes. After a failure, reuse unaffected passes and rerun only what failed or changed — never blindly repeat Slow.
- **Determinism & regression value:** Keep only deterministic tests asserting observable production contracts (delivered frames, persisted data, process exits, visible UI). If a test flakes without proving a reproducible production bug, **delete it outright** — never nurse it with retries, sleeps, or relaxed polling. Keep a [regression test](.agents/skills/test/SKILL.md#evidence-for-regression-tests) only when it reproduces a historical or development-caught defect. Fast and Slow are disjoint (`ciOnlyFiles` run in CI or by exact path; offline Pi journeys require Linux CI). Put user interrupt and a single deterministic fault/recovery in Fast and CI; keep crash storms and leak stress in Slow. Record mock replacements in [service/tests/corpus/README.md](service/tests/corpus/README.md).

| Tier / command        | Scope & target                                                                                                                                                                                                           |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `npm run check`       | Format, lint, TypeScript types (`service`, `webview`, `root`), guide links/commands, service/webview import layers, telemetry actions, font assets, UI button/icon TSX AST contracts.                                    |
| `npm run test:fast`   | Daily usability (Node/jsdom, no Chromium): send, stream, Stop, cancel, steer, switch/reconnect, Lead–Worker, Aside, model/effort. Target 3–5 s (≤10 s p99). Filter: `npm run test:fast -w <service\|webview> -- <file>`. |
| `npm run test:impact` | Preview with `-- --dry-run [base]` or `-- --json --files <paths>`. Only targeted plans execute directly.                                                                                                                 |
| `npm run test:slow`   | Explicit tags only. Preview with `-- --dry-run <tags>`. Full inventory includes remaining units, Chromium, journeys and stress. Target 90–180 s. Report actual durations.                                                |
| `npm run test:ci`     | Cross-platform Linux + Windows suite (Fast + Slow + real offline Pi on Linux). 10-minute hard ceiling per CI job.                                                                                                        |
| `npm run build`       | Builds `webview` then `service` bundles into `dist/`.                                                                                                                                                                    |

- **Cross-platform CI (`npm run verify:ci`):** Run Linux + Windows `npm run verify:ci` (`.agents/skills/verify-ci/SKILL.md`, mechanically executing `.github/workflows/ci.yml`) before merging to `main` or reloading live service when a candidate carries cross-platform or high-blast-radius risk (OS/process/path/Git/persistence/dependency/CI changes or core session/protocol lifecycle). Batch reversible UI, docs, or stacked intermediate work instead of burning cloud CI per slice, and honor explicit owner requests to skip or defer CI immediately (simply note CI remains deferred). Run `verify:ci -- --ref <sha>` **serially** (one active cloud CI run across the project) directly in the session and worktree that owns the branch — do not split rebase/fixes and CI across separate sessions, so any CI failure can be fixed and rerun in place on the warm lease. On `BOX_NOT_FOUND`, ask the user whether to install `agent-box`, push to hosted CI, or skip. Validity follows tree content (`git diff` empty or docs-only stays valid; code, config, dependency, or conflict changes invalidate it).
- **Local dev/test gotchas:**
  - `VERBOSE=1` prints detailed Vitest output.
  - Missing Chromium: run `npx playwright install chromium` once (add `--with-deps` on Linux).
  - Local pools default to two workers and service/webview can overlap; set `YAAT_TEST_MAX_WORKERS=1` only to serialize, or wait for the printed lock holder PID when another checkout is running.
  - Host `commit.gpgsign=true` hangs temp Git repo tests: prefix with `GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=commit.gpgsign GIT_CONFIG_VALUE_0=false`.
