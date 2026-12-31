import * as fs from "node:fs";
import * as path from "node:path";
import { expect, it, vi } from "vitest";
import { PiSession } from "../../src/session/pi";
import type { StreamEvent } from "../../src/session/types";
import { LocalHost } from "../../src/session/host";
import { saveWorkspace, saveIndex, closeHistory, historyOf } from "../../src/workspace/state";
import { summarizeEvent } from "../../src/workspace/summary";
import { connectClient, startSeededServer } from "./helpers/seeded-server";
import { readRecording, recordingPath, replay } from "../snap/harness";
import tools from "../snap/pi/tools-bash-edit";
import { workspaceCallbacks } from "./helpers/workspace-fixture";
import type { Message } from "../../src/workspace/types";
import { Workspace, type WorkspaceCallbacks } from "../../src/workspace/workspace";
import { piFrame, piFrames, piReply } from "../snap/pi-wire";
import {
  capturedUserEnd,
  piSessionTestFiles,
  stubLocalRegistry,
} from "./helpers/pi-test-scenarios";
import { piHarness } from "./helpers/pi-session-harness";
const files = piSessionTestFiles("pi-workspace-");

it("tracks context usage as Pi completes each recorded tool step", async () => {
  const tape = readRecording(recordingPath("pi", "tools-bash-edit"));
  const live: unknown[] = [];
  const { messages } = await replay("pi", tape, tools, {
    ...workspaceCallbacks,
    onAgentUpdated: (_, agent) => live.push(agent.context),
  });
  for (const tokens of [1337, 1464, 1556])
    expect(live).toContainEqual({ tokens, window: 272_000, estimated: true });
  expect(messages.at(-1)?.context).toEqual({ tokens: 1556, window: 272_000, estimated: true });
});

function makeWorkspace(pi: PiSession, callbacks: Partial<WorkspaceCallbacks> = {}) {
  const registry = stubLocalRegistry("local", {
    createSession: () => pi,
    restoreSession: (_id, state) => PiSession.fromState(state),
  });
  const ws = new Workspace("ws", "Lead", "proj", "local", files.tempDir(), registry, {
    ...workspaceCallbacks,
    ...callbacks,
  });
  const agent = ws.addAgent("A", "mock/test", "", "", { backend: "pi" });
  return { ws, agent };
}

it("uses only the current Pi recipient's authored submission before and after delivery", async () => {
  const h = piHarness(files);
  const submitted: string[] = [];
  const { ws, agent } = makeWorkspace(h.session, {
    onUserSubmission: ({ text }) => submitted.push(text),
  });
  const collab = piFrames("pi-journey-collaboration");
  const frames = collab.slice(0, collab.findIndex((f) => f.type === "agent_settled") + 1);
  const user = frames.find((f) => f.type === "message_end" && f.message?.role === "user")!;
  const [{ text }] = user.message!.content as { text: string }[];
  const authored = { text: text.slice(-8), timeZone: "UTC" };
  await ws.sendMessage(
    text,
    agent.id,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    authored,
  );
  const query = () => ws.memoryQuery(agent.id);
  expect(query()?.recentTurns).toEqual([authored.text]);
  expect(submitted).toEqual([]);
  for (const frame of frames) if (frame.type !== "response") h.emit(frame);
  expect(submitted).toEqual([authored.text]);
  expect(query()?.recentTurns).toEqual(submitted);
  expect(ws.clearContext(agent.id)).toBe(true);
  expect(query()).toBeUndefined();
});

function report(ws: Workspace, agentId: string, text: string) {
  const envelope = { inputId: "input", text, reportId: "r1" };
  const worker = { workspaceId: "worker", name: "Worker", role: "worker" } as const;
  return ws.ensureReportQueued(envelope.inputId, agentId, envelope, worker, text);
}

