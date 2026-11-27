import { readTracePage, type TraceTarget, type TraceWindow } from "../../../shared/subagent-trace";
import type { StreamEvent, SubAgentInfo } from "../state/useServer";

// Synthetic replay for reviewing every event-rendering path by eye.
// Triggered by the 🎬 button in the sidebar; plays a scripted conversation
// through the exact same dispatch pipeline as live server frames.

export const DEMO_WS_ID = "replay-demo";
export const LAYOUT_TURN_ID = "demo-layout-turn";

const AGENT = {
  id: "demo-agent",
  name: "Demo",
  model: "claude-fable-5",
  avatar: "🎬",
  color: "#a78bfa",
  isDefault: true,
};

type Frame = Record<string, unknown> & { delayAfterMs?: number };

const LONG_OUTPUT = Array.from(
  { length: 60 },
  (_, i) =>
    `${String(i + 1).padStart(3)}  drwxr-xr-x  src/module-${i}/index.ts  ${1000 + i * 37} bytes`,
).join("\n");

const MD_TORTURE = `## Markdown torture test

Paragraph with **bold**, *italic*, \`inline code\`, ~~strikethrough~~ and a [link](https://example.com).

### Lists
1. Ordered item
2. Nested:
   - bullet one
   - bullet two with \`code\`
     - deeper still

- [x] Task done
- [ ] Task pending

### Table

| Component | Status | Coverage |
|-----------|--------|---------:|
| session.ts | ✅ tested | 87% |
| task.ts | ✅ tested | 82% |
| App.tsx | 🚧 partial | 41% |

### Code

\`\`\`typescript
export function splitEvents(events: StreamEvent[]) {
  const regular = events.filter((e) => !isSubagentEvent(e));
  return { regular, subagents: merge(events) };
}
\`\`\`

> Blockquote: subagents render as standalone blocks now.

---

Horizontal rule above. 中文渲染测试：多智能体编排面板。`;

function textDeltas(messageId: string, text: string, chunk = 24): Frame[] {
  const frames: Frame[] = [];
  for (let i = 0; i < text.length; i += chunk) {
    frames.push(ev(messageId, { kind: "text_delta", content: text.slice(i, i + chunk) }));
  }
  return frames;
}

function ev(messageId: string, event: Record<string, unknown>): Frame {
  return { type: "stream_event", workspaceId: DEMO_WS_ID, messageId, event };
}

function subagentInner(
  messageId: string,
  parentTaskId: string,
  innerEvent: Record<string, unknown>,
): Frame {
  return ev(messageId, {
    kind: "subagent_progress",
    content: "",
    subagent: { taskId: parentTaskId, description: "", _innerEvent: innerEvent },
  });
}

function newMessage(message: Record<string, unknown>): Frame {
  return { type: "new_message", workspaceId: DEMO_WS_ID, message };
}

function userMessage(
  id: string,
  content: string,
  timestamp: number,
  extra?: Record<string, unknown>,
): Frame {
  return newMessage({
    id,
    kind: "user",
    agentId: null,
    content,
    timestamp,
    status: "done",
    ...extra,
  });
}

function agentMessage(id: string, timestamp: number, extra?: Record<string, unknown>): Frame {
  return newMessage({
    id,
    kind: "agent",
    agentId: AGENT.id,
    content: "",
    timestamp,
    status: "streaming",
    events: [],
    ...extra,
  });
}

function messageDone(
  messageId: string,
  content: string,
  status = "done",
  extra?: Record<string, unknown>,
): Frame {
  return { type: "message_done", workspaceId: DEMO_WS_ID, messageId, status, content, ...extra };
}

function activity(message: string | null): Frame {
  return { type: "agent_activity", workspaceId: DEMO_WS_ID, agentId: AGENT.id, activity: message };
}

function runStart(taskId: string, description: string, agentType: string, prompt?: string) {
  return {
    taskId,
    description,
    agentType,
    ...(prompt !== undefined && { prompt }),
    status: "running",
    events: [],
  };
}

function runDone(
  taskId: string,
  status: SubAgentInfo["status"],
  summary: string,
  usage?: SubAgentInfo["usage"],
) {
  return {
    kind: "subagent_done",
    content: "",
    subagent: { taskId, description: "", status, summary, ...(usage && { usage }) },
  };
}

