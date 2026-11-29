import { act, fireEvent, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Message, Workspace } from "../src/state/useServer";
import { type FakeSocket, initFrame, messagePage } from "./fakeSocket";
import { resetProjectApp, setupProjectApp } from "./helpers/projectApp";
import { agent, message, messageDoneFrame, workspace } from "./helpers/fixtures";
import { advanceTime, mountServerHook, mountStateApp, receive } from "./helpers/stateTestKit";

const alpha = agent("a1", { name: "Alpha", avatar: "A" });
const session = workspace("w1", { name: "Queue restore", agents: [alpha] });
const original = message("original", {
  agentId: "a1",
  content: "The original answer",
  timestamp: 1,
});
const queued = message("queued", {
  kind: "user",
  agentId: null,
  content: "@Alpha follow up",
  status: "queued",
  queuedFor: "a1",
  timestamp: 2,
  images: [{ name: "diagram.png", url: "uploads/diagram.png" }],
  forwardRef: {
    messageId: "original",
    fromAgent: "Alpha",
    fromAvatar: "A",
    preview: "The original answer",
  },
  quote: {
    messageId: "original",
    agentId: "a1",
    content: "The original answer",
    workspaceId: "w1",
  },
});

const composer = () => document.querySelector<HTMLTextAreaElement>("textarea.chat-input")!;
const removeButton = () =>
  document.querySelector<HTMLButtonElement>(".queued-cancel:not(.queued-confirm-action)")!;
const cancelFrames = (sock: FakeSocket) => sock.frames("cancel_queued");
const lastSend = (sock: FakeSocket) => sock.frames("send_message").at(-1)!;
const typeDraft = (value = "current draft") => fireEvent.change(composer(), { target: { value } });
const remove = () => fireEvent.click(removeButton());
const confirm = () => fireEvent.click(document.querySelector(".queued-confirm-action")!);
const removeFrame = (msg: Message) => ({
  type: "message_removed",
  workspaceId: session.id,
  messageId: msg.id,
});

function expectDraft(value: string, restored = false) {
  expect(composer().value).toBe(value);
  const images = document.querySelectorAll(".image-preview-item");
  if (restored) {
    expect(document.querySelector(".quote-bar-preview")?.textContent).toBe(original.content);
    expect(images).toHaveLength(1);
  } else {
    expect(document.querySelector(".quote-bar")).toBeNull();
    expect(images).toHaveLength(0);
  }
}

const dispatchQueued = (sock: FakeSocket) =>
  receive(
    sock,
    messageDoneFrame(session.id, queued.id, {
      status: "dispatching",
      content: queued.content,
      queuedFor: null,
    }),
  );

function boot(
  messages: Message[] = [original, queued],
  options: { workspaces?: Workspace[]; sendReceipt?: boolean } = {},
) {
  localStorage.setItem("activeWsId", session.id);
  const { sock } = mountStateApp(
    initFrame(options.workspaces ?? [session], { sendReceipt: options.sendReceipt === true }),
  );
  receive(sock, messagePage(session.id, messages));
  advanceTime(20);
  return { sock };
}

async function answerCancel(
  sock: FakeSocket,
  cancelled: boolean,
  message: Message = queued,
  includeMessage = true,
) {
  const request = cancelFrames(sock).at(-1)!;
  await act(async () => {
    if (cancelled) sock.receive(removeFrame(message));
    sock.receive({
      type: "cancel_queued_result",
      requestId: request.requestId,
      workspaceId: session.id,
      messageId: message.id,
      cancelled,
      ...(cancelled && includeMessage && { message }),
    });
    await Promise.resolve();
  });
}

async function pressEnter() {
  await act(async () => {
    fireEvent.keyDown(composer(), { key: "Enter" });
    await Promise.resolve();
    await Promise.resolve();
  });
}

const waitForCancelTimeout = () =>
  act(async () => {
    vi.advanceTimersByTime(10_000);
    await Promise.resolve();
  });

beforeEach(setupProjectApp);
afterEach(resetProjectApp);

