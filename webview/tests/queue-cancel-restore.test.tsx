import { fireEvent, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resolveRecipient } from "../../shared/recipients";
import { initFrame, messagePage } from "./fakeSocket";
import { flushEffects } from "./helpers/appTestKit";
import { agent, message, workspace } from "./helpers/fixtures";
import { resetProjectApp, setupProjectApp } from "./helpers/projectApp";
import { advanceTime, mountStateApp, receive } from "./helpers/stateTestKit";

beforeEach(setupProjectApp);
afterEach(resetProjectApp);

function sharedRoom() {
  const agents = [
    agent("a", { name: "Alpha", backend: "codex", model: "gpt-6-astra" }),
    agent("b", { name: "Beta", backend: "pi", isDefault: false, busy: true }),
  ];
  const ws = workspace("room", { agents });
  localStorage.setItem("activeWsId", ws.id);
  const { sock } = mountStateApp(initFrame([ws]));
  const reply = message("reply", { agentId: "b", content: "Another answer" });
  receive(sock, messagePage(ws.id, [reply]));
  advanceTime(20);
  const input = document.querySelector<HTMLTextAreaElement>("textarea.chat-input")!;
  const type = (value: string) => fireEvent.change(input, { target: { value } });
  const quote = () => fireEvent.click(document.querySelector("#msg-reply .btn-quote")!);
  return { sock, input, type, quote, agents };
}

it("offers the other speaker only when quoting the latest of three replies", async () => {
  const { sock, input, type, quote, agents } = sharedRoom();
  const other = message("earlier", { agentId: "b", content: "Other view" });
  const first = message("first", { agentId: "a", content: "First point" });
  const latest = message("reply", { agentId: "a", content: "Second point" });
  const turn = message("ask", { kind: "user", agentId: null, to: "a", content: "Continue" });
  const history = [other, first, turn, latest];
  const quoted = { messageId: latest.id, agentId: latest.agentId };
  const detached = { agents, messages: history, hasNewer: true };
  const outside = { agents, messages: [other, { ...first, id: "extra" }, first, turn, latest] };
  expect(resolveRecipient(detached, "", null, quoted).suggestion).toBeUndefined();
  expect(resolveRecipient(outside, "", null, quoted).suggestion).toBeUndefined();
  receive(sock, messagePage("room", history));
  advanceTime(20);
  type("你看看呢？");
  fireEvent.click(document.querySelector("#msg-first .btn-quote")!);
  expect(screen.queryByRole("button", { name: /Beta.*Tab/ })).toBeNull();
  quote();
  expect(screen.getByTitle("Send to Alpha")).toBeTruthy();
  expect(screen.getByRole("button", { name: /Beta.*Tab/ })).toBeTruthy();
  fireEvent.keyDown(input, { key: "Tab" });
  await flushEffects(() => fireEvent.keyDown(input, { key: "Enter" }));
  expect(sock.frames("send_message")).toMatchObject([
    { target: "b", quote: { messageId: "reply", agentId: "a" } },
  ]);
});

it("suggests a quoted user turn's recipient without changing its author", async () => {
  const { sock, input, type } = sharedRoom();
  const question = message("question", {
    kind: "user",
    agentId: null,
    to: "b",
    content: "question",
  });
  receive(sock, messagePage("room", [question, { ...question, id: "latest", to: "a" }]));
  advanceTime(20);
  fireEvent.click(document.querySelector("#msg-question .btn-quote")!);
  type("follow up");
  fireEvent.keyDown(input, { key: "Tab" });
  await flushEffects(() => fireEvent.keyDown(input, { key: "Enter" }));
  expect(sock.frames("send_message")).toMatchObject([
    { target: "b", quote: { messageId: "question", agentId: null } },
  ]);
});

it("accepts a quote suggestion only on plain Tab and unlocks at the start of the draft", () => {
  const { input, type, quote } = sharedRoom();
  quote();
  type("hello");
  const tab = () => screen.queryByRole("button", { name: /Beta.*Tab/ });
  expect(tab()).toBeTruthy();
  expect(fireEvent.keyDown(input, { key: "Tab", shiftKey: true })).toBe(true);
  expect(fireEvent.keyDown(input, { key: "Tab", isComposing: true })).toBe(true);
  expect(fireEvent.keyDown(input, { key: "Tab" })).toBe(false);
  expect(within(screen.getByTitle("Queue message for Beta")).queryByTitle("Beta")).toBeTruthy();
  input.setSelectionRange(0, 2);
  expect(fireEvent.keyDown(input, { key: "Backspace" })).toBe(true);
  input.setSelectionRange(0, 0);
  expect(fireEvent.keyDown(input, { key: "Backspace" })).toBe(false);
  expect(tab()).toBeNull();
  expect(within(screen.getByTitle("Send to Alpha")).queryByTitle("Alpha")).toBeTruthy();
});

it("keeps the resting recipient on Enter and consumes Escape on a suggestion", async () => {
  const { sock, input, type, quote } = sharedRoom();
  type("hello");
  quote();
  expect(fireEvent.keyDown(input, { key: "Escape" })).toBe(false);
  expect(screen.queryByRole("button", { name: /Beta.*Tab/ })).toBeNull();
  quote();
  expect(screen.getByRole("button", { name: /Beta.*Tab/ })).toBeTruthy();
  await flushEffects(() => fireEvent.keyDown(input, { key: "Enter" }));
  expect(sock.frames("send_message")).toMatchObject([{ target: "a" }]);
});

