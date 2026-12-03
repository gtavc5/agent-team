import { act, fireEvent, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Message, Workspace } from "../src/state/useServer";
import * as telemetry from "../src/telemetry";
import { type FakeSocket, initFrame, messagePage } from "./fakeSocket";
import { flushEffects } from "./helpers/appTestKit";
import { resetProjectApp, setupProjectApp } from "./helpers/projectApp";
import { agent, message, messageDoneFrame, workspace } from "./helpers/fixtures";
import {
  advanceTime,
  latestSocket,
  mountServerHook,
  mountStateApp,
  openSocket,
  receive,
} from "./helpers/stateTestKit";

const alpha = agent("a1", { name: "Alpha", avatar: "A" });
const session = workspace("w1", { name: "Queue restore", agents: [alpha] });
const beta = agent("b1", { name: "Beta" });
const other = workspace("w2", { name: "Other", agents: [beta] });
const original = message("original", { agentId: alpha.id, content: "The original answer" });
const alternate = message("alternate", { agentId: alpha.id, content: "A different answer" });
const otherReply = message("other-reply", { agentId: beta.id, content: "Answer from Beta" });
const legacyQuote = { messageId: original.id, agentId: alpha.id, content: original.content };
const quotePayloads = {
  same: { ...legacyQuote, workspaceId: session.id },
  unknown: legacyQuote,
  cross: {
    messageId: otherReply.id,
    agentId: beta.id,
    content: otherReply.content,
    workspaceId: other.id,
  },
};
const queued = message("queued", {
  kind: "user",
  agentId: null,
  content: "@Alpha follow up",
  status: "queued",
  queuedFor: "a1",
  timestamp: 2,
  images: [{ name: "diagram.png", url: "uploads/diagram.png" }],
  quote: quotePayloads.same,
  forwardRef: {
    messageId: original.id,
    fromAgent: alpha.name,
    fromAvatar: alpha.avatar,
    preview: original.content,
  },
});

const composer = () => document.querySelector<HTMLTextAreaElement>("textarea.chat-input")!;
const open = (workspace: Workspace) =>
  fireEvent.click(
    within(document.querySelector(".sidebar")!).getByText(workspace.name, { exact: true }),
  );
const pickQuote = (msg: Message) =>
  fireEvent.click(document.querySelector(`#msg-${msg.id} .btn-quote`)!);
const dismissQuote = () => fireEvent.click(document.querySelector(".quote-bar-close")!);
const quotePreview = () => document.querySelector(".quote-bar-preview")?.textContent;
const removeButton = () =>
  screen.queryByRole<HTMLButtonElement>("button", {
    name: /^(Remove from queue|Keep queued message)/,
  })!;
const expectCancels = (sock: FakeSocket, count: number) =>
  expect(sock.frames("cancel_queued")).toHaveLength(count);
const lastSend = (sock: FakeSocket) => sock.frames("send_message").at(-1)!;
const typeDraft = (value = "current draft") => fireEvent.change(composer(), { target: { value } });
const remove = () => fireEvent.click(removeButton());
const confirm = () => fireEvent.click(document.querySelector(".queued-confirm-action")!);
const removeFrame = (msg: Message) => ({
  type: "message_removed",
  workspaceId: session.id,
  messageId: msg.id,
});

function expectDraft(value: string, restored = false, preview?: string) {
  expect(composer().value).toBe(value);
  expect(document.querySelectorAll(".image-preview-item")).toHaveLength(restored ? 1 : 0);
  expect(quotePreview()).toBe(preview ?? (restored ? original.content : undefined));
}

const queuedUpdate = (patch: Parameters<typeof messageDoneFrame>[2]) =>
  messageDoneFrame(session.id, queued.id, { content: queued.content, queuedFor: null, ...patch });
const dispatchQueued = (sock: FakeSocket) => receive(sock, queuedUpdate({ status: "dispatching" }));

function boot(
  messages: Message[] = [original, queued],
  options: { workspaces?: Workspace[]; sendReceipt?: boolean } = {},
) {
  localStorage.setItem("activeWsId", session.id);
  const { workspaces = [session], sendReceipt = false } = options;
  const { sock } = mountStateApp(initFrame(workspaces, { sendReceipt }));
  receive(sock, messagePage(session.id, messages));
  advanceTime(20);
  return { sock };
}

