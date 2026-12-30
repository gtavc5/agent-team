import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { userEvent } from "vitest/browser";
import { WebShell } from "../../src/panels/WebShell";
import { themedViewport } from "../helpers/browser";
import "../../src/styles.css";

class FakeTerminalSocket {
  static readonly OPEN = 1;
  static latest: FakeTerminalSocket | null = null;
  readonly readyState = FakeTerminalSocket.OPEN;
  readonly sent: Array<Record<string, unknown>> = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: MessageEvent<string>) => void) | null = null;
  onclose: (() => void) | null = null;

  constructor(_url: string | URL) {
    FakeTerminalSocket.latest = this;
    queueMicrotask(() => {
      this.onopen?.();
      this.receive({
        type: "ready",
        generation: "gen-1",
        writer: true,
        data: "hello webshell\r\n$ ",
      });
    });
  }

  send(raw: string) {
    this.sent.push(JSON.parse(raw) as Record<string, unknown>);
  }

  receive(payload: Record<string, unknown>) {
    this.onmessage?.(new MessageEvent("message", { data: JSON.stringify(payload) }));
  }

  close() {}
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  FakeTerminalSocket.latest = null;
  sessionStorage.clear();
  document.getElementById("root")?.remove();
  delete document.documentElement.dataset.theme;
});

it("supports terminal copy/paste shortcuts and panel-level paste forwarding", async () => {
  await themedViewport(900, 560, "light");
  vi.stubGlobal("WebSocket", FakeTerminalSocket);
  const originalClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  let clipboardText = "initial";
  const writeText = vi.fn((text: string) => {
    clipboardText = text;
    return Promise.resolve();
  });
  const readText = vi.fn(() => Promise.resolve(clipboardText));
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText, readText },
  });

  try {
    const root = document.createElement("div");
    root.id = "root";
    root.style.cssText = "position: fixed; inset: 0; display: flex;";
    document.body.append(root);

    render(
      <aside
        className="side-panel"
        tabIndex={-1}
        style={{ width: 640, height: 420, display: "flex" }}
      >
        <WebShell wsId="ws-test" />
      </aside>,
      { container: root },
    );

    await expect.poll(() => root.querySelector(".xterm-helper-textarea")).not.toBeNull();
    await expect
      .poll(() => root.querySelector<HTMLTextAreaElement>(".xterm-helper-textarea")?.readOnly)
      .toBe(false);

    // Drag-select "hello" on the first row, then right-click "webshell" outside the selection.
    const screen = root.querySelector<HTMLElement>(".xterm-screen")!;
    const box = screen.getBoundingClientRect();
    screen.dispatchEvent(
      new MouseEvent("mousedown", {
        bubbles: true,
        button: 0,
        detail: 1,
        clientX: box.left + 2,
        clientY: box.top + 8,
      }),
    );
    document.dispatchEvent(
      new MouseEvent("mousemove", {
        bubbles: true,
        buttons: 1,
        clientX: box.left + 44,
        clientY: box.top + 8,
      }),
    );
    document.dispatchEvent(
      new MouseEvent("mouseup", {
        bubbles: true,
        button: 0,
        clientX: box.left + 44,
        clientY: box.top + 8,
      }),
    );

    // Right-clicking another word outside the selection must not replace the selection.
    screen.dispatchEvent(
      new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        button: 2,
        clientX: box.left + 80,
        clientY: box.top + 8,
      }),
    );

    // Ctrl+Shift+C copies the xterm selection without sending ^C.
    await userEvent.keyboard("{Control>}{Shift>}C{/Shift}{/Control}");
    await expect.poll(() => clipboardText.trim()).toBe("hello");
    expect(clipboardText).not.toContain("webshell");
    expect(
      FakeTerminalSocket.latest!.sent.filter(
        (msg) => msg.type === "input" && msg.data === "\u0003",
      ),
    ).toHaveLength(0);

    // When focus sits on the outer SidePanel container, native copy still copies the xterm selection.
    const aside = root.querySelector<HTMLElement>(".side-panel")!;
    aside.focus();
    const copyData = new DataTransfer();
    aside.dispatchEvent(
      new ClipboardEvent("copy", { bubbles: true, cancelable: true, clipboardData: copyData }),
    );
    expect(copyData.getData("text/plain").trim()).toBe("hello");

    // Re-focus terminal and verify Ctrl+Shift+V pastes clipboard text into the PTY exactly once.
    root.querySelector<HTMLTextAreaElement>(".xterm-helper-textarea")!.focus();
    clipboardText = "echo copied";
    await userEvent.keyboard("{Control>}{Shift>}V{/Shift}{/Control}");
    await expect
      .poll(() =>
        FakeTerminalSocket.latest!.sent.filter(
          (msg) => msg.type === "input" && msg.data === "echo copied",
        ),
      )
      .toHaveLength(1);

    // With no active selection, Ctrl+C still sends SIGINT (^C) to the PTY.
    await userEvent.keyboard("{Control>}c{/Control}");
    await expect
      .poll(() =>
        FakeTerminalSocket.latest!.sent.filter(
          (msg) => msg.type === "input" && msg.data === "\u0003",
        ),
      )
      .toHaveLength(1);

    // When focus sits on the outer SidePanel container without a DOM selection, native paste reaches the shell once.
    aside.focus();
    const pasteData = new DataTransfer();
    pasteData.setData("text/plain", "ls -la");
    aside.dispatchEvent(
      new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: pasteData }),
    );
    await expect
      .poll(() =>
        FakeTerminalSocket.latest!.sent.filter(
          (msg) => msg.type === "input" && msg.data === "ls -la",
        ),
      )
      .toHaveLength(1);
    expect(document.activeElement).toBe(root.querySelector(".xterm-helper-textarea"));

    // Active DOM selection inside panel chrome blocks panel-level paste forwarding.
    const summary = root.querySelector("summary")!;
    const domSelection = window.getSelection()!;
    domSelection.selectAllChildren(summary);
    aside.focus();
    const blockedData = new DataTransfer();
    blockedData.setData("text/plain", "should-not-paste");
    aside.dispatchEvent(
      new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: blockedData }),
    );
    domSelection.removeAllRanges();
    expect(
      FakeTerminalSocket.latest!.sent.filter(
        (msg) => msg.type === "input" && msg.data === "should-not-paste",
      ),
    ).toHaveLength(0);
  } finally {
    if (originalClipboard) Object.defineProperty(navigator, "clipboard", originalClipboard);
    else delete (navigator as { clipboard?: unknown }).clipboard;
  }
});
