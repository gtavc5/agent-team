import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { FileOpenContext } from "../../src/ui/fileRef";
import { MdBlock } from "../../src/chat/markdown";
import { QuotaPanel } from "../../src/sidebar/QuotaPanel";
import { capturePageRegion } from "../../src/composer/regionCapture";
import { SelectionBar } from "../../src/composer/SelectionBar";
import type { ComposerDraftStore } from "../../src/composer/draftStore";
import type { PickItem } from "../../src/composer/multiSelect";
import type { VoiceRecorderController } from "../../src/composer/useVoiceRecorder";
import { CodeView } from "../../src/documents/CodeView";
import { DiffView } from "../../src/panels/ChangesView";
import { SidePanel } from "../../src/panels/SidePanel";
import { clearUsageOverviewCache } from "../../src/usage/UsageDashboard";
import { initFrame } from "../fakeSocket";
import {
  box,
  button,
  cleanupSocketApp,
  get,
  mountSocketApp,
  socketReceiver,
} from "../helpers/appBrowserKit";
import { nextPaint, themedViewport } from "../helpers/browser";
import { agent, message, objective, project, quotaReading, workspace } from "../helpers/fixtures";
import { overviewResponse } from "../usageFixtures";
import "../../src/styles.css";

afterEach(() => {
  vi.restoreAllMocks();
  clearUsageOverviewCache();
  cleanupSocketApp();
  cleanup();
});

const idleVoice: VoiceRecorderController = {
  phase: "idle",
  requesting: false,
  finishMode: "draft",
  elapsedSec: 0,
  levels: [],
  error: null,
  canRetry: false,
  pending: false,
  start: () => {},
  cancel: () => {},
  finish: () => {},
  retry: () => {},
  dismissError: () => {},
};

function selectionBarProps(
  picks: PickItem[],
  overrides: Partial<Parameters<typeof SelectionBar>[0]> = {},
): Parameters<typeof SelectionBar>[0] {
  const ws = workspace("ws-strip-test", { agents: [agent("a")] });
  const store = {
    getSnapshot: () => ({ text: "", note: "", asideScope: null }),
    isAsideInviting: false,
  } as unknown as ComposerDraftStore;
  return {
    picks,
    activeIntent: "ask",
    onSelectIntent: () => {},
    editingPick: null,
    onCancelEdit: () => {},
    adjustEdge: null,
    onSetAdjustEdge: () => {},
    liveExcerpt: null,
    canUndo: false,
    onUndo: () => {},
    trayOpen: false,
    onToggleTray: () => {},
    onRecolor: () => {},
    onRemove: () => {},
    onMove: () => {},
    onExpandBlock: () => {},
    onExpandWhole: () => {},
    onJump: () => {},
    onClear: () => {},
    onExit: () => {},
    onSendNow: () => {},
    canSend: picks.length > 0,
    disabled: false,
    recipient: null,
    workspace: ws,
    asides: [],
    draftTarget: { key: ws.id, workspaceId: ws.id },
    store,
    voice: idleVoice,
    ...overrides,
  };
}

function dragOverlayBox(overlay: HTMLElement, rect: DOMRect) {
  const x1 = Math.round(rect.left + 6);
  const y1 = Math.round(rect.top + 6);
  const x2 = Math.round(rect.right - 6);
  const y2 = Math.round(rect.bottom - 6);
  overlay.dispatchEvent(
    new PointerEvent("pointerdown", {
      bubbles: true,
      cancelable: true,
      button: 0,
      pointerId: 1,
      pointerType: "mouse",
      clientX: x1,
      clientY: y1,
    }),
  );
  overlay.dispatchEvent(
    new PointerEvent("pointermove", {
      bubbles: true,
      cancelable: true,
      button: 0,
      pointerId: 1,
      pointerType: "mouse",
      clientX: x2,
      clientY: y2,
    }),
  );
  overlay.dispatchEvent(
    new PointerEvent("pointerup", {
      bubbles: true,
      cancelable: true,
      button: 0,
      pointerId: 1,
      pointerType: "mouse",
      clientX: x2,
      clientY: y2,
    }),
  );
  return { left: x1, top: y1, width: x2 - x1, height: y2 - y1 };
}

