# Offline pilot corpus

`anon-pilot.jsonl` is one JSON record exported from a local YAAT cache and a sample of UI telemetry. It retains two active sessions, three archived worktrees, absent `attention.lastResult`, one cached reply with 35 events, and 32 actions dominated by `workspace.switch` and `chat.send`. The action rows do not identify the sessions, prompts, or replies, and are not backend frames. The stability pilot uses their switch frequency to choose a short repeated switch path, and the cache to restore archive/history structure. The Pi foreground-subagent tape supplies actual RPC input for the separate trace replay. The queue pilot drives the real browser and Hub with the recorded non-steerable Pi queue tape, holding replies until the user has acted.

To export a different slice, pass zero-based positions in `cache/index.json` under the instance directory and optionally `workspace-ordinal:message-seq` selectors for history rows:

```sh
node scripts/dev/export-anon-corpus.ts "$YAAT_BASE" new-slice.jsonl 0,2,3 3:5
```

The base directory contains `cache/` and `state/telemetry.db`. The exporter opens SQLite read-only and refuses to overwrite output. It selects the latest within-tab window of up to 32 raw rows that contains both a standalone workspace switch and a composer send attempt. A gap over 60 seconds breaks a window. If no window qualifies, the exporter exits without writing a file. It keeps field presence, nesting, array order, approved enums and structural numbers (including original timestamps), and UTF-16 string lengths. It assigns ordinal aliases to identities and unknown keys, masks freeform strings, and zeroes opaque numbers. Both the exporter and tests verify the serialized shape against an allowlist. The result is a structural fixture, not a session backup. Review the exact timing and other retained structure before sharing a new export; redaction does not erase activity patterns.

## Published journey slice

`anon-journey.jsonl` retains 31 approved actions in order (26 switches and 5 sends) and 11 row kinds from three locally cached session histories. It contains only public enum strings in two arrays. The strict schema accepts no timestamps, identifiers (including aliases), paths, free text, or other metadata. The exporter validates both the structural redaction and the narrower projection; `export-anon-corpus.test.ts` validates the committed output and injects disallowed keys, values and types. Export to a new file:

```sh
node scripts/dev/export-anon-corpus.ts --journey "$YAAT_BASE" new-journey.jsonl 0,1,2 0:1 0:2 0:3 0:4 0:5 1:1 1:2 1:3 2:1 2:2 2:3
```

The test assigns sandbox destinations to the leading switch burst and seeds generated message text from row kinds. There is no join between telemetry and sessions. The Pi tape supplies recorded stream and Stop frames, not the activity export; no native session file is opened by the exporter.

## Heavy transcript profile

Run `npm run bench:heavy -- --dry-run` to seed and validate the synthetic corpus without a build, server, or browser. Run `npm run --silent bench:heavy` with Playwright Chromium for the full benchmark. To profile one real workspace's full history read-only through the allowlist anonymizer into an isolated temporary instance (without requiring telemetry or committing fixtures), pass `--workspace <id> [--base-dir <yaat-dir>]` (optionally with `--dry-run`). It uses a scratch build and home, disables native provider startup, and blocks external browser requests. The default synthetic run does not read real session activity.

The JSON report records cold-open time, three light-to-heavy switch times, and Chromium heap and DOM samples. Times include Playwright navigation or click through the animation frame after the latest row mounts. The fixture uses aggregate cache counts, message sizes, event counts, and Markdown frequencies: 93 synthetic sessions, including two leads paged to 150 loaded rows each. Samples report loaded rows, mounted rows, and inactive payload bytes separately. JavaScript heap size is not total tab memory. Compare runs on the same host and Chromium build. Keep this manual benchmark outside the test tiers; those tiers cover reconnect, reading continuity, and diagram interactions.

## Tier ownership and mock equivalence