function receiveCancel(sock: FakeSocket, cancelled: boolean, msg = queued, complete = true) {
  const request = sock.frames("cancel_queued").at(-1)!;
  if (cancelled) sock.receive(removeFrame(msg));
  sock.receive({
    type: "cancel_queued_result",
    requestId: request.requestId,
    workspaceId: session.id,
    messageId: msg.id,
    cancelled,
    ...(cancelled && complete && { message: msg }),
  });
}
const answerCancel = (...args: Parameters<typeof receiveCancel>) =>
  flushEffects(() => receiveCancel(...args));

const pressEnter = () => flushEffects(() => fireEvent.keyDown(composer(), { key: "Enter" }));
function settleSend(sock: FakeSocket, message?: string) {
  const requestId = lastSend(sock).requestId;
  const frame = message
    ? { type: "error", requestId, message }
    : { type: "send_receipt", requestId };
  return flushEffects(() => sock.receive(frame));
}
const across = { workspaces: [session, other], sendReceipt: true };
const waitForCancelTimeout = () => flushEffects(() => vi.advanceTimersByTime(10_000));

beforeEach(setupProjectApp);
afterEach(resetProjectApp);

it("steers only with live queue eligibility and the target turn, without changing the draft", () => {
  const { sock } = boot([queued]);
  using record = vi.spyOn(telemetry, "recordTelemetry");
  const steer = () =>
    screen.queryByRole<HTMLButtonElement>("button", { name: "Send into current turn" });
  const runtime = (steerTurnId: string | null) => ({
    type: "agent_updated",
    workspaceId: session.id,
    agent: { ...alpha, steerTurnId },
  });
  const patch = (fields: Parameters<typeof queuedUpdate>[0]) =>
    queuedUpdate({ status: "queued", queuedFor: alpha.id, ...fields });
  receive(sock, runtime("turn-1"));
  expect(steer()).toBeNull();
  receive(sock, patch({ canPromote: true }));
  typeDraft();
  remove();
  expect(steer()).toBeNull();
  fireEvent.keyDown(document, { key: "Escape" });
  const attempt = () => {
    fireEvent.click(steer()!);
    expect(steer()?.disabled).toBe(true);
    expect(removeButton().disabled).toBe(true);
    fireEvent.click(steer()!);
    return sock.frames("steer_queued").at(-1)!;
  };
  const request = attempt();
  expect(sock.frames("steer_queued")).toHaveLength(1);
  expect(request).toEqual({
    requestId: expect.any(String) as string,
    type: "steer_queued",
    workspaceId: session.id,
    messageId: queued.id,
    expectedTurnId: "turn-1",
  });
  const rejection = {
    ...request,
    type: "steer_queued_result",
    ok: false,
    error: "Turn already ended",
  };
  receive(sock, { ...rejection, expectedTurnId: "wrong" });
  expect(steer()?.disabled).toBe(true);
  receive(sock, rejection);
  expect(steer()?.disabled).toBe(false);
  expect(document.querySelector(".error-toast")?.textContent).toContain("Turn already ended");
  expectDraft("current draft");
  expect(record.mock.calls.flat()).toEqual(["chat.steer_queued"]);

  steer()!.focus();
  receive(sock, runtime(null));
  expect(steer()).toBeNull();
  expect(document.activeElement?.getAttribute("aria-hidden")).not.toBe("true");
  receive(sock, runtime("turn-2"));
  const accepted = attempt();
  expect(accepted.expectedTurnId).toBe("turn-2");
  receive(sock, { ...accepted, type: "steer_queued_result", ok: true });
  expect(document.querySelector(".queued-label")?.textContent).toBe("queued");
  const dispatching = {
    ...queued,
    status: "dispatching",
    steering: true,
    pendingDelivery: "sending",
  } as const;
  receive(sock, patch(dispatching));
  const steering = () => document.querySelector(".queued-badge")?.textContent;
  expect(steering()).toBe("steering");
  expect(removeButton()).toBeNull();
  expect(steer()).toBeNull();
  expect(screen.queryByText("Sending…")).toBeNull();

  act(() => sock.drop());
  const reconnect = (room: Workspace, row: Message) => {
    advanceTime(2_000);
    const socket = latestSocket();
    act(() => openSocket(socket, initFrame([room])));
    receive(socket, messagePage(room.id, [row]));
    return socket;
  };
  const replacement = reconnect(session, dispatching);
  expect(steering()).toBe("steering");
  expect(replacement.frames("steer_queued")).toEqual([]);
  receive(replacement, runtime("turn-3"), patch({ steering: false }));
  expect(steer()).toBeNull();
  expect(steering()).toContain("queued");
  receive(replacement, patch({ canPromote: true }));
  fireEvent.click(steer()!);
  act(() => replacement.drop());
  expect(steer()).toBeNull();
  expect(document.querySelector(".error-toast")?.textContent).toContain(
    "Could not confirm steering",
  );
  const reconnected = reconnect(
    { ...session, agents: [runtime("turn-4").agent] },
    { ...queued, canPromote: true },
  );
  expect(steer()?.disabled).toBe(false);
  expect(reconnected.frames("steer_queued")).toEqual([]);
});

