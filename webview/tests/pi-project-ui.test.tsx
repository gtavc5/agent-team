import { act, fireEvent, render, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readTracePage } from "../../shared/subagent-trace";
import { MessageItem } from "../src/chat/messages";
import type { CommandInfo, UiDialogRequest } from "../src/state/useServer";
import { CreateProjectDialog } from "../src/workspace/dialogs";
import { initFrame, messagePage } from "./fakeSocket";
import { agent, message, project, subagentEvent, workspace } from "./helpers/fixtures";
import { stubAppSocket } from "./helpers/projectApp";
import { latestSocket, mountServerHook, mountStateApp, receive } from "./helpers/stateTestKit";

const alice = agent("a1", { name: "Alice", model: "pi/model-one" });
const bob = agent("a2", { name: "Bob", isDefault: false });
const workspaces = [
  workspace("w1", { agents: [alice, bob] }),
  workspace("w2", { agents: [alice] }),
];
const init = (fields?: Record<string, unknown>) => initFrame(workspaces, fields);

const dialogOwner = {
  requestId: "request-1",
  workspaceId: "w2",
  agentId: "a1",
  processGeneration: 4,
};
const dialog: UiDialogRequest = {
  ...dialogOwner,
  method: "select",
  title: "Permission needed",
  message: "Choose how to continue.",
  options: ["Allow", "Deny"],
  timeoutMs: 60_000,
  createdAt: Date.now(),
  expiresAt: Date.now() + 60_000,
};

function reconnect() {
  act(() => {
    latestSocket().drop();
    window.dispatchEvent(new Event("online"));
    latestSocket().open();
  });
  return latestSocket();
}