it("captures the visible Diff row without the chat under a floating drawer", async () => {
  await page.viewport(1180, 740);
  const { container } = render(
    <div className="workspace-body" style={{ position: "fixed", inset: 0 }}>
      <div className="message" id="msg-old" style={{ position: "absolute", inset: 0 }}>
        <p>Unrelated chat</p>
      </div>
      <SidePanel
        title="Changes"
        kind="wide"
        maximized={false}
        width={null}
        onWidth={() => {}}
        onMaximize={() => {}}
        onClose={() => {}}
        flush
      >
        <div className="files-panel">
          <div className="fp-bar">
            <span className="fp-path">client.ts</span>
          </div>
          <div className="fp-body">
            <DiffView
              lang={null}
              diff={{
                path: "client.ts",
                diff: "@@ -1 +1 @@\n-before\n+after\n unchanged",
                binary: false,
                truncated: false,
              }}
            />
          </div>
        </div>
      </SidePanel>
    </div>,
  );
  const row = container.querySelector(".diff-add")!;
  await Promise.all(container.getAnimations({ subtree: true }).map((a) => a.finished));
  const r = row.getBoundingClientRect();
  const hidden = container.querySelector("p")!;
  Object.assign(hidden.style, { position: "fixed", left: r.left + "px", top: r.top + "px" });
  const item = await capturePageRegion(
    { left: r.left + 10, top: r.top + 4, width: 150, height: r.height - 8 },
    container,
    "fix",
    [],
    [],
  );
  expect(item?.messageId).toBe("__page__");
  expect(item?.region?.surface).toContain("Diff");
  expect(item?.markdown).toContain("after");
  expect(item?.markdown).toContain("client.ts");
  expect(item?.markdown).not.toContain("before");
  expect(JSON.stringify(item)).not.toContain("Unrelated chat");
  expect(
    item?.region?.dump?.elements.some((el) => el.styles.display && el.classes.includes("diff-add")),
  ).toBe(true);
  expect(item?.region?.dump?.html.join("")).toContain("after");
});

it("captures the mobile quota drawer without an icon crop or the chat and draft behind it", async () => {
  await page.viewport(390, 844);
  const now = Date.now();
  const { container, getByRole } = render(
    <>
      <div className="message" style={{ position: "fixed", left: 24, top: 20 }}>
        Hidden chat
      </div>
      <div className="input-area" style={{ position: "fixed", left: 24, top: 20 }}>
        <textarea defaultValue="Hidden draft" />
      </div>
      <div className="sidebar sidebar-open">
        <QuotaPanel quota={quotaReading(now)} now={now} connected sidebarOpen />
      </div>
    </>,
  );
  const quota = getByRole("button", { name: "Quota" });
  await quota.querySelector("img")!.decode();
  await Promise.all(container.getAnimations({ subtree: true }).map((a) => a.finished));
  const pick = await capturePageRegion(box(quota), container, "fix", [], []);
  expect(pick?.markdown).toContain("Quota");
  expect(pick?.region?.surface).toBe("Sidebar");
  expect(pick?.region?.file).toBeUndefined();
  expect(JSON.stringify(pick)).not.toMatch(/Hidden chat|Hidden draft/);
});

it("cites the source without rendering another full image beside an attached crop", async () => {
  const src = "/icons/icon-192.png";
  const { container, rerender } = render(<MdBlock>{`![App artwork](${src})`}</MdBlock>);
  const image = container.querySelector("img")!;
  image.style.width = "32px";
  await image.decode();
  const pick = await capturePageRegion(box(image), container, "ask", [], []);
  expect(pick?.region?.file).toBeInstanceOf(File);
  expect(pick?.markdown).toContain(src);
  rerender(
    <FileOpenContext.Provider
      value={() => {
        throw new Error("Unexpected workspace navigation");
      }}
    >
      <MdBlock>{pick!.markdown}</MdBlock>
    </FileOpenContext.Provider>,
  );
  expect(container.querySelector("[role=button]")).toBeNull();
  expect(container.textContent).toContain("App artwork");
  expect(container.querySelector("img")).toBeNull();
});