describe("picked quote", () => {
  it.each(["accepted", "not_sent", "rejected"])(
    "handles a carried quote on %s",
    async (outcome) => {
      const { sock } = boot([original], across);
      using record = vi.spyOn(telemetry, "recordTelemetry");
      vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:source-draft");
      typeDraft("Source draft");
      fireEvent.change(document.querySelector('input[type="file"]')!, {
        target: { files: [new File(["image"], "source.png", { type: "image/png" })] },
      });
      pickQuote(original);
      open(other);
      expectDraft("", false, original.content);
      typeDraft("Destination draft");
      if (outcome === "not_sent") sock.close();
      await pressEnter();
      expect(record.mock.calls.flat()).toEqual([
        "chat.quote",
        "workspace.sidebar_switch",
        "chat.send_quote_cross",
      ]);
      if (outcome === "not_sent") expect(sock.frames("send_message")).toEqual([]);
      else {
        expect(lastSend(sock)).toMatchObject({
          workspaceId: other.id,
          content: "Destination draft",
          quote: queued.quote,
        });
        expect(lastSend(sock)).not.toHaveProperty("images");
        expect(lastSend(sock)).not.toHaveProperty("target");
        if (outcome === "rejected") vi.spyOn(console, "error").mockImplementation(() => {});
        await settleSend(sock, outcome === "rejected" ? "Send rejected" : undefined);
      }
      if (outcome === "accepted") expectDraft("");
      else {
        expect(document.querySelector(".error-toast")?.textContent).toContain(
          outcome === "rejected" ? "Send rejected" : "the message was not sent",
        );
        expectDraft("Destination draft", false, original.content);
      }
      open(session);
      expect(composer().value).toBe("Source draft");
      expect(document.querySelector(".image-preview-item img")?.getAttribute("alt")).toBe(
        "source.png",
      );
    },
  );

  it.each([
    ["text", original, "New draft"],
    ["local quote", alternate, "Sent text"],
    ["other quote", otherReply, ""],
  ] as const)("preserves a %s edit on a late receipt", async (edit, selected, remaining) => {
    const { sock } = boot([original, alternate], across);
    using record = vi.spyOn(telemetry, "recordTelemetry");
    pickQuote(original);
    typeDraft("Sent text");
    await pressEnter();
    expect(record.mock.calls).toEqual([["chat.quote"], ["chat.send_quote_same"]]);
    if (edit === "other quote") {
      open(other);
      receive(sock, messagePage(other.id, [otherReply]));
    }
    if (edit === "text") typeDraft(remaining);
    else pickQuote(selected);
    await settleSend(sock);
    if (edit === "other quote") open(session);
    expectDraft(remaining, false, selected.content);
  });
});

