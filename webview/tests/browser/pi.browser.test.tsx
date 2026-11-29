import { act, cleanup, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { readTracePage } from "../../../shared/subagent-trace";
import type { UiChange } from "../../../shared/extension-ui";
import foregroundTape from "../../../service/tests/snap/pi/pi-subagents-foreground.jsonl?raw";
import asyncTape from "../../../service/tests/snap/pi/pi-subagents-async.jsonl?raw";
import extensionTape from "../../../service/tests/unit/fixtures/pi-1.6-extension-ui.jsonl?raw";
import type { Message } from "../../src/state/useServer";
import type { SubagentStatus } from "../../../shared/subagent-status";
import { emptyUi, receiveUi } from "../../src/state/extensionUi";
import { ExtensionUi } from "../../src/workspace/ExtensionUi";
import { FakeSocket, initFrame, messagePage } from "../fakeSocket";
import { mountSocketApp } from "../helpers/appBrowserKit";
import { nextPaint } from "../helpers/browser";
import { agent, message, newMessageFrame, subagentEvent, workspace } from "../helpers/fixtures";
import { get, rect } from "../helpers/transcriptBrowserKit";
import "../../src/styles.css";

const alice = agent("a", { name: "Alice" });
const ws = workspace("pi", { agents: [alice] });
const init = initFrame([ws]);
const rows = <T,>(tape: string): T[] =>
  tape
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as T);

type PiMessage = {
  role: string;
  content: { type: string; text?: string }[];
};
type Completion = {
  runId: string;
  results: {
    workflowKey: string;
    finalOutput: string;
    status?: SubagentStatus;
    exitCode?: number;
  }[];
};
type PiTurnRow = {
  t: number;
  frame?: {
    type: string;
    args?: { tasks: { task: string }[] };
    result?: { details: Completion };
    message?: PiMessage;
  };
  panel?: { completion?: Completion };
};

const textOf = (msg: PiMessage) =>
  msg.content
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("");

// The service Snap replays own PiSession projection. Seed only the transcript
// state this browser reads, from the recorded tool and Panel completion frames.
function turnFromTape(tape: string, detached: boolean) {
  const tapeRows = rows<PiTurnRow>(tape);
  const start = tapeRows.find(({ frame }) => frame?.type === "tool_execution_start")!.frame!;
  const { runId, results } = detached
    ? tapeRows.find(({ panel }) => panel?.completion)!.panel!.completion!
    : tapeRows.find(({ frame }) => frame?.type === "tool_execution_end")!.frame!.result!.details;
  const children = results.map(({ workflowKey, finalOutput, status, exitCode }, i) => ({
    taskId: `pi:${encodeURIComponent(runId)}/${encodeURIComponent(workflowKey)}`,
    description: start.args!.tasks[i].task,
    status: status ?? (exitCode === 0 ? "completed" : "failed"),
    text: finalOutput,
  }));
  const replies = tapeRows.flatMap(({ t, frame }) => {
    const msg = frame?.message;
    if (frame?.type !== "message_end" || msg?.role !== "assistant") return [];
    const content = textOf(msg);
    return content ? [message(`pi-${t}`, { timestamp: t, content })] : [];
  });
  const [owner, wake] = replies;
  return { owner, wake, children };
}

type Child = ReturnType<typeof turnFromTape>["children"][number];
function traceEvent(child: Child, loaded: boolean, revision = 1) {
  return {
    kind: "subagent_start",
    content: "",
    subagent: {
      taskId: child.taskId,
      description: child.description,
      status: child.status,
      transcriptRevision: revision,
      eventCount: Number(loaded),
      events: loaded ? [{ kind: "text", content: child.text }] : [],
    },
  };
}

function mountHistory(messages: Message[]) {
  const { view, sock } = mountSocketApp(ws.id, init);
  act(() => sock.receive(messagePage(ws.id, messages)));
  return { container: view.container, sock };
}

const requestTrace = async (sock: FakeSocket, owner: Message, child: Child, count = 1) => {
  const requests = () => sock.frames().filter(({ type }) => type === "load_subagent_trace");
  await expect.poll(() => requests().length).toBe(count);
  const request = requests().at(-1)!;
  expect(request).toMatchObject({ workspaceId: ws.id, messageId: owner.id, taskId: child.taskId });
  return request;
};
const replyTrace = (
  sock: FakeSocket,
  request: Record<string, unknown>,
  trace: ReturnType<typeof traceEvent>[],
) =>
  act(() =>
    sock.receive(
      readTracePage(request.requestId as number, trace, request.taskId as string, request),
    ),
  );
const cardsOf = (container: HTMLElement, owner: Message) => [
  ...get(container, `#msg-${owner.id}`).querySelectorAll<HTMLElement>(".subagent-item"),
];
const statusesOf = (cards: HTMLElement[]) =>
  cards.map((card) => get(card, ".subagent-status-icon").title);
