import { act, fireEvent, render } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import {
  loadFixture,
  readRecording,
  recordingPath,
  replay,
} from "../../service/tests/snap/harness";
import type { Workspace } from "../../service/src/workspace/workspace";
import {
  messageDetailsFrame,
  messageDoneFrame,
  newMessageFrame,
  streamEventFrame,
  workspaceMessagesFrame,
} from "../../service/src/server/transcript-wire";
import { MessageItem } from "../src/chat/messages";
import { HIDDEN_FLUSH_MS } from "../src/state/useServer";
import { type Workspace as ClientWorkspace } from "../src/domain/client";
import { FakeSocket, initFrame } from "./fakeSocket";
import {
  latestSocket,
  mountServerHook,
  openSocket,
  receive,
  setVisibility,
} from "./helpers/stateTestKit";

type WireFrame =
  | ReturnType<typeof newMessageFrame | typeof streamEventFrame | typeof messageDoneFrame>
  | {
      type: "agent_busy" | "agent_idle" | "agent_state" | "agent_updated";
      workspaceId: string;
      [field: string]: unknown;
    };

// Use the same JSON boundary as the WebSocket, freezing each frame before further replay mutates it.
const wire = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

function midTurnPage(workspace: Workspace, frameCount: number) {
  return wire({
    frameCount,
    init: initFrame([workspace.getInfo(false)]),
    newest: workspaceMessagesFrame(workspace, undefined, 1),
    full: workspaceMessagesFrame(workspace, undefined, undefined),
    details: workspace
      .getMessages()
      .filter((message) => message.events?.length)
      .map((message) => messageDetailsFrame(workspace.id, message)),
  });
}

async function recordBrowserDelivery(
  name: string,
  reachedCheckpoint: (workspace: Workspace) => boolean,
) {
  const frames: WireFrame[] = [];
  const tape = readRecording(recordingPath("pi", name));
  const emit = (frame: WireFrame) => frames.push(wire(frame));
  let initial: ReturnType<typeof initFrame> | undefined;
  let checkpoint: ReturnType<typeof midTurnPage> | undefined;
  let stale: ReturnType<typeof workspaceMessagesFrame> | undefined;
  let observed: Workspace | undefined;
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const fixture = await loadFixture("pi", name);
    await replay(
      "pi",
      tape,
      fixture,
      {
        onNewMessage: (...args) => emit(newMessageFrame(...args)),
        onStreamEvent: (...args) => emit(streamEventFrame(...args)),
        onMessageDone: (...args) => emit(messageDoneFrame(args, () => observed?.hasQueuedInput)),
        onAgentBusy: (workspaceId, agentId, streamAt) =>
          emit({ type: "agent_busy", workspaceId, agentId, streamAt }),
        onAgentIdle: (workspaceId, agentId) => emit({ type: "agent_idle", workspaceId, agentId }),
        onAgentState: (workspaceId, agentId, state) =>
          emit({ type: "agent_state", workspaceId, agentId, state }),
        onAgentUpdated: (workspaceId, agent) => emit({ type: "agent_updated", workspaceId, agent }),
      },
      undefined,
      undefined,
      (workspace) => {
        observed = workspace;
        initial ??= wire(initFrame([workspace.getInfo(false)]));
        if (checkpoint || !reachedCheckpoint(workspace)) return;
        checkpoint = midTurnPage(workspace, frames.length);
        stale = wire(workspaceMessagesFrame(workspace, checkpoint.newest.messages[0].timestamp, 1));
      },
    );
  } finally {
    vi.useRealTimers();
  }
  if (!initial || !checkpoint || !stale) throw new Error(`Missing live checkpoint in ${name}`);
  return { initial, checkpoint, stale, frames };
}

function clickQueueActions(workspace: ClientWorkspace): string[] {
  const cancel = vi.fn<(message: ClientWorkspace["messages"][number]) => void>();
  const rows = render(
    workspace.messages.map((msg) => (
      <MessageItem key={msg.id} msg={msg} agents={workspace.agents} onCancelQueued={cancel} />
    )),
  );
  try {
    for (const button of rows.queryAllByRole("button", { name: "Remove from queue" }))
      fireEvent.click(button);
    return cancel.mock.calls.map(([message]) => message.content);
  } finally {
    rows.unmount();
  }
}

