# Offline pilot corpus

`anon-pilot.jsonl` is one JSON record exported from a local YAAT cache and a sample of UI telemetry. It retains two active sessions, three archived worktrees, absent `attention.lastResult`, one cached reply with 35 events, and 32 actions dominated by `workspace.switch` and `chat.send`. The action rows do not identify the sessions, prompts, or replies, and are not backend frames. `webview/tests/telemetry.test.ts` reads the cached messages. The Pi foreground-subagent tape supplies actual RPC input for the separate trace replay.

To export a different slice, pass zero-based positions in `cache/index.json` under the instance directory and optionally `workspace-ordinal:message-seq` selectors for history rows:

```sh
node scripts/dev/export-anon-corpus.ts "$YAAT_BASE" new-slice.jsonl 0,2,3 3:5
```

The base directory contains `cache/` and `state/telemetry.db`. The exporter opens SQLite read-only and refuses to overwrite output. It selects the latest within-tab window of up to 32 raw rows that contains both a standalone workspace switch and a composer send attempt. A gap over 60 seconds breaks a window. If no window qualifies, the exporter exits without writing a file. It keeps field presence, nesting, array order, approved enums and structural numbers (including original timestamps), and UTF-16 string lengths. It assigns ordinal aliases to identities and unknown keys, masks freeform strings, and zeroes opaque numbers. The exporter verifies the serialized shape against an allowlist. The result is a structural fixture, not a session backup. Review the exact timing and other retained structure before sharing a new export; redaction does not erase activity patterns.

For a narrower projection containing only approved actions and history row kinds, use `--journey`. The schema accepts no timestamps, identifiers (including aliases), paths, free text, or other metadata. There is no join between telemetry and sessions. The exporter does not open native session files.

```sh
node scripts/dev/export-anon-corpus.ts --journey "$YAAT_BASE" new-journey.jsonl 0,1,2 0:1 0:2 0:3 0:4 0:5 1:1 1:2 1:3 2:1 2:2 2:3
```

## Heavy transcript profile

Run `npm run bench:heavy -- --dry-run` to seed and validate the synthetic corpus without a build, server, or browser. Run `npm run --silent bench:heavy` with Playwright Chromium for the full benchmark. To profile one real workspace's full history read-only through the allowlist anonymizer into an isolated temporary instance (without requiring telemetry or committing fixtures), pass `--workspace <id> [--base-dir <yaat-dir>]` (optionally with `--dry-run`). It uses a scratch build and home, disables native provider startup, and blocks external browser requests. The default synthetic run does not read real session activity.

The JSON report records cold-open time, three light-to-heavy switch times, and Chromium heap and DOM samples. Times include Playwright navigation or click through the animation frame after the latest row mounts. The fixture uses aggregate cache counts, message sizes, event counts, and Markdown frequencies: 93 synthetic sessions, including two leads paged to 150 loaded rows each. Samples report loaded rows, mounted rows, and inactive payload bytes separately. JavaScript heap size is not total tab memory. Compare runs on the same host and Chromium build. Keep this manual benchmark outside the test tiers; those tiers cover reconnect, reading continuity, and diagram interactions.

## Replay boundaries

Follow the action to its user-visible result. A recorded click alone cannot establish success. Use the [test evidence policy](../../../.agents/skills/test/SKILL.md#evidence-for-regression-tests) for regressions and the [test selector](../../../scripts/dev/test-impact.mjs) for the current journey inventory.

- `queue-journey.test.tsx` uses recorded Codex tapes and the Hub to check a queued Lead message across Stop and global Fast admission across reconnect. The Fast queue recovery cases in `queue-cancel-restore.test.ts` use a temporary workspace index and SQLite history for each durable boundary. Making the metadata target a directory exercises a failed rename before a steer can be sent, then verifies recovery.
- `journey-pilot-subagent.test.ts` checks that a recorded foreground child result appears only once. `subagent-trace-recording.test.tsx` checks ownership of running Pi subagents after a status request. `server-history.test.ts` checks persisted history after a restart. `server.test.ts` covers tied page boundaries over WebSocket.
- `reader.browser.test.tsx` checks the live window, quote handoff, hidden source matches, image links and math layout. `sidebar.browser.test.tsx` checks where attention is displayed. `telemetry-browser.test.ts` distinguishes opening a chat file link from an explicit Files action.
- `deterministic-process-exit.test.ts` checks nonzero child exit and SQLite rollback. `pi-rpc.test.ts` guards termination. ACP fork and rebuild recordings guard resume and compaction. The Linux offline Pi journey checks real Pi admission.
- The offline Pi question journey replays [an ACP tool invocation](../unit/fixtures/acp-panel-question.json) captured with pi-antigravity-acp-provider 0.1.23. The provider's deterministic ACP peer called `pi_ask_questions` through its HTTP MCP bridge with the standalone YAAT tool schema. The recording retains the provider, stop reason and arguments from the resulting Pi message. Aborting the parked call cleared the provider's pending tools and a subsequent prompt completed.
- The Pi timing check in `session-context.test.ts` replays relative offsets and completion order from a recorded model step with two overlapping calls. Only the millisecond deltas are retained. Session keys, step IDs, message bodies, native duration, token counts and the jitter case are local test inputs. Lifecycle markers cannot establish transport delivery or prove that an unobserved fault never occurred.
- `journey-markdown-images.test.ts` owns sandboxed image routing, MIME types, downloads, keyboard-triggered SVG-to-PNG conversion and oversized copy. `copy.test.tsx` retains platform fallback and selection edge cases. `raw-viewer.browser.test.tsx` checks scoped and settled Copy, exact plain text, rail changes, focus and session switching.
- Actual Git worktrees, the Demo branch and dirty-state journey, and the authenticated server own repository visibility. HTTP routes exercise real files and loopback sockets. `server-projects.test.ts` verifies that deleting a project ends its worker shell. `web-push.test.ts` checks urgency, reply previews and Lead settlement without network delivery.
- UI build changes keep the stale-HTML loop guard and unattended reload marker. Fast liveness checks use tab storage and build selection directly, with Chromium covering interaction holds and the preview switcher in Slow, both in Linux and Windows CI.