it("preserves source pixels across letterboxing and omits inline image bytes from the snapshot", async () => {
  const canvas = document.createElement("canvas");
  canvas.width = 4096;
  canvas.height = 2048;
  const ctx = canvas.getContext("2d")!;
  ctx.fillStyle = "#ed2711";
  ctx.fillRect(1024, 512, 2048, 1024);
  const { container } = render(
    <div id="msg-a" className="message">
      <button className="md-image-btn">
        <img
          style={{ width: 256, height: 256, objectFit: "contain" }}
          src={canvas.toDataURL()}
          alt="Diagram"
        />
      </button>
    </div>,
  );
  const img = container.querySelector("img")!;
  await img.decode();
  const r = img.getBoundingClientRect();
  const pick = await capturePageRegion(
    { left: r.left + 64, top: r.top + 96, width: 128, height: 64 },
    container,
    "ask",
    [agent("a")],
    [message("a")],
  );
  expect(pick?.messageId).toBe("a");
  expect(pick?.region?.crop).toEqual({ x: 0.25, y: 0.25, width: 0.5, height: 0.5 });
  expect(JSON.stringify(pick)).not.toContain("base64,");
  const file = pick!.region!.file!;
  expect(file.type).toBe("image/png");
  const bitmap = await createImageBitmap(file);
  expect([bitmap.width, bitmap.height]).toEqual([2048, 1024]);
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(bitmap, 0, 0);
  bitmap.close();
  for (const [x, y] of [
    [0, 0],
    [2047, 1023],
  ])
    expect([...ctx.getImageData(x, y, 1, 1).data]).toEqual([237, 39, 17, 255]);
});

it("excludes clipped messages, credentials, preview grants and selection chrome", async () => {
  const { container } = render(
    <>
      <div className="messages" style={{ height: 40, overflow: "auto" }}>
        <div className="message" style={{ paddingTop: 55 }}>
          Clipped content
        </div>
      </div>
      <div className="input-area">
        <button>Send</button>
        <input type="password" defaultValue="password-marker" />
        <a href="/html-preview/grant-marker">File</a>
        <span className="pick-shell">Selection overlay</span>
      </div>
    </>,
  );
  const r = container.querySelector(".input-area")!.getBoundingClientRect();
  const pick = await capturePageRegion(
    { left: r.left, top: r.top + 5, width: r.width, height: r.height },
    container,
    "ask",
    [],
    [],
  );
  expect(pick?.markdown).toContain("Send");
  expect(pick?.region?.dump?.html.join("")).toContain("File");
  expect(JSON.stringify(pick)).not.toMatch(
    /Clipped content|password-marker|grant-marker|Selection overlay/,
  );
});

it("captures only the selected source lines after scrolling a file", async () => {
  const { container } = render(
    <div className="files-panel" style={{ height: 100 }}>
      <CodeView
        lang={null}
        target={{ path: "notes.txt", line: 30 }}
        content={Array.from({ length: 60 }, (_, n) => `source-${n + 1}.`).join("\n")}
      />
    </div>,
  );
  const mark = container.querySelector(".code-mark")!.getBoundingClientRect();
  const pick = await capturePageRegion(
    { left: mark.left, top: mark.top + 4, width: mark.width, height: mark.height - 8 },
    container,
    "ask",
    [],
    [],
  );
  expect(pick?.markdown).toContain("source-30.");
  expect(pick?.region?.dump?.html.join("")).toContain("source-30.");
  expect(JSON.stringify(pick)).not.toMatch(/source-(1|29|31|60)\./);
});

it("keeps offscreen code out of both the boxed message and its DOM snapshot", async () => {
  const { container } = render(
    <div className="message-content">
      <pre>
        <code>{"visible\n" + "middle\n".repeat(80) + "outside"}</code>
      </pre>
    </div>,
  );
  const range = document.createRange();
  const code = container.querySelector("code")!;
  range.setStart(code.firstChild!, 0);
  range.setEnd(code.firstChild!, 7);
  const r = range.getBoundingClientRect();
  const pick = await capturePageRegion(
    { left: r.x, top: r.y + 2, width: r.width, height: r.height - 4 },
    container,
    "ask",
    [],
    [],
  );
  expect(pick?.markdown).toContain("visible");
  expect(pick?.region?.dump?.html.join("")).toContain("visible");
  expect(JSON.stringify(pick).includes("outside")).toBe(false);
});

it("changes the recipient after opening Move to without losing the boxed selection", async () => {
  await themedViewport(360, 640, "light");
  const agents = [agent("a", { name: "Alpha" }), agent("b", { name: "Beta" })];
  const main = workspace("main", { agents });
  const { sock } = mountSocketApp(main.id, initFrame([main]));
  socketReceiver(sock).historyPage(main.id, [
    message("topic", { content: "Inspect the retry path.\n\nCheck the timeout too." }),
  ]);
  await button("Selection mode").click();
  await button("Box selection").click();
  dragOverlayBox(
    page.getByRole("application", { name: "Select a page region" }).element() as HTMLElement,
    box("#msg-topic .message-content"),
  );
  await button("Review selections (1)").click();
  await button("Move to").click();
  await expect.element(page.getByRole("group", { name: "Move draft to" })).toBeVisible();
  await button("To Alpha").click();
  await page
    .getByRole("group", { name: "Recipient" })
    .getByRole("button", { name: /Beta/ })
    .click();
  await expect.element(button("To Beta")).toBeVisible();
  await expect
    .element(page.getByRole("region", { name: "Selections" }).getByText(/Inspect the retry path/))
    .toBeVisible();
});