beforeEach(() => {
  stubAppSocket();
  localStorage.setItem("activeWsId", "w1");
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("routes out-of-order Pi trace pages to the exact sibling and owner across reconnect", () => {
  const child = (taskId: string, description: string, content: string) => ({
    card: subagentEvent("subagent_start", taskId, { description, status: "completed" }),
    trace: {
      kind: "subagent_start",
      content: "",
      subagent: { taskId, description, events: [{ kind: "text", content }] },
    },
  });
  const first = [child("call:0", "Alpha", "Alpha trace"), child("call:1", "Beta", "Beta trace")];
  const second = [child("call:0", "Other Alpha", "Other owner trace")];
  const snapshot = messagePage(
    "w1",
    [
      message("owner", { agentId: alice.id, events: first.map((child) => child.card) }),
      message("other-owner", {
        agentId: bob.id,
        timestamp: 2,
        events: second.map((child) => child.card),
      }),
    ],
    { hasMore: false },
  );
  const { view, sock } = mountStateApp(init());
  receive(sock, snapshot);
  for (const name of ["Alpha", "Beta", "Other Alpha"]) {
    fireEvent.click(view.getByRole("button", { name: `Expand subagent: ${name}` }));
  }
  const requests = (socket: typeof sock) =>
    socket.frames().filter((f) => f.type === "load_subagent_trace");
  const answer = (request: ReturnType<typeof requests>[number], events = first) =>
    readTracePage(
      request.requestId as number,
      events.map((child) => child.trace),
      request.taskId as string,
      {},
    );
  const [alpha, beta, other] = requests(sock);
  expect(requests(sock)).toMatchObject([
    { workspaceId: "w1", messageId: "owner", taskId: "call:0" },
    { workspaceId: "w1", messageId: "owner", taskId: "call:1" },
    { workspaceId: "w1", messageId: "other-owner", taskId: "call:0" },
  ]);
  const card = (name: string) =>
    within(
      view
        .getByRole("button", { name: `Collapse subagent: ${name}` })
        .closest<HTMLElement>(".subagent-item")!,
    );
  receive(sock, answer(other, second), answer(beta));
  expect(card("Other Alpha").getByText("Other owner trace")).toBeTruthy();
  expect(card("Beta").getByText("Beta trace")).toBeTruthy();
  expect(card("Alpha").queryByText(/trace$/)).toBeNull();
  const next = reconnect();
  expect(next).not.toBe(sock);
  receive(next, init());
  receive(next, snapshot);
  const reloaded = requests(next).find((f) => f.messageId === "owner" && f.taskId === "call:0")!;
  expect(reloaded.requestId).not.toBe(alpha.requestId);
  receive(next, { ...answer(alpha), events: [{ kind: "text", content: "Stale trace" }] });
  expect(view.queryByText("Stale trace")).toBeNull();
  receive(next, answer(reloaded));
  expect(card("Alpha").getByText("Alpha trace")).toBeTruthy();
});

it("renders one Pi child result beside structured steps before and after reconnect", async () => {
  const taskId = "pi:call/step%3A0";
  const started = subagentEvent("subagent_start", taskId, {
    description: "Check parser",
    status: "running",
  });
  const running = message("owner", { agentId: alice.id, events: [started] });
  const { view, sock } = mountStateApp(init());
  receive(sock, messagePage("w1", [running], { hasMore: false }));
  fireEvent.click(view.getByRole("button", { name: "Expand subagent: Check parser" }));
  const final = subagentEvent("subagent_done", taskId, {
    description: "Parser review",
    status: "completed",
    transcriptRevision: 2,
    eventCount: 1,
  });
  const enriched = subagentEvent("subagent_enrichment", taskId, {
    description: "Parser review",
    transcriptRevision: 1,
    eventCount: 1,
  });
  const stored = {
    ...final,
    subagent: {
      ...final.subagent!,
      prompt: "Inspect parser errors",
      summary: "All parser checks passed.",
      usage: { totalTokens: 42, toolUses: 1, durationMs: 20 },
      events: [
        { kind: "tool_use", toolName: "grep", content: "**Grep** `parser`", toolResult: "match" },
      ],
    },
  };
  const initial = sock.frames().find((frame) => frame.type === "load_subagent_trace")!;
  receive(
    sock,
    readTracePage(
      initial.requestId as number,
      [
        {
          ...started,
          subagent: {
            ...started.subagent!,
            usage: { toolUses: 1, durationMs: 10 },
            events: stored.subagent.events,
          },
        },
      ],
      taskId,
      {},
    ),
  );
  const live = view.container.querySelector<HTMLElement>(
    '.subagent-running [data-trace-entries="1"]',
  )!;
  expect(live.querySelector(".subagent-usage")?.textContent).toBe("1 tools");
  fireEvent.click(within(live).getByRole("button", { name: /Result \(/ }));
  expect(within(live).getByText("match")).toBeTruthy();
  receive(
    sock,
    ...[enriched, final].map((event) => ({
      type: "stream_event",
      workspaceId: "w1",
      messageId: "owner",
      event,
    })),
    { type: "agent_updated", workspaceId: "w1", agent: alice },
  );
  const answerLatest = (socket: typeof sock) => {
    const request = socket
      .frames()
      .filter((frame) => frame.type === "load_subagent_trace")
      .at(-1)!;
    receive(socket, readTracePage(request.requestId as number, [stored], taskId, {}));
    const button = view.getByRole("button", { name: "Collapse subagent: Parser review" });
    const card = button.closest<HTMLElement>(".subagent-item")!;
    expect(within(card).getAllByText("All parser checks passed.")).toHaveLength(1);
    expect(card.querySelector(".subagent-summary")?.textContent).toBe("All parser checks passed.");
    expect(card.querySelector(".subagent-events .chip-tool")?.textContent).toMatch(/grep/i);
    expect(card.querySelector(".subagent-prompt")?.textContent).toBe("Inspect parser errors");
    expect(card.querySelector(".subagent-usage")?.textContent).toBe("42 tokens, 1 tools");
  };
  await waitFor(() =>
    expect(sock.frames().filter((f) => f.type === "load_subagent_trace")).toHaveLength(2),
  );
  answerLatest(sock);
  const next = reconnect();
  receive(next, init());
  receive(
    next,
    messagePage("w1", [{ ...running, events: [{ ...started, subagent: final.subagent }, final] }], {
      hasMore: false,
    }),
  );
  answerLatest(next);
});

it("applies Pi commands and models to their owner and falls back when that owner is removed", () => {
  const command = (name: string, source: CommandInfo["source"]): CommandInfo => ({
    name,
    source,
    description: "",
    argumentHint: "",
  });
  const sibling = command("other", "skill");
  const global = command("global", "panel");
  const { result, sock } = mountServerHook(
    init({
      commands: [global],
      commandsByAgent: { w1: { a2: [sibling] } },
    }),
  );
  const updated = command("updated", "extension");
  const models = [{ id: "pi/new", label: "New model", backend: "pi" }];
  act(() => result.current.selectCommandAgent("w1", "a2"));
  receive(
    sock,
    { type: "agent_commands_update", workspaceId: "w1", agentId: "a1", commands: [updated] },
    { type: "models_update", models },
  );
  expect(result.current.commands).toEqual([sibling]);
  expect(result.current.models).toEqual(models);
  act(() => result.current.selectCommandAgent("w1", "a1"));
  expect(result.current.commands).toEqual([updated]);
  receive(sock, { type: "agent_removed", workspaceId: "w1", agentId: "a1" });
  expect(result.current.commands).toEqual([global]);
});

it("renders extension widgets as text, then ignores late updates from the retired process", () => {
  const owner = { workspaceId: "w1", agentId: "a1", processGeneration: 7 };
  const widget = { key: "w", placement: "belowEditor", lines: ["<img src=x> **not markdown**"] };
  const { view, sock } = mountStateApp(
    init({ extensionUi: [{ ...owner, statuses: [], widgets: [widget] }] }),
  );
  const below = view.container.querySelector<HTMLElement>('[data-placement="belowEditor"]')!;
  expect(within(below).getByText(widget.lines[0])).toBeTruthy();
  expect(below.querySelector(".extension-widget img, .extension-widget strong")).toBeNull();
  const update = (change: object, processGeneration = 7) => ({
    type: "extension_ui",
    event: { ...owner, processGeneration, change },
  });
  receive(
    sock,
    update({ kind: "widget", ...widget, placement: "aboveEditor", lines: ["Moved widget"] }),
  );
  expect(view.container.querySelector('[data-placement="aboveEditor"]')?.textContent).toContain(
    "Moved widget",
  );
  receive(
    sock,
    update({ kind: "reset" }, 8),
    update({ kind: "status", key: "stale", text: "Retired status" }),
  );
  expect(view.queryByText("Moved widget")).toBeNull();
  expect(view.queryByText("Retired status")).toBeNull();
});

it.each([
  ["Allow", { value: "Allow" }],
  ["Deny", { value: "Deny" }],
  ["Cancel", { cancelled: true }],
])(
  "routes background permission %s once and resolves only the exact request identity",
  (choice, answer) => {
    const { view, sock } = mountStateApp(init());
    const request = { type: "ui_dialog_request", dialog };
    receive(sock, request, request);
    expect(view.getByText(/1 other session waiting/)).toBeTruthy();
    fireEvent.click(view.getByRole("button", { name: "Open session" }));
    const modal = within(view.getByRole("dialog", { name: dialog.title }));
    const control = modal.getByRole<HTMLButtonElement>("button", { name: choice });
    fireEvent.click(control);
    expect(control.disabled).toBe(true);
    fireEvent.click(control);
    expect(sock.frames().filter((f) => f.type === "ui_dialog_response")).toEqual([
      { type: "ui_dialog_response", ...dialogOwner, ...answer },
    ]);
    const resolve = (fields: Partial<UiDialogRequest> = {}) => ({
      type: "ui_dialog_resolved",
      dialog: { ...dialog, ...fields },
    });
    receive(
      sock,
      resolve({ processGeneration: 3 }),
      resolve({ workspaceId: "w1" }),
      resolve({ agentId: "a2" }),
    );
    expect(view.getByRole("dialog", { name: dialog.title })).toBeTruthy();
    receive(sock, resolve());
    expect(view.queryByRole("dialog", { name: dialog.title })).toBeNull();
  },
);

it.each(["input", "editor"])(
  "preserves the %s draft and submission across workspace switches and reconnect",
  (method) => {
    const prompt = { ...dialog, workspaceId: "w1", method, options: undefined };
    const snapshot = init({ pendingDialogs: [prompt] });
    const { view, sock } = mountStateApp(snapshot);
    const input = () => view.getByLabelText("Response") as HTMLInputElement;
    const submit = () => fireEvent.click(view.getByText("Submit"));
    fireEvent.change(input(), { target: { value: "draft" } });
    submit();
    const rejected = { ...prompt, type: "ui_dialog_rejected", reason: "Please retry." };
    receive(sock, { ...rejected, processGeneration: 0 });
    expect(input().disabled).toBe(true);
    receive(sock, rejected);
    expect(view.getByText(rejected.reason)).toBeTruthy();
    expect(input().disabled).toBe(false);
    fireEvent.change(input(), { target: { value: "edited" } });
    submit();
    fireEvent.click(view.getByTitle("w2"));
    expect(view.queryByLabelText("Response")).toBeNull();
    receive(sock, { ...messagePage("w2", []), pendingDialogs: [] });
    fireEvent.click(view.getByTitle("w1"));
    receive(sock, { ...messagePage("w1", []), pendingDialogs: [prompt] });
    expect(input().value).toBe("edited");
    expect(input().disabled).toBe(true);
    expect(view.queryByText(rejected.reason)).toBeNull();
    reconnect();
    expect(input().disabled).toBe(true);
    receive(latestSocket(), snapshot);
    expect(input().disabled).toBe(false);
    expect(input().value).toBe("edited");
    submit();
    receive(reconnect(), init());
    expect(view.queryByRole("dialog")).toBeNull();
  },
);

it("creates a repository-less project only when requested and preserves sealed chat read-only", () => {
  const onCreate = vi.fn();
  const form = render(<CreateProjectDialog onClose={() => {}} onCreate={onCreate} />);
  fireEvent.change(form.getByLabelText("Name"), { target: { value: "Research" } });
  expect(onCreate).not.toHaveBeenCalled();
  fireEvent.click(form.getByLabelText("Create without a Git repository"));
  fireEvent.click(form.getByRole("button", { name: "Create project" }));
  expect(onCreate).toHaveBeenCalledExactlyOnceWith("Research", null);
  form.unmount();
  const sealed = project("p1", { root: null, leadWorkspaceId: "w1", status: "sealed" });
  const lead = { ...workspaces[0], projectLink: { projectId: "p1", role: "lead" as const } };
  const { view, sock } = mountStateApp(initFrame([lead], { projects: [sealed] }));
  receive(
    sock,
    messagePage("w1", [message("old", { agentId: alice.id, content: "Prior answer" })], {
      hasMore: false,
    }),
  );
  expect(view.getByText("Prior answer")).toBeTruthy();
  expect(view.container.querySelector<HTMLTextAreaElement>(".chat-input")?.disabled).toBe(true);
});

it("warns that an uncertain delivery is not automatically resent", () => {
  const msg = message("unknown", { kind: "user", agentId: null, status: "outcome_unknown" });
  const warning = render(<MessageItem msg={msg} agents={[alice]} />).getByRole("alert");
  expect(warning.textContent).toMatch(
    /may still process this message.*will not resend it automatically/i,
  );
});
