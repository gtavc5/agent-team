# YAAT architecture

YAAT runs a project lead and its workers as separate conversations. A browser may disconnect at any point; the server, not the browser or a backend's raw log, owns the panel transcript.

## Boundaries and owners

Install from the root [package.json](../package.json). Only `service/` and `webview/` are npm workspaces. Vite builds `webview/index.html` and `webview/src/main.tsx` into the browser bundle first. Then `service/esbuild.mjs` builds the **CommonJS** server (`<checkout>/dist/server.js`), history and usage workers, and standalone CCPA proxy, and copies the Pi extensions that load outside the server process. Keep the root package CommonJS-compatible. `service/src/index.ts` selects offline doctor or server startup and the static asset root.

| Service source           | Owns                                                                                                                                                                                          |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `service/src/session/`   | `HostSession` boundary, Pi RPC and native Codex app-server adapters, queue/receipt signals, panel tool transports, and Pi provider integrations. Older direct backend sessions are read-only. |
| `service/src/quota/`     | Provider-independent quota schemas, reader registry, monitoring and reset validation.                                                                                                         |
| `service/src/workspace/` | Agent lifecycle, transcript aggregation, snapshots, archive/restore, message database and derived search index.                                                                               |
| `service/src/server/`    | HTTP, auth, WebSocket dispatch/projection, model discovery, doctor, process diagnostics and deployment admission.                                                                             |
| `service/src/project/`   | Lead/worker dispatch, roles, worktrees, objectives, notes, issues, report delivery and lead recovery.                                                                                         |
| `service/src/config/`    | TOML loading, runtime and pinned binary resolution, agent presets and native model routing.                                                                                                   |
| `service/src/repo/`      | Files, git status/diff, scanning, directory completion and editor integration.                                                                                                                |
| `service/src/push/`      | Attention cues, Web Push keys/subscriptions and encrypted delivery.                                                                                                                           |
| `service/src/storage/`   | Private instance and checkout layout and permissions, host tool roots, atomic persistence and opt-in local UI telemetry.                                                                      |
| `service/src/usage/`     | Usage ingestion, native session bindings, ledger, pricing, overview/records queries and per-session stats.                                                                                    |
| `service/src/acp-proxy/` | Loopback CCPA proxy for Antigravity ACP: upstream connection pool, rate-limit evidence, metrics and standalone CLI.                                                                           |

Service imports, including type-only dependencies, point down the following layers (lowest first).

`storage / quota → repo / config / acp-proxy → session → workspace → project / usage / push → server → entry points`

Peers in a layer are independent. Session owns the host handle, panel tool and lifecycle contracts. Workspace owns persisted workspace and transcript types, including the outage state consumed by project recovery. The unit DAG test also checks cycles inside each subsystem.

| Webview source           | Owns                                                                                                                                                           |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `webview/src/domain/`    | Client data contracts and stream-event helper exports.                                                                                                         |
| `webview/src/ui/`        | Shared UI primitives, browser integration, formatting and telemetry.                                                                                           |
| `webview/src/state/`     | React-free `WsTransport`, `ClientStore`, request trackers, `ServerClient`, `ServerProvider` selectors, stream reducers, dialog state and transcript retention. |
| `webview/src/chat/`      | Message rows, Markdown, diagrams, tool events and inline subagent traces.                                                                                      |
| `webview/src/viewport/`  | `useTranscriptReading` arbitrates reading anchors, jumps and tail-following. `useTranscriptWindow` owns mounted rows and spacer geometry.                      |
| `webview/src/composer/`  | `ComposerDraftStore` and `ChatComposer` own per-workspace draft revisions, receipt recovery, image uploads and the Stop control.                               |
| `webview/src/sidebar/`   | Workspace groups, worker folding, attention cues, quota, push preferences and debug feedback.                                                                  |
| `webview/src/panels/`    | Companion rail, agents, tasks, files/diffs, previews and session stats.                                                                                        |
| `webview/src/project/`   | Objectives board, dependency graph, issues and notes.                                                                                                          |
| `webview/src/workspace/` | Agent identities, model/effort selection, git bar, workspace and extension dialogs.                                                                            |
| `webview/src/usage/`     | Usage dashboard, overview charts and records.                                                                                                                  |
| `webview/src/shell/`     | Top-level pane hosts (`SidebarPane`, `WorkspaceView`, `WorkspaceModalsHost`) subscribing to fine-grained slices of `ServerClient`.                             |
| `webview/src/dev/`       | Debug snapshots, mock data and local replay tools.                                                                                                             |
| `webview/src/fonts/`     | Bundled Sarasa Mono SC font subsets and styles.                                                                                                                |