it("keeps open top-layer popovers and JS menus alive when arming Box and captures them without chat leakage", async () => {
  await themedViewport(1280, 800, "light");
  const alpha = agent("a", { name: "Alpha", busy: true });
  const beta = agent("b", { name: "Beta", busy: true });
  const ws = workspace("ws-box-menus", { agents: [alpha, beta] });
  const { sock } = mountSocketApp(ws.id, initFrame([ws]));
  const chatMsg = message("m-leak", {
    agentId: alpha.id,
    content: "UNDERLYING_CHAT_LEAK_MARKER\n".repeat(40),
  });
  socketReceiver(sock).historyPage(ws.id, [chatMsg]);
  await expect.element(page.getByText(/UNDERLYING_CHAT_LEAK_MARKER/).first()).toBeVisible();

  // 1. Native top-layer SidebarPopover (Voice): entering Pick & arming Box keeps it open and stacks above it.
  await page.getByRole("button", { name: /^Debug tools/ }).click();
  await button("Voice").click();
  const voiceLoc = page.getByRole("region", { name: "Voice" });
  await expect.element(voiceLoc).toBeVisible();
  const voicePopover = voiceLoc.element() as HTMLElement;
  expect(voicePopover.matches(":popover-open")).toBe(true);

  await button("Selection mode").click();
  const shellLoc = page.getByRole("region", { name: "Selection toolbar" });
  await expect.element(shellLoc).toBeVisible();
  const shell = shellLoc.element() as HTMLElement;
  expect(shell.matches(":popover-open")).toBe(true);
  expect(voicePopover.matches(":popover-open")).toBe(true);

  await button("Box selection").click();
  const overlayLoc = page.getByRole("application", { name: "Select a page region" });
  await expect.element(overlayLoc).toBeVisible();
  const overlay = overlayLoc.element() as HTMLElement;
  expect(overlay.matches(":popover-open")).toBe(true);
  expect(voicePopover.matches(":popover-open")).toBe(true);

  const voiceRect = box(voicePopover);
  const voiceBox = dragOverlayBox(overlay, voiceRect);
  await expect.element(button("Review selections (1)")).toBeVisible();
  expect(voicePopover.matches(":popover-open")).toBe(true);

  overlay.style.pointerEvents = "none";
  const voiceCapture = await capturePageRegion(
    voiceBox,
    get(".app"),
    "ask",
    [alpha, beta],
    [chatMsg],
  );
  overlay.style.pointerEvents = "";
  expect(voiceCapture?.region?.surface).toBe("Voice");
  expect(voiceCapture?.markdown).toContain("DeepSeek");
  expect(JSON.stringify(voiceCapture)).not.toContain("UNDERLYING_CHAT_LEAK_MARKER");

  // Escape disarms Box, then exits Pick, leaving Voice open until the next Escape.
  await userEvent.keyboard("{Escape}");
  await expect
    .element(page.getByRole("application", { name: "Select a page region" }))
    .not.toBeInTheDocument();
  expect(voicePopover.matches(":popover-open")).toBe(true);
  await userEvent.keyboard("{Escape}");
  await expect
    .element(page.getByRole("region", { name: "Selection toolbar" }))
    .not.toBeInTheDocument();
  expect(voicePopover.matches(":popover-open")).toBe(true);
  await userEvent.keyboard("{Escape}");
  expect(voicePopover.matches(":popover-open")).toBe(false);

  // 2. JS outside-pointerdown menu (StopControl): entering Pick & dragging Box keeps it open with zero chat leakage.
  await button("Stop running agents (2)").click();
  const stopMenuLoc = page.getByRole("group", { name: "Stop running turns" });
  await expect.element(stopMenuLoc).toBeVisible();
  const stopMenu = stopMenuLoc.element() as HTMLElement;

  await button("Selection mode").click();
  await expect.element(page.getByRole("region", { name: "Selection toolbar" })).toBeVisible();
  await expect.element(stopMenuLoc).toBeVisible();

  await button("Box selection").click();
  const stopOverlayLoc = page.getByRole("application", { name: "Select a page region" });
  await expect.element(stopOverlayLoc).toBeVisible();
  const stopOverlay = stopOverlayLoc.element() as HTMLElement;
  await expect.element(stopMenuLoc).toBeVisible();

  const stopMenuRect = box(stopMenu);
  const stopBox = dragOverlayBox(stopOverlay, stopMenuRect);
  await expect.element(button("Review selections (2)")).toBeVisible();
  await expect.element(stopMenuLoc).toBeVisible();

  stopOverlay.style.pointerEvents = "none";
  const stopCapture = await capturePageRegion(
    stopBox,
    get(".app"),
    "ask",
    [alpha, beta],
    [chatMsg],
  );
  // Partial-overlap occlusion: an element extending across stopMenu's boundary
  // must have the portion covered by stopMenu trimmed out.
  const tucked = document.createElement("p");
  tucked.textContent = "PARTIAL_OVERLAP_HIDDEN_MARKER";
  Object.assign(tucked.style, {
    position: "fixed",
    left: `${stopMenuRect.left + 8}px`,
    top: `${stopMenuRect.top + 8}px`,
    width: "80px",
    height: "20px",
    zIndex: "0",
  });
  get(".messages").appendChild(tucked);
  const widerStopCapture = await capturePageRegion(
    {
      left: stopMenuRect.left - 24,
      top: stopMenuRect.top - 24,
      width: stopMenuRect.width + 48,
      height: stopMenuRect.height + 24,
    },
    get(".app"),
    "ask",
    [alpha, beta],
    [chatMsg],
  );
  tucked.remove();
  stopOverlay.style.pointerEvents = "";
  expect(stopCapture?.markdown).toContain("Stop Alpha");
  expect(JSON.stringify(stopCapture)).not.toContain("UNDERLYING_CHAT_LEAK_MARKER");
  expect(widerStopCapture?.markdown).toContain("Stop Alpha");
  expect(JSON.stringify(widerStopCapture)).not.toContain("PARTIAL_OVERLAP_HIDDEN_MARKER");

  // Parking picks and clicking "Edit selections" enters text Pick without arming Box.
  await button("Review selections (2)").click();
  await button("Done").click();
  await expect
    .element(page.getByRole("region", { name: "Selection toolbar" }))
    .not.toBeInTheDocument();
  await userEvent.keyboard("{Escape}");
  await expect
    .element(page.getByRole("group", { name: "Stop running turns" }))
    .not.toBeInTheDocument();
  await expect.poll(() => stopMenu.isConnected).toBe(false);
  await button("Edit selections").click();
  await expect.element(page.getByRole("region", { name: "Selection toolbar" })).toBeVisible();
  await expect
    .element(page.getByRole("application", { name: "Select a page region" }))
    .not.toBeInTheDocument();
});