export function buildFrames(): Frame[] {
  const frames: Frame[] = [];
  const now = Date.now();

  const resetWorkspace = (id: string, name: string, extra: Record<string, unknown>) =>
    frames.push(
      { type: "workspace_deleted", workspaceId: id },
      {
        type: "workspace_created",
        workspace: {
          id,
          name,
          project: "replay-demo",
          hostId: "local",
          cwd: "/demo",
          pr: null,
          agents: [],
          messages: [],
          messagesLoaded: true,
          ...extra,
        },
      },
    );
  resetWorkspace(DEMO_WS_ID, "🎬 Replay Demo", {
    git: { branch: "demo/render-review", dirty: 0, ahead: 0, behind: 0 },
    agents: [AGENT],
    createdAt: now,
  });
  // An archived sibling exercises the sidebar's Archived section.
  resetWorkspace(`${DEMO_WS_ID}-archived`, "old-experiment", {
    git: null,
    createdAt: now - 40 * 86_400_000,
    lastMessageAt: now - 30 * 86_400_000,
    archivedAt: now - 16 * 86_400_000,
  });

  frames.push(
    newMessage({
      id: "demo-sys-1",
      kind: "system",
      agentId: null,
      content: `🎬 **${AGENT.name}** joined the team`,
      timestamp: now,
      status: "done",
    }),
    userMessage(
      "demo-user-1",
      "@Demo 帮我全面检查一下这个仓库，需要的话开几个 subagent 并行搜索。",
      now,
    ),
  );

  // ---- Message 1: interleaved text/tools/subagents ----------------------
  const M1 = "demo-msg-1";
  const event = (kind: string, content: string, fields?: Record<string, unknown>) => ({
    kind,
    content,
    ...fields,
  });
  const emit = (kind: string, content: string, fields?: Record<string, unknown>) =>
    ev(M1, event(kind, content, fields));
  const inner = (taskId: string, ...events: Record<string, unknown>[]) =>
    events.map((item) => subagentInner(M1, taskId, item));
  const progress = (
    taskId: string,
    description: string,
    lastTool: string,
    content = "",
    usage?: SubAgentInfo["usage"],
  ) =>
    event("subagent_progress", content, {
      subagent: { taskId, description, status: "running", lastTool, ...(usage && { usage }) },
    });
  const finish = (...args: Parameters<typeof runDone>) => ev(M1, runDone(...args));
  const m1p1 = "I'll inspect the repo first, then fan out subagents for the heavy searching.\n\n";
  const m1p2 =
    "\n\nThe `Edit` above fixed a typo. Now let me delegate the broad searches — watch the five subagent states below (running / completed / failed / stopped / nested).\n\n";
  const m1p3 =
    "\n\nAll subagents have reported back. Summary:\n\n- `session.ts` translates SDK messages\n- `task.ts` aggregates them per message\n- rendering is verified by this very replay\n";

  frames.push(
    agentMessage(M1, now, { effort: "xhigh" }),
    emit(
      "thinking",
      "The user wants a full review. Plan: read entry points, fix the typo I spotted, then spawn parallel subagents for search coverage.",
      { contentOffset: 0 },
    ),
  );
  frames.push(...textDeltas(M1, m1p1));

  const off1 = m1p1.length;
  const toolUse = (
    toolUseId: string,
    content: string,
    contentOffset: number,
    toolInput?: StreamEvent["toolInput"],
  ) =>
    ev(M1, {
      kind: "tool_use",
      content,
      toolUseId,
      ...(toolInput && { toolInput }),
      contentOffset,
    });
  const toolResult = (toolUseId: string, content: string, isMarkdown?: true) =>
    ev(M1, { kind: "tool_result", content, toolUseId, ...(isMarkdown && { isMarkdown }) });
  frames.push(
    toolUse("t-read", "**Read** `service/src/index.ts`", off1),
    toolResult("t-read", "export class Server {\n  private workspaces = new Map()\n  ...\n}"),
    toolUse("t-edit", "**Edit** `service/src/task.ts`", off1, {
      tool: "Edit",
      file_path: "service/src/task.ts",
      old_string: "recieve",
      new_string: "receive",
    }),
    toolResult("t-edit", "The file has been updated successfully."),
    toolUse("t-bash", "**Bash** `find src -type f | xargs ls -la` (long output)", off1),
    toolResult("t-bash", LONG_OUTPUT),
  );

  frames.push(...textDeltas(M1, m1p2));
  const off2 = off1 + m1p2.length;
  const beginRun = (
    toolUseId: string,
    taskId: string,
    description: string,
    agentType: string,
    prompt?: string,
  ) =>
    ev(M1, {
      kind: "subagent_start",
      content: description,
      toolUseId,
      contentOffset: off2,
      subagent: runStart(taskId, description, agentType, prompt),
    });

  // Subagent #1: completes normally, with inner tool pairing + markdown summary.
  frames.push(
    beginRun(
      "t-sa1",
      "demo-sa-ok",
      "Search the syntax module",
      "Explore",
      "Read **src/syntax/** and report:\n1. module inventory\n2. mutation entry points\n\nCite `file:line`.",
    ),
    ...inner(
      "demo-sa-ok",
      event("thinking", "Starting with the dependency graph."),
      event("tool_use", "**Grep** `addEdge` in src/syntax/", { toolUseId: "sa1-t1" }),
      event("tool_result", "dependency_graph.cpp:88\nscanner.cpp:142", { toolUseId: "sa1-t1" }),
      event("text", "Found 2 mutation sites, verifying callers now."),
    ),
    ev(
      M1,
      progress("demo-sa-ok", "Search the syntax module", "Read", "reading dependency_graph.cpp", {
        totalTokens: 8200,
        toolUses: 4,
        durationMs: 12000,
      }),
    ),
    finish(
      "demo-sa-ok",
      "completed",
      "### Syntax module report\n\n- `dependency_graph.cpp:88` — forward edges built here\n- reverse edges are **batch-rebuilt**, not incremental\n\n| entry point | caller |\n|---|---|\n| addEdge | scanner.cpp:142 |",
      { totalTokens: 15400, toolUses: 7, durationMs: 21000 },
    ),
  );

  // Subagent #2: parent with a NESTED subagent inside.
  frames.push(
    beginRun(
      "t-sa2",
      "demo-sa-parent",
      "Deep audit with a helper agent",
      "general-purpose",
      "Audit the index module. Spawn an Explore helper if the surface is too large.",
    ),
    ...inner(
      "demo-sa-parent",
      event("tool_use", "**Read** `src/index/merged_index.cpp`", { toolUseId: "sa2-t1" }),
      event("tool_result", "bool need_update() { return impl != nullptr; }", {
        toolUseId: "sa2-t1",
      }),
      event("subagent_start", "", {
        subagent: runStart("demo-sa-nested", "helper: map include_graph", "Explore"),
      }),
      progress("demo-sa-nested", "helper: map include_graph", "Grep"),
      runDone(
        "demo-sa-nested",
        "completed",
        "include_graph maps fid → path_id; PCH files are absent from files().",
        { totalTokens: 4100, toolUses: 3, durationMs: 8000 },
      ),
      event("text", "Helper confirmed the include_graph gap; folding into my report."),
    ),
    finish(
      "demo-sa-parent",
      "completed",
      "Audit done. One nested helper used — its block should render *inside* this one.",
      { totalTokens: 22000, toolUses: 9, durationMs: 30000 },
    ),
  );

  // Subagent #3: fails.
  frames.push(
    beginRun("t-sa3", "demo-sa-fail", "Run the flaky benchmark", "claude"),
    ...inner(
      "demo-sa-fail",
      event("tool_use", "**Bash** `./bench --strict`", { toolUseId: "sa3-t1" }),
      event("tool_result", "Segmentation fault (core dumped)", { toolUseId: "sa3-t1" }),
    ),
    finish(
      "demo-sa-fail",
      "failed",
      "Benchmark crashed with SIGSEGV — needs a debug build to diagnose.",
      { totalTokens: 3000, toolUses: 1, durationMs: 5000 },
    ),
  );

  // Subagent #4: stopped by the user (what the Cancel button produces).
  frames.push(
    beginRun("t-sa4", "demo-sa-stop", "Exhaustive license scan", "Explore"),
    finish("demo-sa-stop", "stopped", "Stopped by user before completion.", {
      totalTokens: 900,
      toolUses: 1,
      durationMs: 2000,
    }),
  );

  // Subagent #5: still running at the end (shows spinner + Cancel button).
  frames.push(
    beginRun(
      "t-sa5",
      "demo-sa-run",
      "Watch CI for regressions",
      "general-purpose",
      "Poll CI until the pipeline settles.",
    ),
    ...inner("demo-sa-run", event("tool_use", "**Bash** `gh run watch`", { toolUseId: "sa5-t1" })),
    ev(
      M1,
      progress("demo-sa-run", "Watch CI for regressions", "Bash", "watching CI", {
        totalTokens: 1200,
        toolUses: 1,
        durationMs: 9000,
      }),
    ),
  );

  // Markdown-rendered Task tool_result + error + compact events.
  frames.push(
    toolUse("t-agent", "**Agent** consolidated report", off2),
    toolResult(
      "t-agent",
      "## Consolidated findings\n\n1. reverse edges rebuilt in bulk\n2. `need_update()` conflates dirty & loaded\n\n**Verdict:** ship it.",
      true,
    ),
    emit(
      "error",
      "[Claude error] transient 529 — retried automatically (rendering check for error events)",
    ),
    emit("compact", "Context compacted (auto): 145000 → 60000 tokens, 8.2s"),
    emit("notice", "Permission denied for Bash (rule): `rm -rf` is blocked by settings", {
      level: "warning",
    }),
    emit(
      "tool_use",
      "**ScheduleWakeup** in 8m — watching CI\n\n> check the CI run and fix anything red",
      { toolName: "ScheduleWakeup", toolUseId: "t-wake" },
    ),
    emit("notice", "check the CI run and fix anything red", { level: "wakeup" }),
    emit("retry", "API retry 1/10 in 2s — HTTP 529 (overloaded)", { level: "warning" }),
    emit("retry", "API retry 2/10 in 5s — HTTP 529 (overloaded)", { level: "warning" }),
    emit("notice", "**Plan**\n- [x] read entry points\n- [ ] fan out subagents\n- [ ] summarize", {
      level: "info",
    }),
  );
  frames.push(
    activity("Bash · 42s"),
    ...textDeltas(M1, m1p3),
    activity(null),
    messageDone(M1, m1p1 + m1p2 + m1p3, "done", {
      context: { tokens: 152_000, window: 200_000 },
    }),
  );

  // ---- Message 2: quoted user message + markdown torture reply ----------
  const M2 = "demo-msg-2";
  frames.push(
    userMessage("demo-user-2", "整理成一份格式丰富的报告让我检查 markdown 渲染。", now + 60_000, {
      forwardRef: {
        messageId: M1,
        fromAgent: "Demo",
        fromAvatar: "🎬",
        preview: "All subagents have reported back. Summary: session.ts translates SDK messages...",
      },
    }),
    agentMessage(M2, now + 61_000),
    ...textDeltas(M2, MD_TORTURE, 48),
    messageDone(M2, MD_TORTURE),
  );

  // ---- Message 3: error-status message -----------------------------------
  const M3 = "demo-msg-3";
  const attempt = "Attempting one more call...";
  const error = "[Claude error] session expired — message ends in the error state";
  frames.push(
    agentMessage(M3, now + 120_000),
    ...textDeltas(M3, attempt),
    ev(M3, { kind: "error", content: error }),
    messageDone(M3, `${attempt}\n\n${error}`, "error"),
  );

  appendLayoutTurn(frames, now);
  return frames;
}

