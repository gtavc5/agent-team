import { act, fireEvent, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Message, Workspace } from "../src/state/useServer";
import { FakeSocket, initFrame, messagePage } from "./fakeSocket";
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
const cancelFrames = (sock: FakeSocket) =>
  sock.frames().filter((frame) => frame.type === "cancel_queued");

function boot(
  messages: Message[] = [original, queued],
  options: { workspaces?: Workspace[]; sendReceipt?: boolean } = {},
) {
  localStorage.setItem("activeWsId", session.id);
  const mounted = mountStateApp(
    initFrame(options.workspaces ?? [session], { sendReceipt: options.sendReceipt === true }),
  );
  receive(mounted.sock, messagePage(session.id, messages));
  advanceTime(20);
  return mounted;
}

async function answerCancel(
  sock: FakeSocket,
  cancelled: boolean,
  message: Message = queued,
  includeMessage = true,
) {
  const request = cancelFrames(sock).at(-1)!;
  await act(async () => {
    if (cancelled) {
      sock.receive({ type: "message_removed", workspaceId: session.id, messageId: message.id });
    }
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

beforeEach(() => {
  vi.useFakeTimers();
  FakeSocket.instances = [];
  localStorage.clear();
  vi.stubGlobal("WebSocket", FakeSocket);
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("queued message draft restore", () => {
  it("restores text, mention, quote and uploaded images only after removal is confirmed", async () => {
    const { sock } = boot();
    fireEvent.click(removeButton());
    expect(cancelFrames(sock)).toHaveLength(1);
    expect(composer().value).toBe("");
    expect(document.querySelector(".quote-bar")).toBeNull();
    expect(document.querySelector(".image-preview-item")).toBeNull();

    await answerCancel(sock, true);
    expect(composer().value).toBe("@Alpha follow up");
    expect(document.activeElement).toBe(composer());
    expect(document.querySelector(".quote-bar-preview")?.textContent).toBe("The original answer");
    const image = document.querySelector<HTMLImageElement>(".image-preview-item img")!;
    expect(image.getAttribute("src")).toBe("uploads/diagram.png");
    expect(image.alt).toBe("diagram.png");

    await act(async () => {
      fireEvent.keyDown(composer(), { key: "Enter" });
      await Promise.resolve();
      await Promise.resolve();
    });
    const sent = sock
      .frames()
      .filter((frame) => frame.type === "send_message")
      .at(-1)!;
    expect(sent).toMatchObject({
      workspaceId: session.id,
      content: "@Alpha follow up",
      images: [{ name: "diagram.png", url: "uploads/diagram.png" }],
      quote: {
        messageId: "original",
        agentId: "a1",
        content: "The original answer",
        workspaceId: "w1",
      },
    });
  });

  it("replaces an existing draft only through the conflict confirmation", async () => {
    const { sock } = boot();
    fireEvent.change(composer(), { target: { value: "current draft" } });
    fireEvent.click(removeButton());
    expect(cancelFrames(sock)).toHaveLength(0);
    fireEvent.click(document.querySelector(".queued-confirm-action")!);
    expect(cancelFrames(sock)).toHaveLength(1);
    expect(composer().value).toBe("current draft");

    await answerCancel(sock, true);
    expect(composer().value).toBe("@Alpha follow up");
    expect(document.querySelector(".quote-bar-preview")?.textContent).toBe("The original answer");
    expect(document.querySelectorAll(".image-preview-item")).toHaveLength(1);
  });

  it("keeps the conflict action inaccessible at rest and restores cancel focus on collapse", () => {
    const { sock } = boot();
    const badge = document.querySelector(".queued-badge")!;
    const confirm = document.querySelector<HTMLButtonElement>(".queued-confirm-action")!;
    expect(badge.classList.contains("queued-badge-confirm")).toBe(false);
    expect(confirm.getAttribute("aria-hidden")).toBe("true");
    expect(confirm.tabIndex).toBe(-1);

    fireEvent.change(composer(), { target: { value: "current draft" } });
    fireEvent.click(removeButton());
    expect(badge.classList.contains("queued-badge-confirm")).toBe(true);
    expect(confirm.getAttribute("aria-hidden")).toBe("false");
    expect(confirm.tabIndex).toBe(0);
    expect(document.activeElement).toBe(confirm);

    fireEvent.keyDown(document, { key: "Escape" });
    expect(badge.classList.contains("queued-badge-confirm")).toBe(false);
    expect(confirm.getAttribute("aria-hidden")).toBe("true");
    expect(confirm.tabIndex).toBe(-1);
    expect(document.activeElement).toBe(removeButton());
    expect(cancelFrames(sock)).toHaveLength(0);
  });

  it("keeps the current draft and queued message when conflict is aborted", () => {
    const { sock } = boot();
    fireEvent.change(composer(), { target: { value: "current draft" } });
    for (const escape of [false, true]) {
      fireEvent.click(removeButton());
      if (escape) fireEvent.keyDown(document.querySelector(".queued-badge")!, { key: "Escape" });
      else {
        fireEvent.click(
          document.querySelector<HTMLButtonElement>(
            '.queued-cancel[title="Keep queued message and composer draft"]',
          )!,
        );
      }
      expect(cancelFrames(sock)).toHaveLength(0);
      expect(composer().value).toBe("current draft");
      expect(document.querySelector(".queued-label")?.textContent).toBe("queued");
    }
  });

  it("dismisses the conflict without restoring if dispatch starts before confirmation", () => {
    const { sock } = boot();
    fireEvent.change(composer(), { target: { value: "current draft" } });
    fireEvent.click(removeButton());
    expect(document.querySelector(".queued-label")?.textContent).toBe("!");

    receive(
      sock,
      messageDoneFrame(session.id, queued.id, {
        status: "dispatching",
        content: queued.content,
        queuedFor: null,
      }),
    );
    expect(document.querySelector(".queued-badge")).toBeNull();
    expect(cancelFrames(sock)).toHaveLength(0);
    expect(composer().value).toBe("current draft");
  });

  it.each([false, true])(
    "does not restore when the server refuses cancellation (existing draft: %s)",
    async (hasDraft) => {
      const { sock } = boot();
      if (hasDraft) fireEvent.change(composer(), { target: { value: "current draft" } });
      fireEvent.click(removeButton());
      if (hasDraft) fireEvent.click(document.querySelector(".queued-confirm-action")!);
      expect(cancelFrames(sock)).toHaveLength(1);
      receive(
        sock,
        messageDoneFrame(session.id, queued.id, {
          status: "dispatching",
          content: queued.content,
          queuedFor: null,
        }),
      );
      await answerCancel(sock, false);
      expect(composer().value).toBe(hasDraft ? "current draft" : "");
      expect(document.querySelector(".quote-bar")).toBeNull();
      expect(document.querySelector(".image-preview-item")).toBeNull();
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
    expect(composer().value).toBe("@Alpha follow up");
    expect(document.querySelector(".quote-bar-preview")?.textContent).toBe("The original answer");
    expect(document.querySelectorAll(".image-preview-item")).toHaveLength(1);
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
    expect(composer().value).toBe("@Alpha follow up");
    expect(document.querySelector(".quote-bar-preview")?.textContent).toBe("The original answer");
    expect(document.querySelectorAll(".image-preview-item")).toHaveLength(1);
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
      fireEvent.change(composer(), { target: { value: "Other draft" } });
      if (!ackFirst) await answerCancel(sock, true);

      expect(composer().value).toBe("Other draft");
      expect(document.querySelector(".quote-bar")).toBeNull();
      expect(document.querySelector(".image-preview-item")).toBeNull();
      open("Queue restore");
      expect(composer().value).toBe("@Alpha follow up");
      expect(document.querySelector(".quote-bar-preview")?.textContent).toBe("The original answer");
      expect(document.querySelectorAll(".image-preview-item")).toHaveLength(1);
      open("Other");
      expect(composer().value).toBe("Other draft");
      expect(document.querySelector(".quote-bar")).toBeNull();
      expect(document.querySelector(".image-preview-item")).toBeNull();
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
    const sent = sock
      .frames()
      .filter((frame) => frame.type === "send_message")
      .at(-1)!;
    expect(sent).toMatchObject({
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
      receive(sock, { type: "message_removed", workspaceId: session.id, messageId: queued.id });
      if (loss === "disconnect") {
        act(() => sock.drop());
        await act(async () => Promise.resolve());
      } else {
        await act(async () => {
          vi.advanceTimersByTime(10_000);
          await Promise.resolve();
        });
      }
      expect(composer().value).toBe("@Alpha follow up");
      expect(document.querySelector(".quote-bar-preview")?.textContent).toBe("The original answer");
    },
  );

  it("reports an unconfirmed cancellation without a removal and keeps the draft", async () => {
    boot();
    fireEvent.change(composer(), { target: { value: "current draft" } });
    fireEvent.click(removeButton());
    fireEvent.click(document.querySelector(".queued-confirm-action")!);
    await act(async () => {
      vi.advanceTimersByTime(10_000);
      await Promise.resolve();
    });
    expect(composer().value).toBe("current draft");
    expect(document.querySelector(".error-toast")?.textContent).toContain(
      "Queue cancellation is unconfirmed",
    );
  });

  it("cancels project deliveries and forwards without treating them as composer drafts", async () => {
    const delivery = {
      ...queued,
      from: { workspaceId: "ws-lead", name: "Lead", role: "lead" as const },
    };
    const first = boot([delivery]);
    fireEvent.change(composer(), { target: { value: "current draft" } });
    fireEvent.click(removeButton());
    expect(cancelFrames(first.sock)).toHaveLength(1);
    expect(document.querySelector(".queued-label")?.textContent).toBe("queued");
    await answerCancel(first.sock, true, delivery, false);
    expect(composer().value).toBe("current draft");
    first.view.unmount();

    const forwarded = { ...queued, content: "", quote: undefined };
    const second = boot([forwarded]);
    fireEvent.change(composer(), { target: { value: "current draft" } });
    fireEvent.click(removeButton());
    expect(cancelFrames(second.sock)).toHaveLength(1);
    await answerCancel(second.sock, true, forwarded, false);
    expect(composer().value).toBe("current draft");
  });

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