it("arms Box directly from Board and Usage headers and captures them without leaking underlying chat", async () => {
  await themedViewport(1280, 800, "light");
  const proj = project("p-box", {
    name: "Workbench",
    objectives: [
      objective("ui/board-box", {
        title: "Board unique milestone",
        goal: "Verify direct board box capture without chat leakage",
        priority: "high",
      }),
    ],
  });
  const ws = workspace("ws-board-usage", {
    projectLink: { projectId: proj.id, role: "lead" },
    agents: [agent("a")],
  });
  const chatMsg = message("m-modal-leak", {
    agentId: "a",
    content: "UNDERLYING_CHAT_MODAL_LEAK\n".repeat(45),
  });
  vi.stubGlobal("fetch", (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.includes("api/usage")) return Promise.resolve(overviewResponse());
    return Promise.resolve(new Response(null, { status: 404 }));
  });
  const { sock } = mountSocketApp(
    ws.id,
    initFrame([ws], {
      projects: [proj],
    }),
  );
  socketReceiver(sock).historyPage(ws.id, [chatMsg]);
  await expect.element(page.getByText(/UNDERLYING_CHAT_MODAL_LEAK/).first()).toBeVisible();

  // 1. Open BoardPage directly, arm Box from its header, and capture without leaking underlying chat.
  await button("Objectives of Workbench").click();
  const boardDialog = page.getByRole("dialog", { name: "Workbench objectives" });
  await expect.element(boardDialog).toBeVisible();
  await expect.element(boardDialog.getByText("Board unique milestone")).toBeVisible();

  await button("Box select", boardDialog).click();
  const boardOverlayLoc = page.getByRole("application", { name: "Select a page region" });
  await expect.element(boardOverlayLoc).toBeVisible();
  const boardOverlay = boardOverlayLoc.element() as HTMLElement;
  await expect.element(boardDialog).toBeVisible();
  expect(boardOverlay.matches(":popover-open")).toBe(true);

  const boardBox = dragOverlayBox(boardOverlay, box(boardDialog.element()));
  await expect.element(button("Review selections (1)")).toBeVisible();
  await expect.element(boardDialog).toBeVisible();

  boardOverlay.style.pointerEvents = "none";
  const boardCapture = await capturePageRegion(boardBox, get(".app"), "ask", ws.agents, [chatMsg]);
  boardOverlay.style.pointerEvents = "";
  expect(boardCapture?.region?.surface).toBe("Board");
  expect(boardCapture?.markdown).toContain("Board unique milestone");
  expect(JSON.stringify(boardCapture)).not.toContain("UNDERLYING_CHAT_MODAL_LEAK");

  // Escape disarms Box, then exits Pick, then closes BoardPage.
  await userEvent.keyboard("{Escape}");
  await expect
    .element(page.getByRole("application", { name: "Select a page region" }))
    .not.toBeInTheDocument();
  await expect.element(boardDialog).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect
    .element(page.getByRole("region", { name: "Selection toolbar" }))
    .not.toBeInTheDocument();
  await expect.element(boardDialog).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(boardDialog).not.toBeInTheDocument();

  // 2. Open UsageDashboard directly, arm Box from its header, and capture without leaking underlying chat.
  await button("Usage").click();
  const usageDialog = page.getByRole("dialog", { name: "Usage" });
  await expect
    .element(usageDialog.getByRole("heading", { name: "Token usage over time" }))
    .toBeVisible();

  await button("Box select", usageDialog).click();
  const usageOverlayLoc = page.getByRole("application", { name: "Select a page region" });
  await expect.element(usageOverlayLoc).toBeVisible();
  const usageOverlay = usageOverlayLoc.element() as HTMLElement;
  await expect.element(usageDialog).toBeVisible();
  expect(usageOverlay.matches(":popover-open")).toBe(true);

  const usageBox = dragOverlayBox(usageOverlay, box(usageDialog.element()));
  await expect.element(button("Review selections (2)")).toBeVisible();
  await expect.element(usageDialog).toBeVisible();

  usageOverlay.style.pointerEvents = "none";
  const usageCapture = await capturePageRegion(usageBox, get(".app"), "ask", ws.agents, [chatMsg]);
  usageOverlay.style.pointerEvents = "";
  expect(usageCapture?.region?.surface).toBe("Usage");
  expect(usageCapture?.markdown).toContain("Token usage over time");
  expect(JSON.stringify(usageCapture)).not.toContain("UNDERLYING_CHAT_MODAL_LEAK");
});