it("locks a leading pick, preserves prose picks and moves multiple mentions only with a room quote", async () => {
  const { sock, input, type, quote } = sharedRoom();
  type("  @Be");
  fireEvent.keyDown(input, { key: "Tab" });
  expect(input.value).toBe("");
  type("ask @Al");
  fireEvent.keyDown(input, { key: "Tab" });
  expect(input.value).toBe("ask @Alpha ");
  expect(screen.getByTitle("Send to Alpha")).toBeTruthy();
  fireEvent.change(input, { target: { value: "@Be ask @Alpha ", selectionStart: 3 } });
  fireEvent.keyDown(input, { key: "Tab" });
  expect(input.value).toBe("@Beta ask @Alpha ");
  type("ask @Alpha @Beta ");
  await flushEffects(() => fireEvent.keyDown(input, { key: "Enter" }));
  expect(sock.frames("send_message")).toHaveLength(0);
  expect(screen.queryByText("Continue in Aside")).toBeNull();
  quote();
  receive(sock, messagePage("room", []));
  advanceTime(20);
  expect(screen.queryByText("Continue in Aside")).toBeNull();
  receive(
    sock,
    messagePage("room", [message("reply", { agentId: "b", content: "Another answer" })]),
  );
  advanceTime(20);
  fireEvent.click(screen.getByText("Continue in Aside"));
  expect(input.value).toBe("ask @Alpha @Beta ");
  await flushEffects(() => fireEvent.keyDown(input, { key: "Enter" }));
  expect(sock.frames("aside_send")).toMatchObject([
    {
      anchorMessageId: "reply",
      content: "ask @Alpha @Beta",
      advisors: [{ name: "Alpha" }, { name: "Beta" }],
    },
  ]);
});

it("pins the edited cancellation to its Pi recipient through image preparation", async () => {
  const { sock, input, type } = sharedRoom();
  const image = { name: "shot.png", url: "uploads/shot.png" };
  const row = message("queued", {
    kind: "user",
    agentId: null,
    status: "queued",
    queuedFor: "b",
    content: "original",
    images: [image],
  });
  receive(sock, messagePage("room", [row]));
  advanceTime(20);
  fireEvent.click(screen.getByTitle("Remove from queue"));
  const { requestId } = sock.frames("cancel_queued")[0];
  await flushEffects(() =>
    receive(
      sock,
      { type: "message_removed", workspaceId: "room", messageId: row.id },
      {
        type: "cancel_queued_result",
        workspaceId: "room",
        messageId: row.id,
        requestId,
        cancelled: true,
        message: row,
      },
    ),
  );
  expect(input.value).toBe("original");
  type("edited");
  const fetchImage = vi.fn().mockResolvedValue(new Response("small"));
  vi.stubGlobal("fetch", fetchImage);
  await flushEffects(() => fireEvent.keyDown(input, { key: "Enter" }));
  expect(fetchImage).toHaveBeenCalledWith(image.url);
  const [sent] = sock.frames("send_message");
  expect(sent).toMatchObject({ target: "b", content: "edited", images: [image] });
  await flushEffects(() =>
    receive(
      sock,
      {
        type: "new_message",
        workspaceId: "room",
        message: message("edited", { kind: "user", agentId: null, content: "edited", to: "b" }),
      },
      { type: "send_receipt", requestId: sent.requestId },
    ),
  );
  expect(screen.queryByTitle("Remove recipient Beta")).toBeNull();
  expect(input.placeholder).toContain("Beta");
  expect(screen.getByText("→ Beta")).toBeTruthy();
});

it("keeps the picked quote when switching sessions", async () => {
  const alpha = agent("a1", { name: "Alpha", avatar: "A" });
  const source = workspace("w1", { name: "Source", agents: [alpha] });
  const other = workspace("w2", {
    name: "Other",
    agents: [agent("b1", { name: "Beta" }), agent("c1", { name: "Gamma", isDefault: false })],
  });
  const original = message("original", { agentId: alpha.id, content: "The original answer" });
  localStorage.setItem("activeWsId", source.id);
  const { sock } = mountStateApp(initFrame([source, other]));
  receive(sock, messagePage(source.id, [original]));
  advanceTime(20);

  fireEvent.click(document.querySelector("#msg-original .btn-quote")!);
  fireEvent.click(
    within(document.querySelector(".sidebar")!).getByText(other.name, { exact: true }),
  );
  expect(document.querySelector(".quote-bar-preview")?.textContent).toBe(original.content);

  const input = document.querySelector("textarea.chat-input")!;
  fireEvent.change(input, { target: { value: "@Beta @Gamma " } });
  expect(screen.getByText("Mention one agent at a time.")).toBeTruthy();
  expect(screen.queryByText("Continue in Aside")).toBeNull();
  fireEvent.change(input, { target: { value: "Destination draft" } });
  await flushEffects(() => fireEvent.keyDown(input, { key: "Enter" }));
  expect(sock.frames("send_message").at(-1)).toMatchObject({
    workspaceId: other.id,
    quote: {
      messageId: original.id,
      agentId: alpha.id,
      content: original.content,
      workspaceId: source.id,
    },
  });
});
