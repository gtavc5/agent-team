# YAAT

Read [architecture](docs/ARCHITECTURE.md) first. Global red lines apply.

## Red lines

- Never kill/restart/deploy live YAAT without explicit permission this request. Honor owner-requested `deploy --force` immediately without lecturing.
- Never launch cloud CI or lease agent-box/yaat-box unless requested or required before merge below. Keep leases warm for reruns across failures, interrupts and timeouts. Release/cancel only after PASS or explicit owner instruction.
- Never fabricate backend frames. Capture/extract real streams. Explain snapshot changes before regeneration. Never skip/weaken tests exposing reproducible active-contract failures.

## Invariants

- One owner. Trust agents/children. Guard against mistakes, inconsistency, races and network/filesystem failures. Keep remote auth, 0600 private storage and OS boundaries. Add abstractions/caches/exports only for bugs, real boundaries or measured bottlenecks. Justify checks/hashes/limits/reconfirmation by concrete failures existing safeguards miss.
- Explicit operations override defaults unless concretely blocked. Respect normal exits, excluding DB/config hacks.
- In service/src use storage/layout.ts for instance/checkout data (instance TOML config), storage/host-paths.ts for host tools, repo/ and project/paths.ts for user repos. Allowlist new root entries in Git. No legacy path fallbacks.
- Node 26+, install workspaces at root. Keep root CommonJS for server bundle. `./scripts/yaat-service.sh` requires `--json` except `logs`. Stop by PID, never `pkill -f`.
- Trace session → workspace → WebSocket → client state → renderer. Match live/reconnect transcripts and queue controls. Prefer offline fixtures. Live captures rarely, one at a time.
- Before refactors/behavior changes name kept contracts and retirements. Delete-First removes retired paths/tests and unproven regressions. Honor confirmations literally without retained state or unsolicited shims.
- README, [Cheatsheet](docs/CHEATSHEET.md), [Deploy](docs/DEPLOY.md) and scripts/ops/usage.ts cover install/problem-first troubleshooting only. Internals belong here, in architecture, subsystem READMEs or skills. Comment for agents on intent, trade-offs, quirks and invariants.
- Small reversible edits. Clean replaced references. Keep layout unless asked. Name UI trigger, reading location and reused primitive.
- Commit/push only on request. Imperative conventional commits, linear main (rebase + ff-only, cherry-pick or squash). Say merged/integrated without a target only if verified in main. Else name branch and state main lacks it.

## Task routing

Read matching `.agents/skills/<skill>/SKILL.md` and references first.

<!-- prettier-ignore -->
| Task | Skill / check |
|---|---|
| Select/run/retry tests | test, tiers below |
| Session/workspace/shared/client events or rendering | stream-debug, [flow](docs/ARCHITECTURE.md#a-turn-live-and-after-reconnect) |
| Frames/snapshots | capture-sdk, service/tests/{snap/PI-CAPTURE,corpus/README}.md |
| Models/presets/enabledModels/@openai/codex | add-model, service/src/config/presets.ts |
| webview | [UI Zen](docs/UI_ZEN.md), browser test:impact and visual preview for UI/interaction |
| Build/restart/deploy/rollback/status | deploy, scripts/ops/deploy.ts and service/src/server/deploy-control.ts |
| Cross-platform CI | verify-ci, .github/workflows/ci.yml |
| Nontrivial or event/WebSocket/persistence/session changes | review, independent read-only pass on frozen `/tmp/*.patch` before commit/handoff/finish_task |

## Development and test tiers

Run scripts directly. No wrappers/polling/manual splits. Iterate with check and test:impact. Docs/comments only need relevant checks. Run Fast and build after review before handoff.

<!-- prettier-ignore -->
| npm run | Scope |
|---|---|
| check | Format/lint/types/contracts |
| test:impact | -- --dry-run [base]. Only targeted plans execute |
| test:fast | Node/jsdom, 3–5 s (p99 ≤10 s) |
| test:slow -- tags | 90–180 s. Explicit tags only. All once for baseline/broad changes |
| test:ci | Linux/Windows ≤10 min/job, offline Pi on Linux |
| build | Webview then service into dist/ |

Fast + CI cover interrupt and one deterministic fault/recovery. Keep crash storms/leak stress in Slow. No full Slow in children/intermediate rounds. Report timings. Reuse passes, retest failures/changes only. Test deterministic observable behavior. Delete flakes without reproducible defects. Log mock replacements in service/tests/corpus/README.md.

Before main merge/live reload with OS/process/path/Git/storage/dependency/CI or core session/protocol risk run Linux + Windows `npm run verify:ci -- --ref <sha>` serially project-wide in owning session/worktree. Batch intermediate work. Honor and note explicit skip/defer immediately. Follow verify-ci for validity and BOX_NOT_FOUND.

Missing Chromium? Run `npx playwright install chromium` (--with-deps on Linux). Wait for lock PID or serialize via YAAT_TEST_MAX_WORKERS=1. For signing hangs prefix tests with `GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=commit.gpgsign GIT_CONFIG_VALUE_0=false`.