it("treats a newly mounted overlay at frame 0 of its @starting-style fade as visible while ignoring static opacity: 0", async () => {
  await themedViewport(1280, 800, "light");
  const { container } = render(
    <div className="app" style={{ position: "relative", width: 1000, height: 600 }}>
      <div className="messages">
        <div className="message message-agent" data-message-id="m-under">
          <p>UNDERLYING_CHAT_FADE_LEAK</p>
        </div>
      </div>
    </div>,
  );
  const app = container.querySelector(".app") as HTMLElement;

  // Mount a `.board-overlay` + `.board-page` directly so it starts on frame 0 of
  // `@starting-style { opacity: 0 }` with its CSS opacity transition running.
  const overlay = document.createElement("div");
  overlay.className = "board-overlay";
  const board = document.createElement("div");
  board.className = "board-page";
  const heading = document.createElement("p");
  heading.textContent = "Frame-zero board title";
  const hiddenHint = document.createElement("p");
  hiddenHint.textContent = "STATIC_TRANSPARENT_HIDDEN";
  hiddenHint.style.opacity = "0";
  board.append(heading, hiddenHint);
  overlay.append(board);
  app.append(overlay);

  expect(getComputedStyle(overlay).opacity).toBe("0");

  const capture = await capturePageRegion(box(board), app, "ask", [], []);
  expect(capture?.region?.surface).toBe("Board");
  expect(capture?.markdown).toContain("Frame-zero board title");
  expect(JSON.stringify(capture)).not.toContain("UNDERLYING_CHAT_FADE_LEAK");
  expect(JSON.stringify(capture)).not.toContain("STATIC_TRANSPARENT_HIDDEN");
});