describe("queued message draft restore", () => {
  it.each(["same", "cross", "unknown"] as const)(
    "restores a queued quote with %s origin",
    async (scope) => {
      const target = agent("target", { isDefault: false });
      const payload = quotePayloads[scope];
      const restored = { ...queued, quote: payload, content: "follow up", queuedFor: target.id };
      const workspaces = [{ ...session, agents: [alpha, target] }, other];
      const { sock } = boot([original, restored], { workspaces });
      using record = vi.spyOn(telemetry, "recordTelemetry");
      remove();
      expectCancels(sock, 1);
      expectDraft("");
      await answerCancel(sock, true, restored);
      expectDraft(restored.content, true, payload.content);
      expect(document.activeElement).toBe(composer());
      const image = document.querySelector<HTMLImageElement>(".image-preview-item img")!;
      expect(image.getAttribute("src")).toBe("uploads/diagram.png");
      expect(image.alt).toBe("diagram.png");
      expect(document.querySelector(".quote-bar-content")?.tagName).toBe(
        scope === "cross" ? "DIV" : "BUTTON",
      );
      expect(document.querySelector(".quote-bar-agent")?.textContent).toContain(
        scope === "cross" ? beta.name : alpha.name,
      );
      await pressEnter();
      expect(lastSend(sock)).toMatchObject({
        workspaceId: session.id,
        content: restored.content,
        images: restored.images,
        target: target.id,
        quote: payload,
      });
      expect(record.mock.calls.flat()).toEqual([
        "chat.cancel_queued",
        scope === "unknown" ? "chat.send" : `chat.send_quote_${scope}`,
      ]);
    },
  );

  it("preserves the recovered recipient for one send despite a different workspace lock", async () => {
    const lock = agent("beta", { name: "Beta", isDefault: false });
    const restored = { ...queued, content: "follow up" };
    const { sock } = boot([original, restored], {
      workspaces: [{ ...session, agents: [alpha, lock] }],
    });
    fireEvent.click(document.querySelector(".target-select-btn")!);
    fireEvent.click(within(document.querySelector(".target-select-popover")!).getByText("Beta"));
    remove();
    await answerCancel(sock, true, restored);
    await pressEnter();
    expect(lastSend(sock)).toMatchObject({
      content: restored.content,
      target: alpha.id,
      quote: restored.quote,
      images: restored.images,
    });
    typeDraft("ordinary");
    await pressEnter();
    expect(lastSend(sock)).toMatchObject({ content: "ordinary", target: lock.id });
  });
  it.each(["Keep button", "Escape from badge", "Escape from document"])(
    "closes the conflict without losing the queue, draft or focus (%s)",
    (action) => {
      const { sock } = boot();
      const badge = document.querySelector(".queued-badge")!;
      const choice = document.querySelector<HTMLButtonElement>(".queued-confirm-action")!;
      const expectDisclosure = (open: boolean) => {
        expect(badge.classList.contains("queued-badge-confirm")).toBe(open);
        expect(choice.getAttribute("aria-hidden")).toBe(String(!open));
        expect(choice.tabIndex).toBe(open ? 0 : -1);
      };
      expectDisclosure(false);
      typeDraft();
      remove();
      expectDisclosure(true);
      expect(document.activeElement).toBe(choice);

      if (action === "Keep button")
        fireEvent.click(
          document.querySelector('.queued-cancel[title="Keep queued message and composer draft"]')!,
        );
      else fireEvent.keyDown(action === "Escape from badge" ? badge : document, { key: "Escape" });
      expectDisclosure(false);
      expect(document.activeElement).toBe(removeButton());
      expectCancels(sock, 0);
      expect(composer().value).toBe("current draft");
      expect(document.querySelector(".queued-label")?.textContent).toBe("queued");
    },
  );

  it("dismisses the conflict without restoring if dispatch starts before confirmation", () => {
    const { sock } = boot();
    typeDraft();
    remove();
    expect(document.querySelector(".queued-label")?.textContent).toBe("!");

    dispatchQueued(sock);
    expect(document.querySelector(".queued-badge")).toBeNull();
    expectCancels(sock, 0);
    expect(composer().value).toBe("current draft");
  });

  it.each([false, true])(
    "does not restore when the server refuses cancellation (existing draft: %s)",
    async (hasDraft) => {
      const { sock } = boot();
      if (hasDraft) typeDraft();
      remove();
      if (hasDraft) confirm();
      expectCancels(sock, 1);
      dispatchQueued(sock);
      await answerCancel(sock, false);
      expectDraft(hasDraft ? "current draft" : "");
    },
  );

  it.each([false, true])(
    "keeps an edit in the same batch as a cancellation receipt (quote: %s)",
    async (pick) => {
      const { sock } = boot([original, alternate, queued]);
      remove();
      await flushEffects(() => {
        if (pick) pickQuote(alternate);
        else typeDraft("New draft");
        receiveCancel(sock, true);
      });
      expectDraft(pick ? "" : "New draft", false, pick ? alternate.content : undefined);
      expect(document.querySelector(".info-toast")?.textContent).toContain("Newer draft kept");
      if (pick) typeDraft("New draft");
      await pressEnter();
      if (pick) expect(lastSend(sock)).toMatchObject({ quote: { messageId: alternate.id } });
      expectDraft(queued.content, true);
    },
  );

  it("confirms replacement of a draft and protects it from an older send receipt", async () => {
    const { sock } = boot([original, queued], { sendReceipt: true });
    typeDraft();
    await pressEnter();
    remove();
    expectCancels(sock, 0);
    confirm();
    expectCancels(sock, 1);
    expectDraft("current draft");
    await answerCancel(sock, true);
    expectDraft(queued.content, true);
    await settleSend(sock);
    expectDraft(queued.content, true);
  });

  it.each(["before", "after"])("scopes a confirmed recovery ACK %s switching", async (order) => {
    const { sock } = boot([original, alternate, queued], across);
    pickQuote(alternate);
    remove();
    expectCancels(sock, 0);
    confirm();
    if (order === "before") {
      await answerCancel(sock, true);
      expectDraft(queued.content, true);
    }
    open(other);
    expect(composer().value).toBe("");
    receive(sock, messagePage(other.id, [otherReply]));
    typeDraft("Other draft");
    pickQuote(otherReply);
    if (order === "after") await answerCancel(sock, true);
    expectDraft("Other draft", false, otherReply.content);
    open(session);
    expect(quotePreview()).toBe(otherReply.content);
    dismissQuote();
    expectDraft(queued.content, true);
    dismissQuote();
    expect(quotePreview()).toBeUndefined();
    open(other);
    expectDraft("Other draft");
  });

  it("keeps the active quote when a notification switches sessions in the cancel receipt batch", async () => {
    const sw = new EventTarget();
    const url = location.href;
    Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: sw });
    try {
      const { sock } = boot([original, alternate, queued], across);
      pickQuote(alternate);
      remove();
      confirm();
      await flushEffects(() => {
        sw.dispatchEvent(
          new MessageEvent("message", { data: { type: "yaat.open-workspace", wsId: other.id } }),
        );
        receiveCancel(sock, true);
      });
      expect(localStorage.getItem("activeWsId")).toBe(other.id);
      expectDraft("", false, alternate.content);
      open(session);
      expectDraft(queued.content, true, alternate.content);
      await pressEnter();
      expect(lastSend(sock)).toMatchObject({ quote: { messageId: alternate.id } });
      await settleSend(sock);
      expectDraft("", false, original.content);
    } finally {
      Reflect.deleteProperty(navigator, "serviceWorker");
      history.replaceState(null, "", url);
    }
  });

  it.each(["timeout", "disconnect", "unconfirmed"])(
    "keeps the correct draft after %s",
    async (loss) => {
      const { sock } = boot();
      const removed = loss !== "unconfirmed";
      if (!removed) typeDraft();
      remove();
      if (removed) receive(sock, removeFrame(queued));
      else confirm();
      if (loss === "disconnect") await flushEffects(() => sock.drop());
      else await waitForCancelTimeout();
      expectDraft(removed ? queued.content : "current draft", removed);
      if (!removed)
        expect(document.querySelector(".error-toast")?.textContent).toContain(
          "Queue cancellation is unconfirmed",
        );
    },
  );

  it.each(["delivery", "forward"])(
    "cancels a project %s without restoring it as a draft",
    async (kind) => {
      const msg: Message =
        kind === "delivery"
          ? { ...queued, from: { workspaceId: "ws-lead", name: "Lead", role: "lead" } }
          : { ...queued, content: "", quote: undefined };
      const { sock } = boot([msg]);
      typeDraft();
      remove();
      expectCancels(sock, 1);
      if (kind === "delivery")
        expect(document.querySelector(".queued-label")?.textContent).toBe("queued");
      await answerCancel(sock, true, msg, false);
      expect(composer().value).toBe("current draft");
    },
  );

  it("clears a queued quote when the terminal patch arrives", () => {
    const { result, sock } = mountServerHook(initFrame([session]));
    receive(sock, messagePage(session.id, [queued]));
    receive(sock, queuedUpdate({ status: "done", quote: null }));
    expect(result.current.workspaces[0].messages[0].quote).toBeUndefined();
  });
});