const toggleOf = (card: HTMLElement) => page.elementLocator(get(card, ".trace-header-toggle"));
const traceTexts = (card: HTMLElement) =>
  [...card.querySelectorAll(".event-text .event-content")].map((node) => node.textContent);

function historyEvent({
  subagent: { events: _events, ...summary },
  ...event
}: ReturnType<typeof traceEvent>) {
  return { ...event, subagent: summary };
}

afterEach(() => {
  cleanup();
  document.getElementById("root")?.remove();
  vi.unstubAllGlobals();
  FakeSocket.instances = [];
  localStorage.clear();
});

it("opens the recorded foreground siblings by keyboard without changing child or transcript widths", async () => {
  await page.viewport(1280, 800);
  const { owner, children } = turnFromTape(foregroundTape, false);
  const trace = children.map((child, i) => {
    const event = traceEvent(child, true);
    return {
      ...event,
      subagent: {
        ...event.subagent,
        usage: { toolUses: 2, durationMs: 0, totalTokens: i === 0 ? undefined : 0 },
      },
    };
  });
  const { container, sock } = mountHistory([{ ...owner, events: trace.map(historyEvent) }]);
  const cards = cardsOf(container, owner);
  expect(statusesOf(cards)).toEqual(["completed", "completed"]);
  await document.fonts.ready;
  await nextPaint();
  const widths = () =>
    [
      get(container, ".main-panel"),
      get(container, ".messages"),
      get(container, `#msg-${owner.id}`),
      ...cards,
    ].map((node) => rect(node).width);
  const collapsed = widths();
  expect(collapsed.every((width) => width > 0)).toBe(true);

  for (const [i, card] of cards.entries()) {
    const toggle = toggleOf(card);
    (toggle.element() as HTMLElement).focus();
    await userEvent.keyboard("{Enter}");
    replyTrace(sock, await requestTrace(sock, owner, children[i], i + 1), trace);
    expect(traceTexts(card)).toEqual(["x".repeat(i === 0 ? 18 : 17)]);
    expect(traceTexts(cards[1 - i])).toEqual([]);
    await expect
      .element(
        page
          .elementLocator(card)
          .getByText(i === 0 ? "2 tools" : "0 tokens · 2 tools", { exact: true }),
      )
      .toBeVisible();
    await nextPaint();
    expect(widths()).toEqual(collapsed);

    await userEvent.tab();
    expect(document.activeElement).toBe(get(card, ".trace-collapse"));
    await userEvent.keyboard("{Enter}");
    await expect.element(toggle).toHaveFocus();
    await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
    expect(traceTexts(card)).toEqual([]);
    expect(widths()).toEqual(collapsed);
  }
});

it("refreshes only the async child on its settled owner and refetches it after reconnect", async () => {
  await page.viewport(320, 800);
  const { owner, wake, children } = turnFromTape(asyncTape, true);
  const waiting = children.map((child) =>
    subagentEvent("subagent_start", child.taskId, {
      description: child.description,
      model: "claude-opus-5-5",
      effort: "high",
      durationMs: 4200,
      status: "running",
      cancellable: true,
    }),
  );
  const { container, sock } = mountHistory([{ ...owner, events: waiting }]);
  const [child, sibling] = children;
  const [card, other] = cardsOf(container, owner);
  expect(statusesOf([card, other])).toEqual(["running", "running"]);
  const header = get(card, ".subagent-header");
  const cancel = get(header, ".btn-cancel-subagent");
  expect(get(header, ".subagent-model").textContent).toBe("opus 5.5");
  expect(Math.abs(rect(cancel).right - rect(header).right)).toBeLessThanOrEqual(1);
  expect(rect(cancel).left - rect(get(header, ".streaming-dot")).right).toBeLessThanOrEqual(10);
  expect(header.scrollWidth).toBeLessThanOrEqual(header.clientWidth + 1);
  await page.elementLocator(cancel).click();
  expect(sock.frames()).toContainEqual({
    type: "cancel_subagent",
    workspaceId: ws.id,
    agentId: alice.id,
    taskId: child.taskId,
  });

  const stream = (event: NonNullable<Message["events"]>[number]) =>
    sock.receive({
      type: "stream_event",
      workspaceId: ws.id,
      messageId: owner.id,
      event,
    });
  act(() => {
    sock.receive(newMessageFrame(ws.id, wake));
    for (const task of children)
      stream(subagentEvent("subagent_done", task.taskId, { status: task.status }));
  });
  await expect
    .poll(() => statusesOf(cardsOf(container, owner)))
    .toEqual(["completed", "completed"]);
  expect(card.querySelector(".btn-cancel-subagent")).toBeNull();
  expect(cardsOf(container, wake)).toHaveLength(0);

  await toggleOf(card).click();
  const initial = await requestTrace(sock, owner, child);
  replyTrace(
    sock,
    initial,
    children.map((task) => traceEvent(task, false, 0)),
  );
  await expect
    .element(page.elementLocator(card).getByText("No trace steps recorded."))
    .toBeVisible();

  // Deliver the captured output as delayed trace detail at the WS seam,
  // without moving the original card to the wake-up reply.
  const trace = [traceEvent(child, true), traceEvent(sibling, false, 0)];
  act(() =>
    stream(
      subagentEvent("subagent_enrichment", child.taskId, { transcriptRevision: 1, eventCount: 1 }),
    ),
  );
  const refresh = await requestTrace(sock, owner, child, 2);
  replyTrace(sock, refresh, trace);
  expect(traceTexts(card)).toEqual(["x".repeat(14)]);
  expect(traceTexts(other)).toEqual([]);

  act(() => sock.drop());
  void act(() => window.dispatchEvent(new Event("online")));
  const resumed = FakeSocket.instances.at(-1)!;
  expect(resumed).not.toBe(sock);
  act(() => {
    resumed.open();
    resumed.receive(init);
  });
  act(() =>
    resumed.receive(messagePage(ws.id, [{ ...owner, events: trace.map(historyEvent) }, wake])),
  );
  const reloaded = await requestTrace(resumed, owner, child);
  replyTrace(resumed, reloaded, trace);
  const [restored, restoredSibling] = cardsOf(container, owner);
  expect(statusesOf([restored, restoredSibling])).toEqual(["completed", "completed"]);
  expect(traceTexts(restored)).toEqual(["x".repeat(14)]);
  expect(traceTexts(restoredSibling)).toEqual([]);
  expect(cardsOf(container, wake)).toHaveLength(0);
});