it.each([
  {
    name: "pi-subagents-foreground",
    queued: [],
    checkpointKind: "open-tool",
    tailKind: "subagent_done",
  },
  {
    name: "single-queue-order",
    queued: ["Second prompt.", "Third prompt."],
    checkpointKind: "partial-text",
    tailKind: "text_delta",
  },
])(
  "Pi $name: resumes a recorded live turn after reconnect without admitting an old page",
  async ({ name, queued, checkpointKind, tailKind }) => {
    const { initial, checkpoint, stale, frames } = await recordBrowserDelivery(name, (workspace) =>
      workspace.messages.some(
        (m) =>
          m.status === "streaming" &&
          (checkpointKind === "open-tool"
            ? m.events?.some((event) => event.kind === "tool_use" && event.toolResult == null)
            : !!m.content &&
              workspace.messages.filter((row) => row.status === "queued").length === queued.length),
      ),
    );
    const id = checkpoint.full.workspaceId;
    const streaming = checkpoint.full.messages.find((m) => m.status === "streaming")!;
    const firstReply = frames.findIndex(
      (f) => f.type === "new_message" && f.message.id === streaming.id,
    );
    expect(firstReply).toBeGreaterThan(0);
    expect(firstReply).toBeLessThan(checkpoint.frameCount);
    const suffix = frames.slice(checkpoint.frameCount);
    expect(
      suffix.some(
        (f) =>
          f.type === "stream_event" && f.messageId === streaming.id && f.event.kind === tailKind,
      ),
    ).toBe(true);

    vi.useFakeTimers();
    FakeSocket.instances = [];
    vi.stubGlobal("WebSocket", FakeSocket);
    setVisibility("hidden");
    const flush = () => {
      act(() => {
        vi.advanceTimersByTime(HIDDEN_FLUSH_MS);
      });
    };
    const transcript = (w: ClientWorkspace) =>
      wire({
        queued: w.queued,
        messages: w.messages.map((m) => ({
          ...m,
          // A live packet carries its clock transition as well as the event. Only the row clock is state.
          events: m.events?.map((e) => ({ ...e, waitingSince: undefined })),
        })),
      });
    try {
      const continuous = mountServerHook(initial);
      const live = () => continuous.result.current.workspaces[0];
      receive(continuous.sock, ...frames.slice(0, checkpoint.frameCount));
      flush();
      expect(live().messages.find((m) => m.id === streaming.id)).toMatchObject({
        status: "streaming",
        content: streaming.content,
      });
      expect(clickQueueActions(live())).toEqual(queued);

      const reconnected = mountServerHook(initial);
      receive(reconnected.sock, ...frames.slice(0, firstReply));
      expect(reconnected.result.current.workspaces[0].agents[0].busy).toBe(true);
      act(() => {
        reconnected.sock.drop();
        vi.advanceTimersByTime(2000);
      });
      const socket = latestSocket();
      expect(socket).not.toBe(reconnected.sock);
      act(() => openSocket(socket, checkpoint.init));
      const current = () => reconnected.result.current.workspaces[0];

      const requestPage = (before: number | undefined, limit: number) => {
        act(() => {
          reconnected.result.current.loadMessages(id, before, limit);
        });
        expect(socket.frames("load_messages").at(-1)).toEqual({
          type: "load_messages",
          workspaceId: id,
          ...(before != null && { before }),
          limit,
        });
      };
      requestPage(undefined, 1);
      receive(socket, checkpoint.newest);
      const oldCursor = current().messages[0].timestamp;
      requestPage(oldCursor, 1);
      expect(current().loadingOlder).toBe(true);
      expect(stale.before).toBe(oldCursor);
      expect(stale.messages.length).toBeGreaterThan(0);

      // The full mid-turn page moves the cursor; opening details restores the same bodies as live.
      requestPage(undefined, 50);
      receive(socket, checkpoint.full, ...checkpoint.details);
      expect(current().messages[0].timestamp).not.toBe(oldCursor);
      expect(transcript(current())).toEqual(transcript(live()));
      expect(current().agents[0].busy).toBe(true);
      expect(clickQueueActions(current())).toEqual(queued);
      const resynced = current();
      receive(socket, stale);
      expect(current()).toBe(resynced);

      const terminal = suffix.findIndex(
        (f) => f.type === "message_done" && f.messageId === streaming.id && f.status === "done",
      );
      expect(terminal).toBeGreaterThan(0);
      receive(continuous.sock, ...suffix.slice(0, terminal));
      receive(socket, ...suffix.slice(0, terminal));
      flush();
      const resumed = current().messages.find((m) => m.id === streaming.id)!;
      expect(resumed.status).toBe("streaming");
      if (tailKind === "subagent_done") {
        expect(resumed.events?.filter((e) => e.kind === tailKind)).toHaveLength(2);
        expect(resumed.events?.find((e) => e.kind === "tool_use")?.toolResult).toBeTruthy();
      } else {
        expect(resumed.content.length).toBeGreaterThan(streaming.content.length);
      }
      expect(transcript(current())).toEqual(transcript(live()));

      receive(continuous.sock, ...suffix.slice(terminal));
      receive(socket, ...suffix.slice(terminal));
      flush();
      expect(transcript(current())).toEqual(transcript(live()));
      expect(current().messages.find((m) => m.id === streaming.id)?.status).toBe("done");
      expect(current().queued).toBe(false);
      expect(current().agents[0].busy).toBe(false);
      for (const input of queued) {
        expect(current().messages.find((m) => m.content === input)?.status).toBe("done");
      }
      expect(clickQueueActions(current())).toEqual([]);
      expect(clickQueueActions(live())).toEqual([]);
      continuous.unmount();
      reconnected.unmount();
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  },
);
