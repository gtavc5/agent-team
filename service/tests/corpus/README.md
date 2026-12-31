# Offline pilot corpus

`anon-pilot.jsonl` is one JSON record exported from a local YAAT cache and a sample of UI telemetry. It retains two active sessions, three archived worktrees, absent `attention.lastResult`, one cached reply with 35 events, and 32 actions dominated by `workspace.switch` and `chat.send`. The action rows do not identify the sessions, prompts, or replies, and are not backend frames. `webview/tests/telemetry.test.ts` reads the cached messages. The step reader uses a contiguous run of the cached reply’s events. The separate child trace replay uses Pi’s recorded asynchronous subagents and a recorded tool result.

To export a different slice, pass zero-based positions in `cache/index.json` under the instance directory and optionally `workspace-ordinal:message-seq` selectors for history rows:

```sh
node scripts/dev/export-anon-corpus.ts "$YAAT_BASE" new-slice.jsonl 0,2,3 3:5
```

The base directory contains `cache/` and `state/telemetry.db`. The exporter opens SQLite read-only, refuses to overwrite output, and exports the latest contiguous within-tab window (up to 32 rows, 60 s max gap) containing both a standalone workspace switch and a composer send attempt, verified against an allowlist (`scripts/dev/export-anon-corpus.ts`). Review timing and retained structure before sharing; redaction does not erase activity patterns.

For a narrower projection containing only approved actions and history row kinds, use `--journey`. The schema accepts no timestamps, identifiers (including aliases), paths, free text, or other metadata. There is no join between telemetry and sessions. The exporter does not open native session files.

```sh
node scripts/dev/export-anon-corpus.ts --journey "$YAAT_BASE" new-journey.jsonl 0,1,2 0:1 0:2 0:3 0:4 0:5 1:1 1:2 1:3 2:1 2:2 2:3
```

## Heavy transcript profile

Run `npm run bench:heavy -- --dry-run` to seed and validate the synthetic corpus without a build, server, or browser. Run `npm run --silent bench:heavy` with Playwright Chromium for the full benchmark. To profile one real workspace's full history read-only through the allowlist anonymizer into an isolated temporary instance (without requiring telemetry or committing fixtures), pass `--workspace <id> [--base-dir <yaat-dir>]` (optionally with `--dry-run`). It uses a scratch build and home, disables native provider startup, and blocks external browser requests. The default synthetic run does not read real session activity.

The JSON report records cold-open time, three light-to-heavy switch times, and Chromium heap and DOM samples. Times include Playwright navigation or click through the animation frame after the latest row mounts. The fixture uses aggregate cache counts, message sizes, event counts, and Markdown frequencies: 93 synthetic sessions, including two leads paged to 150 loaded rows each. Samples report loaded rows, mounted rows, and inactive payload bytes separately. JavaScript heap size is not total tab memory. Compare runs on the same host and Chromium build. Keep this manual benchmark outside the test tiers; those tiers cover reconnect, reading continuity, and diagram interactions.

## Browser recordings

The following inputs were recorded in headless Chromium on isolated loopback servers driven by Playwright. They describe scripted interactions with the built UI, not production telemetry. The journeys replay them against fresh files, Git worktrees and server responses. To refresh a slice, observe trusted DOM events while driving the journey, keep only stable controls or file names and the entered text, then replay the new inputs against the original assertions. Exclude generated paths and session IDs.

- [Board navigation](board-navigation.json) groups clicks, search input and Escape by the point at which [the journey](../e2e/journey-board-files.test.ts) checks the result. The permission error came from removing read access to the temporary notes directory. Replay serves only its recorded status and error on the first listing so Windows exercises the same failure. The other requests go to the server, including a real ambiguous suffix and a Git diff.
- [Image navigation](image-navigation.json) retains the selected image, folder and note labels. [The image journey](../e2e/journey-markdown-images.test.ts) checks URLs, decoded images, copied data and the original download. Serving the local HTML shell for one image is an injected routing fault.
- [Page loading](page-loading.json) keeps the opener, draft, keyboard and input method actions. [The loading journey](../e2e/journey-page-loading.test.ts) delays real modules and uses the server’s missing-asset response until Retry. The important result is recovery on one click, independent of browser preloading. The separate layout-effect test checks Tab before passive effects.

## Replay boundaries