describe("queued message draft restore", () => {
  it("restores text, mention, quote and uploaded images only after removal is confirmed", async () => {
    const { sock } = boot();
    remove();
    expect(cancelFrames(sock)).toHaveLength(1);
    expectDraft("");

    await answerCancel(sock, true);
    expectDraft(queued.content, true);
    expect(document.activeElement).toBe(composer());
    const image = document.querySelector<HTMLImageElement>(".image-preview-item img")!;
    expect(image.getAttribute("src")).toBe("uploads/diagram.png");
    expect(image.alt).toBe("diagram.png");

    await pressEnter();
    expect(lastSend(sock)).toMatchObject({
      workspaceId: session.id,
      content: queued.content,
      images: queued.images,
      quote: queued.quote,
    });
  });

  it("replaces an existing draft only through the conflict confirmation", async () => {
    const { sock } = boot();
    typeDraft();
    remove();
    expect(cancelFrames(sock)).toHaveLength(0);
    confirm();
    expect(cancelFrames(sock)).toHaveLength(1);
    expect(composer().value).toBe("current draft");

    await answerCancel(sock, true);
    expectDraft(queued.content, true);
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
      expect(cancelFrames(sock)).toHaveLength(0);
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
    expect(cancelFrames(sock)).toHaveLength(0);
    expect(composer().value).toBe("current draft");
  });

  it.each([false, true])(
    "does not restore when the server refuses cancellation (existing draft: %s)",
    async (hasDraft) => {
      const { sock } = boot();
      if (hasDraft) typeDraft();
      remove();
      if (hasDraft) confirm();
      expect(cancelFrames(sock)).toHaveLength(1);
      dispatchQueued(sock);
      await answerCancel(sock, false);
      expectDraft(hasDraft ? "current draft" : "");
    },
  );

  it("does not overwrite a draft typed while cancellation is pending", async () => {
    const { sock } = boot();
    fireEvent.click(removeButton());
    fireEvent.change(composer(), { target: { value: "newer draft" } });
    await answerCancel(sock, true);
    expect(composer().value).toBe("newer draft");
    expect(document.querySelector(".quote-bar")).toBeNull();

    await pressEnter();
    expectDraft(queued.content, true);
  });

  it("does not let an older send receipt clear a concurrently restored draft", async () => {
    const { sock } = boot([original, queued], { sendReceipt: true });
    fireEvent.change(composer(), { target: { value: "first draft" } });
    await pressEnter();
    const send = sock.frames().find((frame) => frame.type === "send_message")!;
    expect(composer().value).toBe("first draft");

    fireEvent.click(removeButton());
    fireEvent.click(document.querySelector(".queued-confirm-action")!);
    await answerCancel(sock, true);
    expect(composer().value).toBe("@Alpha follow up");

    receive(sock, { type: "send_receipt", requestId: send.requestId });
    await act(async () => Promise.resolve());
    expectDraft(queued.content, true);
  });

  it.each([false, true])(
    "keeps complete drafts scoped by workspace (ack before switch: %s)",
    async (ackFirst) => {
      const other = workspace("w2", {
        name: "Other",
        agents: [agent("a2", { name: "Other Agent" })],
      });
      const { sock } = boot([original, queued], { workspaces: [session, other] });
      const open = (name: string) =>
        fireEvent.click(
          within(document.querySelector(".sidebar")!).getByText(name, { exact: true }),
        );
      fireEvent.click(removeButton());
      if (ackFirst) await answerCancel(sock, true);
      open("Other");
      typeDraft("Other draft");
      if (!ackFirst) await answerCancel(sock, true);

      expectDraft("Other draft");
      open("Queue restore");
      expectDraft(queued.content, true);
      open("Other");
      expectDraft("Other draft");
    },
  );

  it("restores an explicit target and the quote's source workspace", async () => {
    const beta = agent("b1", { name: "Beta", isDefault: false });
    const source = agent("source", { name: "Source" });
    const sourceWorkspace = workspace("w2", { name: "Source session", agents: [source] });
    const targeted = {
      ...queued,
      content: "follow up",
      queuedFor: "b1",
      forwardRef: {
        messageId: "source-reply",
        fromAgent: "Source",
        fromAvatar: "S",
        preview: "Source answer",
      },
      quote: {
        messageId: "source-reply",
        agentId: "source",
        content: "Source answer",
        workspaceId: "w2",
      },
    };
    const { sock } = boot([targeted], {
      workspaces: [{ ...session, agents: [alpha, beta] }, sourceWorkspace],
    });
    fireEvent.click(removeButton());
    await answerCancel(sock, true, targeted);

    expect(document.querySelector(".quote-bar-agent")?.textContent).toContain("Source");
    expect(document.querySelector(".quote-bar-content")?.tagName).toBe("DIV");
    await pressEnter();
    expect(lastSend(sock)).toMatchObject({
      content: "follow up",
      target: "b1",
      quote: { messageId: "source-reply", agentId: "source", workspaceId: "w2" },
    });
  });

  it.each(["timeout", "disconnect"] as const)(
    "restores after authoritative removal even if the reply is lost by %s",
    async (loss) => {
      const { sock } = boot();
      fireEvent.click(removeButton());
      receive(sock, removeFrame(queued));
      if (loss === "disconnect") {
        act(() => sock.drop());
        await act(async () => Promise.resolve());
      } else {
        await waitForCancelTimeout();
      }
      expect(composer().value).toBe("@Alpha follow up");
      expect(document.querySelector(".quote-bar-preview")?.textContent).toBe("The original answer");
    },
  );

  it("reports an unconfirmed cancellation without a removal and keeps the draft", async () => {
    boot();
    typeDraft();
    remove();
    confirm();
    await waitForCancelTimeout();
    expect(composer().value).toBe("current draft");
    expect(document.querySelector(".error-toast")?.textContent).toContain(
      "Queue cancellation is unconfirmed",
    );
  });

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
      expect(cancelFrames(sock)).toHaveLength(1);
      if (kind === "delivery")
        expect(document.querySelector(".queued-label")?.textContent).toBe("queued");
      await answerCancel(sock, true, msg, false);
      expect(composer().value).toBe("current draft");
    },
  );

  it("clears a queued quote when the terminal patch arrives", () => {
    const { result, sock } = mountServerHook(initFrame([session]));
    receive(sock, messagePage(session.id, [queued]));
    receive(
      sock,
      messageDoneFrame(session.id, queued.id, {
        status: "done",
        content: queued.content,
        queuedFor: null,
        quote: null,
      }),
    );
    expect(result.current.workspaces[0].messages[0].quote).toBeUndefined();
  });
});