function appendLayoutTurn(frames: Frame[], now: number) {
  const messageId = LAYOUT_TURN_ID;
  const firstText = "I'll cross-check the layout tests and their fixtures.";
  const lastText = "\n\nThe fixtures cover the waiting, thinking, and tool phases.";
  let at = frames.reduce((time, frame) => time + frameDelay(frame), now);
  const push = (frame: Frame, delayAfterMs?: number) => {
    frames.push(delayAfterMs == null ? frame : { ...frame, delayAfterMs });
    at += delayAfterMs ?? frameDelay(frame);
  };
  const event = (event: Record<string, unknown>, delayAfterMs?: number) =>
    push(ev(messageId, event), delayAfterMs);
  const text = (content: string) => event({ kind: "text_delta", content, waitingSince: at });
  const toolUse = (toolName: string, toolUseId: string, content: string, delay?: number) => {
    const startedAt = at;
    event(
      {
        kind: "tool_use",
        toolName,
        toolUseId,
        content,
        startedAt,
        contentOffset: firstText.length,
        waitingSince: null,
      },
      delay,
    );
    return (content: string, gap?: number) =>
      event(
        { kind: "tool_result", toolUseId, content, durationMs: at - startedAt, waitingSince: at },
        gap,
      );
  };

  push(
    userMessage(
      `${messageId}-prompt`,
      "Cross-check the layout tests against the replay fixtures.",
      now + 180_000,
    ),
  );
  push(agentMessage(messageId, now + 181_000, { waitingSince: at }));
  text(firstText);

  const tools = [
    ["Read", "Read the layout test"],
    ["Grep", "Find the geometry assertions"],
    ["Bash", "List the replay fixtures"],
    ["mcp__project_index__find_test_coverage_for_changed_components", "Look up test coverage"],
  ];
  for (const [i, [toolName, content]] of tools.entries()) {
    toolUse(
      toolName,
      `layout-tool-${i}`,
      content,
    )("Found.", i === tools.length - 1 ? 6_500 : undefined);
  }

  // Wire form of Pi's thinking_start and thinking_end, including the silent interval.
  const startedAt = at;
  const reasoning = "The geometry should stay the same until new visible content arrives.";
  event({ kind: "thinking_delta", startedAt, content: "", waitingSince: null }, 6_000);
  event({ kind: "thinking_delta", startedAt, content: reasoning, waitingSince: null }, 800);
  const durationMs = at - startedAt;
  event(
    { kind: "thinking_delta", content: "", durationMs, waitingSince: at, thinkingFollows: true },
    0,
  );
  event({
    kind: "thinking",
    content: reasoning,
    durationMs,
    contentOffset: firstText.length,
    waitingSince: at,
  });

  const verifyResult = toolUse("RunTests", "layout-verify", "Check the layout tests", 3_500);
  push(activity("Checking layout · 3s"), 1_500);
  verifyResult("Passed.");
  push(activity(null));
  text(lastText);
  push(messageDone(messageId, firstText + lastText));
}