The eager CSS entry point, `webview/src/styles.css`, imports shared controls and
subsystem styles in cascade order. The Board and Usage keep view-specific CSS
in their lazy chunks and share eager rules with their loading surfaces.

| Cross-package or tooling source | Owns                                                                                                                                                                                                         |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `shared/`                       | Flat TypeScript contracts and host-message stream folding, shared across service and webview. No server startup or DOM.                                                                                      |
| `scripts/` — host               | Prerequisite setup, runtime pinning, service registration, startup and staged deployment.                                                                                                                    |
| `scripts/` — verification       | `scripts/run-tests.mjs` and `scripts/test-reporter.mjs` route tiers and rerun hints; browser harness, demo/corpus seeds, export and benchmarks support offline journeys.                                     |
| `scripts/` — protocol evidence  | `scripts/capture-sdk.ts` and Pi capture/scenario helpers record real protocol; `scripts/summarize-capture.ts` inspects it. `scripts/smoke-codex.ts` and `scripts/e2e-pi-acp.ts` exercise installed backends. |
| `scripts/` — assets             | `scripts/sarasa-font.ts` and `scripts/vscode-icons.ts` import fonts and icons.                                                                                                                               |

Run TypeScript tools with Node when their imports use explicit extensions and their types can be stripped. The benchmark, Demo seeder, capture and backend smoke tools still use `tsx`: they import service modules with extensionless paths or TypeScript parameter properties.

## A turn, live and after reconnect

1. `service/src/session/pi.ts` or `service/src/session/codex.ts` maps backend frames to session events behind `HostSession` (`service/src/session/handle.ts`). `Workspace` coordinates the agent lifecycle. `DeliveryQueue` (`service/src/workspace/delivery-queue.ts`) and `WorkspaceDispatcher` own input claims, the durable write fence and terminal cleanup for both idle sends and turn-boundary steers. A panel send receipt means admission, not proof the model read it. Manual sends while busy queue locally. An explicit `steer_queued` names one message and the active `steerTurnId`; its reservation, write claim and read receipt are separate boundaries. Explicit non-delivery releases the same row in place; uncertainty after a write does not permit automatic replay. Project deliveries retain their own steering and inbox policies. Antigravity ACP exposes Pi boundary steering with provider version 0.1.25 or later and claims only explicitly promoted user messages at that boundary. Ordinary queued deliveries wait for idle dispatch.
2. `service/src/workspace/stream-projection.ts` applies live transcript events. `TranscriptWire` sends live frames and history pages; `HistoryResidency` flushes pending writes before evicting an archive. `webview/src/state/serverClient.ts`, `webview/src/state/clientStore.ts` and `webview/src/state/stream.ts` apply live updates. `webview/src/shell/WorkspaceView.tsx` composes transcript rows with `useTranscriptReading`; it does not decide whether an incoming page restores a reading anchor or follows the tail.
3. A replacement socket gets `init` (workspace summaries, not all history). The client requests `open_workspace`; `workspace_messages` returns the authoritative page. The selected transcript and queue actions must converge with an uninterrupted client. Preserve draft and reading position; do not resend an uncertain input. A socket reconnect is not a backend process restart.

### One-off scheduled follow-ups

From the composer, `/schedule` creates a one-off follow-up. The composer-edge list shows pending and missed items; missed items also raise sidebar attention. An agent can opt in to the [workspace-scoped schedule tool](AGENT_SCHEDULE.md). Neither path creates a transcript row or CLI wake-up at scheduling time.