Follow the action to its user-visible result. A recorded click alone cannot establish success. Replace a constructed case when the replay checks the same outcome at the same boundary. For a gap, prefer a normal user action or a single failure backed by an observed defect or an active contract. Use the [test evidence policy](../../../.agents/skills/test/SKILL.md#evidence-for-regression-tests) for regressions and the [test selector](../../../scripts/dev/test-impact.mjs) for the current journey inventory.

- The Codex `steer-interrupt` recording followed by a real context clear checks structured flags, fork eligibility and reconnect equality. `interrupt` checks retirement without command completion. `session-lifecycle` supplies actual tool answers, model switches, effort and usage. The nested ownership test rebinds parent IDs and models. A delayed command completion and a missing quota window are deliberate variations.
- Pi `basic-turn` supplies thinking and context, `extension-ui-dialog` supplies a confirmation and `tools-bash-edit` supplies the Bash timeout. Native search cards use recorded ACP updates serialized by Pi with a local search body. `panel-tools-roundtrip` drives note storage and a worker report reloaded from disk. Expiry, Stop and the offline Lead are local conditions.
- `compact-long-tool-turn-threshold.jsonl.gz` preserves the masked Pi branch through three threshold checks and Stop. The ACP replay resumes the retained tool chain at each threshold. After Stop it tests manual compaction followed by a background completion from `pi-subagents-async`. The completion is a separate recording. The replay uses the recorded ACP transport in place of a mock summarizer.
- `pi-compact-budget.jsonl` records offline Pi RPC output with the pre-fix hook on the same branch at #142, #144 and #146. The final overflow and manual operations were invoked offline at #146 to check that each stays visible. The incident itself had three threshold aborts followed by successful manual compaction after Stop.
- The Pi SDK appends `single-queue-order` and `interrupt-abort` messages to real session files. Usage tests exercise native identity, partial writes, forks and zero-token cancellation. The masked `compact-html-revisions` and `compact-tool-history` excerpts drive overflow recovery, pre-dispatch repair and rolling summaries with the offline ACP transport. No external summarizer runs.
- `queue-journey.test.tsx` uses recorded Codex tapes and the Hub to check a queued Lead message across Stop and global Fast admission across reconnect. The Fast queue recovery cases in `queue-cancel-restore.test.ts` use a temporary workspace index and SQLite history for each durable boundary. Making the metadata target a directory exercises a failed rename before a steer can be sent, then verifies recovery.
- `subagent-trace-recording.test.tsx` checks ownership of running Pi subagents after a status request. `server-history.test.ts` checks persisted history after a restart. `server.test.ts` covers tied page boundaries over WebSocket.
- `service/tests/e2e/telemetry-browser.test.ts` distinguishes opening a chat file link from an explicit Files action.
- `deterministic-process-exit.test.ts` checks nonzero child exit and SQLite rollback. `pi-rpc.test.ts` guards termination. ACP fork and rebuild recordings guard resume and compaction. The Linux offline Pi journey checks real Pi admission.
- The offline Pi question journey replays [an ACP tool invocation](../unit/fixtures/acp-panel-question.json) captured with pi-antigravity-acp-provider 0.1.23. The provider's deterministic ACP peer called `pi_ask_questions` through its HTTP MCP bridge with the standalone YAAT tool schema. The recording retains the provider, stop reason and arguments from the resulting Pi message. Aborting the parked call cleared the provider's pending tools and a subsequent prompt completed.
- `service/tests/e2e/journey-markdown-images.test.ts` owns sandboxed image routing, MIME types, downloads, keyboard-triggered SVG-to-PNG conversion and oversized copy. `copy.test.tsx` retains platform fallback and selection edge cases.
- `html-preview.test.ts` checks raw grant bytes, mode rotation and the embedded bridge's static nonce against real loopback HTTP. `multi-select.test.tsx` checks intent overlap and preview citations in the submitted selection context.
- Actual Git worktrees, the Demo branch and dirty-state journey, and the authenticated server own repository visibility. HTTP routes exercise real files and loopback sockets. `server-projects.test.ts` verifies that deleting a project ends its worker shell. `web-push.test.ts` checks urgency, reply previews and Lead settlement without network delivery.
- UI build changes keep the stale-HTML loop guard and unattended reload marker. Fast liveness checks use tab storage and build selection directly, with Chromium covering interaction holds and the preview switcher in Slow, both in Linux and Windows CI.