export interface DemoReplayStats {
  runId: number;
  done: boolean;
  totalFrames: number;
  dispatchedFrames: number;
  durationMs: number;
  framesPerSec: number;
  p50CommitMs: number;
  p95CommitMs: number;
  maxCommitMs: number;
  commitSamplesMs: number[];
}

declare global {
  interface Window {
    __yaatDemoReplay?: DemoReplayStats;
  }
}

let activeReplayRun = 0;

function replayPacing(): { mode: "raf" } | { mode: "delay"; speed: number } {
  const search = typeof window !== "undefined" ? window.location?.search : "";
  if (!search) return { mode: "delay", speed: 1 };
  const params = new URLSearchParams(search);
  if (params.get("demoPace") === "raf") return { mode: "raf" };
  const rawSpeed = params.get("demoSpeed");
  if (rawSpeed != null && rawSpeed.trim() !== "") {
    const parsed = Number(rawSpeed);
    if (Number.isFinite(parsed) && parsed >= 0) return { mode: "delay", speed: parsed };
  }
  return { mode: "delay", speed: 1 };
}

function nextFrameCommit(): Promise<void> {
  if (typeof requestAnimationFrame === "function") {
    return new Promise((resolve) => requestAnimationFrame(() => resolve()));
  }
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

// Frame pacing: fast for deltas, slower for structural frames so the eye can
// follow tool pairing and subagent state transitions.
export function frameDelay(frame: Frame): number {
  if (frame.delayAfterMs != null) return frame.delayAfterMs;
  if (frame.type !== "stream_event") return 250;
  const kind = (frame.event as Record<string, unknown>).kind as string;
  if (kind === "text_delta" || kind === "thinking_delta") return 18;
  if (kind === "subagent_start" || kind === "subagent_done") return 550;
  return 220;
}

export async function startDemoReplay(
  dispatch: (msg: Record<string, unknown>) => void,
): Promise<void> {
  const runId = ++activeReplayRun;
  const frames = buildFrames();
  demoTraces.clear();
  const pacing = replayPacing();
  const commitSamplesMs: number[] = [];
  const startedAt = performance.now();
  performance.mark?.("yaat:demo-replay:start");

  const publish = (done: boolean) => {
    const durationMs = Math.max(0.01, performance.now() - startedAt);
    const sorted = [...commitSamplesMs].sort((a, b) => a - b);
    const stats: DemoReplayStats = {
      runId,
      done,
      totalFrames: frames.length,
      dispatchedFrames: commitSamplesMs.length,
      durationMs,
      framesPerSec: (commitSamplesMs.length / durationMs) * 1000,
      p50CommitMs: percentile(sorted, 50),
      p95CommitMs: percentile(sorted, 95),
      maxCommitMs: sorted[sorted.length - 1] ?? 0,
      commitSamplesMs,
    };
    if (typeof window !== "undefined") window.__yaatDemoReplay = stats;
  };

  publish(false);
  for (const frame of frames) {
    if (runId !== activeReplayRun) return;
    const { delayAfterMs: _delay, ...wire } = frame;
    const frameStart = performance.now();
    dispatch(projectDemoTrace(wire));
    if (pacing.mode === "raf") {
      await nextFrameCommit();
      commitSamplesMs.push(performance.now() - frameStart);
    } else {
      const baseDelay = frameDelay(frame);
      const delay = pacing.speed === 0 ? 0 : Math.round(baseDelay / pacing.speed);
      if (delay > 0) {
        commitSamplesMs.push(performance.now() - frameStart);
        await new Promise((r) => setTimeout(r, delay));
      } else {
        await nextFrameCommit();
        commitSamplesMs.push(performance.now() - frameStart);
      }
    }
    if (runId !== activeReplayRun) return;
    publish(false);
  }
  performance.mark?.("yaat:demo-replay:end");
  try {
    performance.measure?.("yaat:demo-replay", "yaat:demo-replay:start", "yaat:demo-replay:end");
  } catch {
    // Marks may have been cleared externally.
  }
  publish(true);
  console.log("[replay-demo] finished");
}

type DemoEvent = Omit<StreamEvent, "subagent"> & { subagent?: DemoRun };
type DemoRun = SubAgentInfo & { prompt?: string; events?: DemoEvent[]; _innerEvent?: DemoEvent };
const demoTraces = new Map<string, DemoEvent[]>();

function recordDemoEvent(events: DemoEvent[], event: DemoEvent): DemoRun | undefined {
  const update = event.subagent;
  const start =
    update &&
    events.find((e) => e.kind === "subagent_start" && e.subagent?.taskId === update.taskId)
      ?.subagent;
  if (start && update._innerEvent) {
    recordDemoEvent((start.events ??= []), update._innerEvent);
    start.transcriptRevision = (start.transcriptRevision ?? 0) + 1;
    start.eventCount = start.events.length;
    const tool = /^\*\*([^*]+)\*\*/.exec(update._innerEvent.content)?.[1];
    if (update._innerEvent.kind === "tool_use" && tool) start.lastTool = tool;
  } else if (start && update && event.kind === "subagent_done") {
    start.status = update.status;
    start.summary = update.summary;
    start.usage = update.usage;
    start.transcriptRevision = (start.transcriptRevision ?? 0) + 1;
  } else if (start && update) {
    if (update.lastTool) start.lastTool = update.lastTool;
  } else if (event.kind === "tool_result" && event.toolUseId) {
    const tool = events.find((e) => e.toolUseId === event.toolUseId);
    if (tool) {
      tool.toolResult = event.content;
      tool.toolResultIsMarkdown = event.isMarkdown;
      tool.toolResultIsError = event.isError;
      tool.durationMs = event.durationMs;
    } else events.push(event);
  } else events.push(structuredClone(event));
  return start;
}

function projectDemoTrace(wire: Frame): Frame {
  if (wire.type !== "stream_event") return wire;
  const event = wire.event as DemoEvent;
  if (!event.subagent) return wire;
  const { _innerEvent, events: _events, prompt: _prompt, ...summary } = event.subagent;
  const id = wire.messageId as string;
  let trace = demoTraces.get(id);
  if (!trace) demoTraces.set(id, (trace = []));
  const start = recordDemoEvent(trace, event);
  return {
    ...wire,
    event: {
      ...event,
      content: "",
      kind: _innerEvent ? "subagent_enrichment" : event.kind,
      subagent: {
        ...summary,
        eventCount: start?.events?.length,
        transcriptRevision: start?.transcriptRevision,
        lastTool: start?.lastTool ?? summary.lastTool,
        summary: summary.summary?.slice(0, 200).split("\n", 1)[0],
      },
    },
  };
}

export function demoTracePage(id: number, target: TraceTarget, window: TraceWindow) {
  return readTracePage(id, demoTraces.get(target.messageId), target.taskId, window);
}

// The demo has no real server task behind it, so Cancel is emulated locally:
// emit the same subagent_done(stopped) frame a real stopTask would produce.
export function cancelDemoSubagent(
  dispatch: (msg: Record<string, unknown>) => void,
  taskId: string,
): void {
  dispatch(
    projectDemoTrace(
      ev(
        "demo-msg-1",
        runDone(
          taskId,
          "stopped",
          "Stopped by user (demo — a real run would call `Query.stopTask`).",
        ),
      ),
    ),
  );
}
