---
name: stream-debug
description: Debug Pi and Codex event projection, transcript rendering, compaction, usage-limit recovery, queue transitions, and live-vs-reconnect equivalence. Read before editing service/src/session/{pi,codex}.ts, service/src/workspace/, shared/, or webview/src/{state,chat}/, or when investigating streaming or rendering bugs.
---

# Stream debugging

Trace the full path end to end: `session -> workspace -> WebSocket -> client state -> renderer` ([live and reconnect pipeline](../../../docs/ARCHITECTURE.md#a-turn-live-and-after-reconnect)). A live connected browser and a fresh snapshot or reopen must render the same transcript, folds, and queue affordances. Fix server projection first, then align client aggregation (`webview/src/state/stream.ts`) — never fork the logic.

Start from recorded fixtures in `service/tests/snap/{pi,codex}`: read `.snap.md` alongside `npm run summarize -- <file.jsonl>`. If no recording matches, capture or extract one via the capture-sdk skill rather than guessing.

## Evidence boundaries

- **Codex turns, steers, and late output:** `turn/steer` admits a steer, but only the later `userMessage` carrying its `clientId` proves the model read it; unread steers return to the queue after interrupt or capacity failure. Interrupted commands keep running — late output and `item/completed` can arrive during a later turn under the old item ID (`codex/steer-interrupt`, `codex/steer-late-command`), so never attribute an old item to a new turn.
- **Pi delivery fence and `outcome_unknown`:** `prompt` acknowledgement, actual read, and `agent_settled` are separate boundaries. Pi may handle input before a durable conversation entry exists, and user-message persistence alone does not prove provider delivery. After an uncertain write past the write fence, only positive session proof or explicit rejection settles delivery; absence alone persists `outcome_unknown` and never auto-replays across reconnect or restart (`pi/crash-and-restore`, [project-v2.test.ts](../../../service/tests/unit/project-v2.test.ts)).
- **Pi usage limits, dual pools, and ACP isolation:**
  - A failed assistant message plus a future structured reset authorizes recovery only at `agent_settled`.
  - **ACP:** Requires a primary-model-matched `streamGenerateContent` HTTP 429 admitted during that turn (`service/src/acp-proxy/limit-evidence.ts`); group-only quota summaries (`fetchAvailableModels`, `retrieveUserQuotaSummary`) may steer pre-dispatch pool selection but never authorize replaying an active turn. On `stopReason === "stop"` without tool calls, `PiSession.settle()` awaits `provider.draining` so swallowed HTTP 200 rejections or interrupted streams trigger process isolation (replay allowed only before any tool call runs). Unconfirmed shutdowns enter `isolationHold` (`service/src/session/pi.ts`, `service/src/session/acp/process-exit.ts`): `tracked` polls `checkExited()` with backoff (250 ms → 5 s) and emits `isolation_cleared` once the captured OS process tree exits (or transitions to `unverified` on `acpUnverified`); `unverified` blocks unattended dispatch until an explicit user action calls `releaseUnverifiedIsolation()`.
  - **Google AI Ultra & Gemini pools:** `pi-ultra-limit.ts` separates `unavailable` from `allowance` (30m `ultra_cooldown` fallback when no reset is given); `planTurnLimit()` can fail over shared Gemini slugs without changing session permissions.
  - **Refusal replay rule:** Keep refusal text visible; replay the original input only before substantive output (stripping only the exact trailing refusal span when checking progress), otherwise let a queued input or one continuation resume after reset. Test offline via `pi-extension-contract`, `ccpa-proxy`, `pi-session`, `gemini-workspace-routing`, `gemini-pools`, and `server-projects`.
- **Compaction and pre-dispatch replay guard:**
  - Pi's `compact` RPC is not a prompt (`compaction_end` can happen outside a turn; its token estimates are not usage or delivery receipts; Pi appends a compaction entry without rewriting history). ACP compaction is provider-owned (`service/src/acp-provider/`); ACP usage shifts never prove Pi compaction.
  - Non-ACP Pi compaction runs via `pi-compact-low.ts` at low reasoning effort, returns `{ cancel: true }` on failure (avoiding full-effort retry), and chunks oversized histories sequentially into one final native checkpoint.
  - **Cross-provider / smaller-window guard (`phase: "precompacting"`):** `PiSession.precompactReplay()` checks stateless Pi replay and ACP rebuilds before `onBeforeWrite`. Pi calls this compact RPC manual too. Only a fenced explicit user command may degrade. Check verified original references, the projected work section, the rendered system sections and continuation headroom together. While `precompacting`, turn frames are ignored and `interrupt()` stops the process cleanly without settling a turn — a failed, aborted, or still-over-budget pre-compact must **never** write or emit the pending prompt.
- **Subagents and paired `js workflow` folding:**
  - A native Codex thread can take more work after completion (`codex/tools`). Keep active interactions on one card. After completion, give the next run its own task ID and trace. Active runs keep the session waiting between turns. Child commands belong to their run (`codex/session-lifecycle`), so only root commands can independently hold deployment after a successful turn.
  - Foreground Pi tools and detached async runs differ even when both emit progress (`pi/pi-subagents-{foreground,foreground-error,async,busy}`); a card or banner never proves the main turn ended. `pi-subagents` converts logical foreground errors (`isError: true`, including timeouts) into a thrown error at the tool boundary (`finalizeToolResult`), so `tool_execution_end` arrives with `details: {}` — `PiSubagents` must settle remaining live non-cancellable foreground cards bound to that `callId` from the tool outcome, and `PiSession.settle()` closes any surviving foreground cards via `endForeground()`. Vanished async subagents reconcile on restart.
  - Paired ` ```js workflow ` fences immediately before `subagent_workflow` (without `script`/`file`/`name`) or legacy `subagent({ workflow: true })` (`shared/reply-workflow.ts`) fold into that tool step and strip from prose and Aside quotes. Streaming (hiding an unclosed trailing workflow fence as pending) and summary reload (`summary.ts` stamping `replyWorkflow: true` after stripping tool args) must fold identically (`webview/src/chat/messageSegments.ts`).
- **Queue, Stop, and reconnect parity:** `send_receipt` confirms Hub admission, not model receipt. Manual Stop cancels only the active turn and preserves queued Lead messages. Authoritative clears (`queuedFor: null`, `steering: false`) and summary-reload hydration (`wantedDetails`) must match a fresh page; never infer send outcomes from a new WebSocket's request IDs.

## Verification

Run the matching fixture and Fast snap suites when changing projection:

```bash
npm run test:fast -w service -- tests/snap/snap.test.ts tests/snap/broadcast.test.ts tests/snap/lifecycle.test.ts
```

When recordings or usage ownership change, also run `npm test -w service -- tests/snap/sentinel.test.ts tests/snap/usage-observation.test.ts` (Slow/unit tier). For rendering or reconnect issues, add a `webview/tests/` regression proving the same visible card, fold, banner, or queue action live and after reconnect. Never paper over a diverging projection by regenerating `.snap.md`.