it("renders captured Pi widgets as literal text in their owner's composer and dismisses notices by keyboard", async () => {
  await page.viewport(360, 760);
  const owner = { workspaceId: ws.id, agentId: alice.id, processGeneration: 1 };
  const bob = agent("b", { name: "Bob" });
  const workspace = { ...ws, agents: [alice, bob] };
  type Widget = {
    method: "setWidget";
    widgetKey: string;
    widgetLines?: string[];
    widgetPlacement?: "belowEditor";
  };
  type Notice = { method: "notify"; id: string; message: string; notifyType?: "warning" };
  const frames = rows<Widget | Notice>(extensionTape);
  const widgets = frames.filter((frame): frame is Widget => frame.method === "setWidget");
  const notice = frames.find(
    (frame): frame is Notice => frame.method === "notify" && frame.notifyType === "warning",
  )!;
  const ui = receiveUi(
    emptyUi,
    {
      ...owner,
      change: { kind: "notify", level: "warning", id: notice.id, message: notice.message },
    },
    0,
  );
  const dismiss = vi.fn();
  const composer = (state: typeof ui) => (
    <div className="input-area">
      <button type="button">Before notices</button>
      <ExtensionUi workspace={workspace} ui={state} placement="aboveEditor" dismiss={dismiss} />
      <div className="input-row">
        <textarea className="chat-input" aria-label="Message" />
      </div>
      <ExtensionUi workspace={workspace} ui={state} placement="belowEditor" dismiss={dismiss} />
    </div>
  );
  let state = ui;
  const applyWidget = ({ widgetKey: key, widgetLines: lines, widgetPlacement }: Widget) => {
    const change: UiChange = {
      kind: "widget",
      key,
      lines,
      placement: widgetPlacement ?? "aboveEditor",
    };
    state = receiveUi(state, { ...owner, change }, 0);
    return state;
  };
  const view = render(composer(applyWidget(widgets[0])));
  const above = get(view.container, '[data-placement="aboveEditor"]');
  const literal = get(above, ".extension-widget");
  expect(literal.textContent).toBe("<b>not HTML</b>\nline two");
  expect(literal.children).toHaveLength(0);
  expect(get(above, "section > strong").textContent).toBe("Alice");
  expect(page.getByRole("region", { name: "Bob extension UI" }).elements()).toHaveLength(0);

  view.rerender(composer(applyWidget(widgets[1])));
  expect(above.querySelector(".extension-widget")).toBeNull();
  const below = get(view.container, '[data-placement="belowEditor"] .extension-widget');
  expect(below.textContent).toBe("moved");
  expect(rect(below).top).toBeGreaterThan(rect(get(view.container, ".input-row")).bottom);

  const action = page.getByRole("button", { name: "Dismiss notification" });
  await page.getByRole("button", { name: "Before notices" }).click();
  await userEvent.tab();
  await expect.element(action).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  expect(dismiss).toHaveBeenCalledExactlyOnceWith(ui.notices[0]);
  view.rerender(composer(applyWidget(widgets[2])));
  expect(view.container.querySelector(".extension-widget")).toBeNull();
});