it("keeps full strip width and captures sibling chip when a box crosses an overflow-x: auto grid cell", async () => {
  await themedViewport(1180, 740, "light");
  const { container } = render(
    <header
      className="chat-header"
      style={{
        display: "grid",
        gridTemplateColumns: "140px minmax(0, 1fr) auto",
        alignItems: "center",
        width: 720,
        height: 44,
      }}
    >
      <div
        className="chat-meta-zone"
        style={{ gridColumn: 2, gridRow: 1, overflowX: "auto", display: "flex", minWidth: 0 }}
      >
        <span className="ws-info-item ws-info-cwd" style={{ whiteSpace: "nowrap" }}>
          ~/src/personal/agent-team-wt-3
        </span>
      </div>
      <button
        type="button"
        className="agents-chip"
        aria-label="Agents and sessions"
        style={{ gridColumn: 3, gridRow: 1 }}
      >
        <span className="agents-chip-label">
          <span className="agents-chip-count">2 agents</span>{" "}
          <span className="agents-chip-sep" aria-hidden="true">
            ·
          </span>{" "}
          <span className="agents-chip-status">working</span>
        </span>
      </button>
    </header>,
  );

  const metaRect = box(get(".chat-meta-zone", container));
  const chipRect = box(get(".agents-chip", container));
  const crossBox = {
    left: metaRect.left + 8,
    top: Math.min(metaRect.top, chipRect.top),
    width: chipRect.right - 4 - (metaRect.left + 8),
    height: Math.max(metaRect.bottom, chipRect.bottom) - Math.min(metaRect.top, chipRect.top),
  };
  // Center falls inside the overflow-x: auto cell while the right edge extends into the sibling chip.
  expect(crossBox.left + crossBox.width / 2).toBeLessThan(metaRect.right);

  const pick = await capturePageRegion(crossBox, container, "ask", [], []);
  expect(pick).not.toBeNull();
  expect(pick?.region?.scrollAnchor).toBeUndefined();
  expect(pick?.markdown).toContain("working");
  expect(pick?.markdown).toContain("Agents and sessions");

  render(<SelectionBar {...selectionBarProps([pick!])} />);
  await nextPaint();
  const strip = get(".page-box-strip");
  const stripRect = box(strip);
  expect(stripRect.left).toBeCloseTo(crossBox.left, 0);
  expect(stripRect.width).toBeCloseTo(crossBox.width, 0);
  expect(stripRect.right).toBeGreaterThan(metaRect.right + 20);
});