| Regression guard                                                                                                                    | Coverage and OS                                                                                                                                                                                                                                                                                                       |
| ----------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Send, stream, queued badge and dimming, targeted Remove, no dispatch of the cancelled prompt, and live/rehydrated transcript parity | `queue-journey.test.tsx` runs the production App, real loopback WebSocket, Hub, and workspace persistence against Pi's recorded `single-queue-order` tape. It runs browserless in Fast and in Linux + Windows CI. `journey-pilot-queue` keeps the real Chromium interactions and reload in Slow and both CI jobs.     |
| Switch sessions, resync a connected App, and deliberate Stop                                                                        | The browserless journey switches between seeded sessions, checks a new socket gets the pending page, remounts before and after settlement, and clicks Stop against `interrupt-abort`. Snap replays retain the original backend lifecycle checks.                                                                      |
| One nonzero exit and file-lock release                                                                                              | `crash-and-restore` checks Pi resume and no duplicate prompt; `deterministic-process-exit.test.ts` checks real child exit, SQLite rollback, and a new write. Both run in Fast and in Linux + Windows CI.                                                                                                              |
| Steered ownership, authoritative clears, and retained older pages                                                                   | The Fast queue journey switches workspaces, steers and reconnects. In Slow, App and browser journeys exercise quote jumps, older-page loading and reading continuity. The real-server history journey checks the ordered union after reconnect and restores an evicted transcript. Both CI jobs reuse these journeys. |
| Real pixels, theme contrast, retained state, and large archive/worktree loads                                                       | Slow runs browser geometry and local stability checks, both Chromium pilots, the full-stack Demo bounds and the offline browser journeys. Both CI jobs reuse these journeys and exercise OS-specific checks. Real Pi and the missing-Pi negative check run on Linux CI; orphan-shutdown stress stays local in Slow.   |

The same Slow checks run in Linux and Windows CI. The browser reader checks opening or dismissing output during a summary load. Demo and the large history journey cover copying and collapsing loaded output with keyboard focus restored. The queue and async-child pilots check which session controls become available while working, waiting for children, and idle. The trace pilot uses the Codex `tools` refusal in the session it switches to and Pi foreground subagents in the session it returns to. The theme journey uses the actual wallpaper picker. Browser controls are checked for stable reading and click targets, including after a long draft shrinks and on wide attachments. The image journey opens local files in Chromium and follows a worker report through source deletion. These checks own the user-visible outcomes regardless of component structure or design revision.

### Demo and journey coverage

`demo-browser.test.ts` runs `scripts/dev/bench-demo.ts` against the built bundle in Slow and Linux + Windows CI. Demo checks the full file path on the system clipboard after switching away and back. The shared copy control’s offline failure and fallback cases stay in `copy.test.tsx` for Slow and Linux/Windows CI. Demo, `reader.browser.test.tsx`, and `workbench.browser.test.tsx` cover ordinary file and board navigation, clipboard, keyboard interactions, and diagrams. The full-stack journeys keep the boundaries that component tests cannot observe:

- `journey-history.test.ts` checks the ordered persisted transcript across a tied cursor, reconnects at the reader's anchor, and reopens history evicted under the UTF-8 byte budget.
- `journey-board-projects.test.ts` reopens a note changed on disk and exercises archive actions against the service.
- `journey-panels-agents.test.ts` checks a real missing-file 404 and recovery, and blocks the bundle to verify both persisted themes before startup.
- `journey-markdown-images.test.ts` checks sandboxed image delivery through chat, repository and project notes routes; `telemetry-browser.test.ts` inspects the actual outbound payload and the stored summary.

Fast and Slow print elapsed time without budget alerts. Target Fast at 3–5 s typical and ≤10 s p99, and Slow at 90–180 s. The two CI jobs use a hard 10-minute ceiling including setup.

Regression checks during development: suppressing the Hub-to-browser `message_removed` frame left `Third prompt.` visible and the queue pilot failed at its removal assertion. Adding a 1 px right margin to the message column changed its measured width from 974 to 973 CSS pixels and failed the subagent pilot. Same-length middle swaps and duplicates failed the App client-history and real Chromium mounted-window assertions. Accepting a stale cursor failed the App resync assertion. The passing fixtures contain no fault injections.

The offline Pi question journey replays [an ACP tool invocation](../unit/fixtures/acp-panel-question.json) captured with pi-antigravity-acp-provider 0.1.23. The provider's deterministic ACP peer called `pi_ask_questions` through its HTTP MCP bridge with the standalone YAAT tool schema. The recording retains the provider, stop reason, tool name and arguments from the resulting Pi message. Aborting the parked call cleared the provider's pending tools and a subsequent prompt completed.