`service/src/workspace/schedule-store.ts` owns the private instance ledger and checks both the next deadline and a 30-second heartbeat. On an uninterrupted server, a due item waits for its target and ordinary queue to drain. A restart after the deadline, or a wall-clock gap over 90 seconds spanning the deadline or the wait, marks the item **Missed, not sent**. A browser reconnect does not affect this clock. Archive or deletion cancels unsent items; a pending schedule alone is not deploy activity.

At an idle dispatch boundary, the dispatcher durably claims the stable `triggerId` before writing the matching chat row or sending the prompt. The transcript receipt is persisted before it is mirrored in the ledger. An uncertain handoff never runs again automatically; turn completion is recorded separately from acceptance. `init` and `workspace_updated` project the same actionable schedule list.

`service/src/server/model-discovery.ts` owns the catalog shown to clients. A later Pi probe supersedes an earlier one; simultaneous Codex account rechecks share one result. The server projects changes into model choices, quota availability and Lead tools without changing a busy Lead’s prompt mid-turn.

## Project orchestration

`service/src/project/tools.ts` defines the role-scoped panel tools (the panel's MCP-style interface); `service/src/project/manager.ts` implements dispatch and report delivery. Native Codex calls dynamic tools on app-server RPC. In Pi, `service/src/session/pi-extension.ts` builds as a standalone child extension. It authenticates once to `service/src/session/panel-bridge.ts` on an ephemeral IPv4 loopback TCP port. One LF-delimited JSON connection carries versioned toolsets, tool calls, notifications and host requests in both directions. The host checks permissions at each call. Foreground child cards follow native tool events; background lifecycle events trigger status refreshes, and connected completions carry bounded child output. Both reach the same project operations; this is not a public MCP listener.

Blocking decisions use the same `ask_questions` tool in standalone, lead, and worker sessions. The session owns each request until the first answer, Cancel, Stop, or its 110-second deadline. Clients restore pending requests from the server and per-tab drafts from session storage. Codex Code Mode may yield while the call is pending, so instructions require waiting on the same cell. Threads created without this tool ask in plain text and end the turn.

A lead starts a worker in a repo or reusable worktree. An isolated worker sees only its own task/report tools. `service/src/project/store.ts` owns project records; objective/issue TOML and Markdown notes are editable on disk. `service/src/project/report-journal.ts` decides whether to enqueue a worker report, probe its native session, or leave it alone. An explicit rejection clears the write claim in the workspace row before the journal is updated: after a crash that row is evidence for requeue, while a missing native receipt alone is not. `service/src/project/lead-recovery.ts` uses the same evidence when selecting an outage batch; uncertain delivery does not authorize rerunning a worker's task.

## Runtime layout: distinguish the two roots

There are three filesystem boundaries. `service/src/storage/layout.ts` names YAAT-owned instance data and installed-checkout release control and enforces private permissions. `service/src/storage/host-paths.ts` locates external tools' host profiles; a managed Pi profile links selected resources, not the whole host profile. `service/src/repo/` and `service/src/project/paths.ts` handle user repository files and board references; a workspace repository is not an instance directory.

`<yaat-dir>` is `<cwd>/.yaat` for a direct Node launch, `~/.yaat` for the installed service, or exactly `AGENT_TEAM_BASE_DIR` when set. On Unix, directories are `0700` and private files `0600`. Back up private data before an upgrade. In particular, the transcript database in the cache and the native session logs are **not disposable**.

| Location                      | Contents                                                                                                                                                                                                                              |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `<yaat-dir>/config.toml`      | Sole YAAT configuration: login, server, projects, Pi, telemetry, executable pins and usage pricing.                                                                                                                                   |
| `<yaat-dir>/projects/<id>/`   | Project record, report inbox, objectives, issues and notes.                                                                                                                                                                           |
| `<yaat-dir>/state/`           | Usage and lifecycle ledgers and pending queues; opt-in telemetry database; Web Push signing key and subscriptions; uploaded chat images; managed Pi home.                                                                             |
| `<yaat-dir>/cache/`           | Workspace index, slash-command cache, workspace metadata, transcript database and derived search index.                                                                                                                               |
| `<yaat-dir>/logs/`            | Pi native session JSONL in `<yaat-dir>/logs/pi-sessions/<id>/`, diagnostic streams in `<yaat-dir>/logs/workspaces/<id>/`, proxy metrics and debug snapshots. launchd writes server stdout/stderr here; systemd uses the user journal. |
| `<yaat-dir>/run/deploy.sock`  | Ephemeral, owner-only Unix socket for installed-service cutover.                                                                                                                                                                      |
| `<installed-checkout>/.yaat/` | Immutable release generations, current/previous links, jobs and transaction journal under `<installed-checkout>/.yaat/releases/`, plus the checkout deploy lock. Independent of the instance directory.                               |

`scripts/migrate-layout.ts` plans and applies the offline instance-layout migration. The service launcher selects Node before reading runtime pins; the direct `scripts/migrate-layout.mjs` entry calls the same typed implementation.

### Staged deployment control loop

`scripts/yaat-service.sh` locates Node and hands off to `scripts/yaat-service.ts`, which schedules a detached controller under the OS service manager. `scripts/deploy-controller.ts` takes the checkout lock even when invoked directly through `scripts/deploy-controller.mjs`. It holds the same lock while verifying the target, staging and preflighting the candidate, and coordinating cutover with `service/src/server/deploy-control.ts` through `<yaat-dir>/run/deploy.sock`. Once idle, the server seals admission and confirms handoff. The controller journals the transaction and switches `<installed-checkout>/.yaat/releases/current`; `scripts/start-server.sh` resolves that generation once at startup. The controller verifies the new process and assets or restores and verifies the prior generation. See [cutover and recovery](DEPLOY.md#safe-deferred-deployment).

## Where to look first

| Task                                                | Entry files                                                                                                   | Guide or evidence                                                                                                                                                                         |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Missing/duplicate message, queue or reconnect drift | `service/src/workspace/workspace.ts`, `webview/src/state/serverClient.ts`, `webview/src/state/clientStore.ts` | [Stream debugging](../.agents/skills/stream-debug/SKILL.md), [capture and replay](../.agents/skills/capture-sdk/SKILL.md), [Pi recording provenance](../service/tests/snap/PI-CAPTURE.md) |
| Worker routing or missing report                    | `service/src/project/tools.ts`, `service/src/project/manager.ts`, `service/src/project/report-journal.ts`     | [Project behavior](../README.md#how-the-team-works)                                                                                                                                       |
| Missing model / failing startup                     | `service/src/config/presets.ts`, `service/src/server/doctor.ts`                                               | [Add or diagnose a model](../.agents/skills/add-model/SKILL.md), [deployment diagnostics](DEPLOY.md#diagnose-a-new-installation)                                                          |
| Usage, trace detail or notifications                | `service/src/usage/service.ts`, `shared/subagent-trace.ts`, `service/src/push/store.ts`                       | [Usage API](../service/src/usage/README.md), [subagent trace contract](SUBAGENT_TRACE.md), [native notifications](NOTIFICATIONS.md)                                                       |
| Layout or reading continuity                        | `webview/src/styles.css`, `webview/src/viewport/readingAnchor.ts`                                             | [UI Zen](UI_ZEN.md), [pilot corpus and journey ownership](../service/tests/corpus/README.md)                                                                                              |
| Install, update, recover or verify                  | `scripts/yaat-service.ts`, `scripts/deploy-controller.ts`, `scripts/run-tests.mjs`                            | [Operator cheatsheet](CHEATSHEET.md), [deployment manual](DEPLOY.md), [agent deployment rules](../.agents/skills/deploy/SKILL.md)                                                         |
| Start a contribution or review                      | [README](../README.md), [AGENTS.md](../AGENTS.md) (also imported by [Claude](../.claude/CLAUDE.md))           | [Independent review](../.agents/skills/review/SKILL.md), [CI workflow](../.github/workflows/ci.yml)                                                                                       |

The guides and skills above are the documentation index. Markdown under `service/tests/snap/codex/`, `service/tests/snap/pi/` and `webview/tests/fixtures/` is replay evidence or renderer input, not operating instructions.