it("clips a nested scrollable pre highlight to the outer messages container and anchors spanning boxes to the message", async () => {
  await themedViewport(1024, 760, "light");
  const msg = message("code", { content: "Code example" });
  const { container } = render(
    <div style={{ display: "flex", flexDirection: "column", width: 420 }}>
      <div className="chat-header" style={{ height: 44, flex: "none" }}>
        Header
      </div>
      <div className="messages" style={{ height: 180, flex: "none", overflowY: "auto" }}>
        <div id="msg-code" className="message" style={{ paddingTop: 180, paddingBottom: 260 }}>
          <div className="ink-layer" />
          <p className="intro" style={{ margin: "0 0 8px" }}>
            Leading paragraph
          </p>
          <pre
            style={{
              width: 260,
              height: 90,
              overflow: "auto",
              margin: 0,
              whiteSpace: "pre",
            }}
          >
            {Array.from({ length: 8 }, (_, i) => `const line${i} = "${"x".repeat(60)}";`).join(
              "\n",
            )}
          </pre>
        </div>
      </div>
      <div className="input-area" style={{ height: 60 }}>
        Composer
      </div>
    </div>,
  );

  const messagesEl = get(".messages", container);
  const preEl = get("pre", container);
  const introEl = get(".intro", container);

  // Scroll the code block cleanly into the middle of .messages first.
  messagesEl.scrollTop = 140;
  await nextPaint();

  const messagesRect = box(messagesEl);
  const preRect = box(preEl);
  const introRect = box(introEl);

  // A box spanning from paragraph text into <pre> inside .messages anchors to the message (.ink-layer).
  const spanningBox = {
    left: preRect.left + 8,
    top: introRect.top + 2,
    width: 140,
    height: preRect.top + 36 - (introRect.top + 2),
  };
  const spanningPick = await capturePageRegion(spanningBox, container, "ask", [agent("a")], [msg]);
  expect(spanningPick?.region?.messageRect).toBeDefined();
  expect(spanningPick?.region?.scrollAnchor).toBeUndefined();

  // A box wholly inside <pre> tracks <pre> while staying clipped within .messages.
  const innerBox = {
    left: preRect.left + 12,
    top: preRect.top + 12,
    width: 120,
    height: 44,
  };
  const innerPick = await capturePageRegion(innerBox, container, "ask", [agent("a")], [msg]);
  expect(innerPick?.region?.scrollAnchor?.host.deref()).toBe(preEl);
  expect(innerPick?.region?.viewportRect).toEqual(innerBox);

  render(<SelectionBar {...selectionBarProps([innerPick!])} />);
  await nextPaint();
  const strip = get(".page-box-strip");
  expect(box(strip).top).toBeCloseTo(innerBox.top, 0);
  expect(box(strip).bottom).toBeCloseTo(innerBox.top + innerBox.height, 0);

  // Scroll .messages down so the boxed region crosses above .messages top (must not bleed into .chat-header).
  messagesEl.scrollTop += innerBox.top - messagesRect.top + 20;
  await nextPaint();
  expect(box(strip).top).toBeCloseTo(messagesRect.top, 0);
  expect(box(strip).bottom).toBeCloseTo(messagesRect.top + innerBox.height - 20, 0);

  // Scroll further until the boxed region is completely above .messages.
  messagesEl.scrollTop += 60;
  await expect.element(page.elementLocator(strip)).not.toBeVisible();

  // Scroll .messages back up so the boxed region crosses below .messages bottom (must not bleed into .input-area).
  messagesEl.scrollTop = 140 - (messagesRect.bottom - (innerBox.top + innerBox.height) + 20);
  await nextPaint();
  expect(box(strip).bottom).toBeCloseTo(messagesRect.bottom, 0);
  expect(box(strip).top).toBeCloseTo(messagesRect.bottom - (innerBox.height - 20), 0);

  // Scroll further up until the boxed region is completely below .messages.
  messagesEl.scrollTop = 0;
  await expect.element(page.elementLocator(strip)).not.toBeVisible();
});

it("keeps trackRegion attached across unrelated SelectionBar re-renders and cleans up on unmount", async () => {
  await themedViewport(1024, 760, "light");
  const { container } = render(
    <section style={{ width: 320, height: 200, overflow: "auto" }}>
      <div style={{ padding: "80px 0 320px 40px", width: 600 }}>
        <p style={{ width: 160, height: 36 }}>Tracked excerpt</p>
      </div>
    </section>,
  );
  const host = get("section", container);
  const text = get("p", host);
  const pick = (await capturePageRegion(box(text), container, "ask", [], []))!;
  expect(pick.region?.scrollAnchor?.host.deref()).toBe(host);

  const addSpy = vi.spyOn(window, "addEventListener");
  const removeSpy = vi.spyOn(window, "removeEventListener");
  const scrollAdds = () => addSpy.mock.calls.filter(([type]) => type === "scroll").length;
  const scrollRemoves = () => removeSpy.mock.calls.filter(([type]) => type === "scroll").length;

  const { rerender, unmount } = render(<SelectionBar {...selectionBarProps([pick])} />);
  await nextPaint();
  expect(scrollAdds()).toBe(1);
  expect(scrollRemoves()).toBe(0);

  // Scroll host so the live strip moves away from initial viewportRect.
  host.scrollTo(20, 40);
  await nextPaint();
  const strip = get(".page-box-strip");
  const scrolledTop = box(strip).top;
  expect(scrolledTop).toBeCloseTo(box(text).top, 0);

  // Unrelated SelectionBar re-renders (streaming deltas, toolbar state, pick recolor) must not
  // tear down or re-attach trackRegion, and must preserve the scrolled strip position.
  rerender(
    <SelectionBar
      {...selectionBarProps([pick], { targetBusy: true, liveExcerpt: "Streaming delta..." })}
    />,
  );
  rerender(
    <SelectionBar
      {...selectionBarProps([{ ...pick, intent: "fix" }], { annotationNote: "Check this" })}
    />,
  );
  await nextPaint();
  expect(scrollAdds()).toBe(1);
  expect(scrollRemoves()).toBe(0);
  expect(box(strip).top).toBeCloseTo(scrolledTop, 0);

  unmount();
  expect(scrollRemoves()).toBe(1);
});