// Pi append times pace the replay. They cannot establish RPC start times.
it("drains queued reports once without recycling Pi during preflight", async () => {
  // [milliseconds from first persisted report, final line UTF-16 length, multi-byte characters].
  const attempts = [
    [0, 307, 0],
    [439511, 345, 0],
    [498434, 1390, 0],
    [532053, 170, 0],
    [564048, 191, 0],
    [594944, 172, 0],
    [625754, 989, 8],
  ] as const;
  const [start, end] = fs
    .readFileSync(path.join(__dirname, "fixtures/pi-compact-overflow.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { type: string })
    .filter((frame) => frame.type.startsWith("compaction_"));
  const h = piHarness(files, { holdPromptReply: true });
  const { ws, agent } = makeWorkspace(h.session);
  await h.session.ensureStarted();
  const client = h.clients[0];
  const prompts = () => client.wire.filter((f) => f.type === "prompt");
  const rows: Message[] = [];
  vi.useFakeTimers();
  try {
    let previous = 0;
    for (const [offset, length, wide] of attempts) {
      await vi.advanceTimersByTimeAsync(offset - previous);
      previous = offset;
      const id = String(rows.length + 1).padStart(36, "0");
      const text = [
        `[agent-team:report:${id}]`,
        "x".repeat(70),
        "",
        "x".repeat(9),
        "",
        "界".repeat(wide).padEnd(length, "x"),
      ].join("\n");
      rows.push(
        ws.ensureReportQueued(
          id,
          agent.id,
          { inputId: id, text, reportId: id },
          { workspaceId: "worker", name: "Worker", role: "worker" },
          text,
        ),
      );
      if (rows.length === 1) {
        ws.dequeueNext(agent.id);
        await vi.waitFor(() => expect(prompts()).toHaveLength(1));
        client.event(start);
      }
    }
    await vi.advanceTimersByTimeAsync(739271 - previous);
    expect(rows.map((r) => r.status)).toEqual(["dispatching", ...Array<string>(6).fill("queued")]);
    client.event(end);
    for (const [index, row] of rows.entries()) {
      await vi.waitFor(() => expect(prompts()).toHaveLength(index + 1));
      const prompt = prompts()[index];
      expect(prompt.message).toContain(row.content);
      client.event({ ...piReply("prompt"), id: prompt.id });
      client.event(piFrame("agent_start"));
      client.event(capturedUserEnd(prompt.message));
      client.event(piFrame("agent_settled"));
      expect(row.status).toBe("done");
    }
    expect(h.clients).toHaveLength(1);
    expect(prompts()).toHaveLength(7);
  } finally {
    vi.useRealTimers();
  }
});

it.each(["before write", "started"] as const)(
  "isolates a native wake from a worker report (%s)",
  async (receipt) => {
    const h = piHarness(files, { holdPromptReply: true });
    const states: string[] = [];
    const { ws, agent } = makeWorkspace(h.session, {
      onReportDeliveryState: (_, state) => states.push(state),
    });
    const text = "[agent-team:report:r1]\nFinished: worker report";
    const row = report(ws, agent.id, text);
    await h.session.ensureStarted();
    ws.dequeueNext(agent.id);
    const c = h.clients[0];
    const prompts = () => c.wire.filter((f) => f.type === "prompt");
    const written = receipt !== "before write";
    if (written) await vi.waitFor(() => expect(prompts()).toHaveLength(1));
    const collab = piFrames("pi-journey-collaboration");
    const notify = collab.findIndex(
      (f) =>
        f.type === "message_start" &&
        f.message?.role === "custom" &&
        typeof f.message.content === "string" &&
        f.message.content.includes("Background task completed"),
    );
    const wakeStart = collab
      .slice(0, notify)
      .map((f) => f.type)
      .lastIndexOf("agent_start");
    const wakeEnd = collab.findIndex((f, i) => i > notify && f.type === "agent_settled");
    for (const frame of collab.slice(wakeStart, wakeEnd + 1)) {
      if (frame.type === "response") continue;
      c.event(frame);
    }
    expect(row.status).toBe(written ? "dispatching" : "starting");
    expect(states).toEqual(written ? ["dispatching"] : []);
    await vi.waitFor(() => expect(prompts()).toHaveLength(1));
    c.event({ ...piReply("prompt"), id: prompts().at(-1)!.id });
    c.event(piFrame("agent_start"));
    c.event(capturedUserEnd(text));
    c.event(piFrame("agent_settled"));
    expect(row.status).toBe("done");
    expect(states).toEqual([
      ...(!written ? ["enqueued"] : []),
      "dispatching",
      "sent_to_pi",
      "settled",
    ]);
  },
);

it("persists one threshold budget failure across tool steps and reports overflow and manual attempts", async () => {
  const base = files.tempDir();
  fs.writeFileSync(path.join(base, "config.toml"), "");
  const h = piHarness(files);
  vi.spyOn(LocalHost.prototype, "restoreSession").mockReturnValue(h.session);
  vi.spyOn(LocalHost.prototype, "discoverPiModels").mockResolvedValue([]);
  const state = makeWorkspace(h.session).ws.getState();
  saveWorkspace(base, state);
  saveIndex(base, [state.id]);
  closeHistory(base);
  await using live = await startSeededServer(base);
  const ws = live.server["registry"].root(state.id)!;
  const load = { type: "load_messages", workspaceId: ws.id } as const;
  live.send(load);
  await live.next("workspace_messages");
  await ws.sendMessage("A");
  h.emit(piFrame("agent_start"));
  h.emit(capturedUserEnd("A"));
  const frames = fs
    .readFileSync(path.join(__dirname, "fixtures/pi-compact-budget.jsonl"), "utf8")
    .trim()
    .split("\n");
  for (const frame of frames) h.emit(JSON.parse(frame) as object);
  h.emit(piFrame("agent_settled"));
  await live.next("message_done");
  const fresh = await connectClient(live.port);
  fresh.send(load);
  const rows = (await fresh.next("workspace_messages")).messages as Message[];
  const banners = rows.flatMap((m) => m.events ?? []).filter((e) => e.kind === "compact");
  const failed = banners.filter((e) => e.phase === "failed");
  expect(failed).toHaveLength(3);
  for (const [i, reason] of ["threshold", "overflow", "manual"].entries()) {
    expect(failed[i].content).toContain(reason);
    expect(failed[i].content).toContain("ACP replay budget");
  }
  expect(banners.filter((e) => e.phase === "started")).toHaveLength(3);
  expect(
    live
      .all("stream_event")
      .map((f) => f.event as StreamEvent)
      .filter((e) => e.kind === "compact")
      .map(summarizeEvent),
    "live",
  ).toEqual(banners);
  live.server["residency"].flush(ws.id);
  expect(
    historyOf(base)
      .load(ws.id)
      .flatMap((m) => m.events ?? [])
      .filter((e) => e.kind === "compact")
      .map(summarizeEvent),
    "disk",
  ).toEqual(banners);
});
