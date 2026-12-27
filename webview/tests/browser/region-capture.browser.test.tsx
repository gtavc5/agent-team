import { render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { MdBlock } from "../../src/chat/markdown";
import { QuotaPanel } from "../../src/sidebar/QuotaPanel";
import { capturePageRegion } from "../../src/composer/regionCapture";
import { SelectionBar } from "../../src/composer/SelectionBar";
import { ComposerDraftStore, mainDraftTarget } from "../../src/composer/draftStore";
import type { PickItem } from "../../src/composer/multiSelect";
import type { VoiceRecorderController } from "../../src/composer/useVoiceRecorder";
import { initFrame } from "../fakeSocket";
import { box, button, cleanupSocketApp, get, mountSocketApp } from "../helpers/appBrowserKit";
import { nextPaint, themedViewport } from "../helpers/browser";
import { agent, message, quotaReading, workspace } from "../helpers/fixtures";
import "../../src/styles.css";

afterEach(cleanupSocketApp);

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

function selectionBarProps(picks: PickItem[]): Parameters<typeof SelectionBar>[0] {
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
  };
}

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
  expect(pick?.region?.file).toBeUndefined();
  expect(JSON.stringify(pick)).not.toMatch(/Hidden chat|Hidden draft/);
});

it("keeps the source label visible beside a boxed crop", async () => {
  const src = "/icons/icon-192.png";
  const { container, rerender } = render(<MdBlock>{`![App artwork](${src})`}</MdBlock>);
  const image = container.querySelector("img")!;
  image.style.width = "32px";
  await image.decode();
  const pick = await capturePageRegion(box(image), container, "ask", [], []);
  expect(pick?.region?.file).toBeInstanceOf(File);
  rerender(<MdBlock>{pick!.markdown}</MdBlock>);
  expect(container.textContent).toContain("App artwork");
});

it("crops from the original resolution of a letterboxed preview", async () => {
  const canvas = document.createElement("canvas");
  canvas.width = 4096;
  canvas.height = 2048;
  const ctx = canvas.getContext("2d")!;
  ctx.fillStyle = "#ed2711";
  ctx.fillRect(1024, 512, 2048, 1024);
  const thumb = document.createElement("canvas");
  thumb.width = 480;
  thumb.height = 240;
  thumb.getContext("2d")!.drawImage(canvas, 0, 0, 480, 240);
  const { container } = render(
    <div id="msg-a" className="message">
      <button className="md-image-btn">
        <img
          style={{ width: 256, height: 256, objectFit: "contain" }}
          src={thumb.toDataURL()}
          data-original-src={canvas.toDataURL()}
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
  const bitmap = await createImageBitmap(pick!.region!.file!);
  expect([bitmap.width, bitmap.height]).toEqual([2048, 1024]);
  bitmap.close();

  img.dataset.originalSrc = "data:image/png,broken";
  const unavailable = await capturePageRegion(box(img), container, "ask", [], []);
  expect(unavailable?.region?.file).toBeFalsy();
  expect(unavailable?.markdown).toContain("Diagram");
});

async function boxPick(canvas: HTMLCanvasElement) {
  const src = URL.createObjectURL(
    await new Promise<Blob>((resolve) => canvas.toBlob((blob) => resolve(blob!))),
  );
  const { container, unmount } = render(
    <div className="md-image-btn">
      <img src={src} alt="detail" style={{ width: 200, height: 200, objectFit: "fill" }} />
    </div>,
  );
  const image = container.querySelector("img")!;
  await image.decode();
  const pick = await capturePageRegion(box(image), container, "ask", [], []);
  unmount();
  URL.revokeObjectURL(src);
  expect(pick?.region?.file).toBeInstanceOf(File);
  return pick!;
}

function imageDraft() {
  const uploads = new Map<string, Blob>();
  vi.spyOn(window, "fetch").mockImplementation((input, init) => {
    if (input === "debug/snapshot?absolute=1")
      return Promise.resolve(Response.json({ path: "snapshot.json" }));
    if (input !== "upload" || !(init?.body instanceof Blob)) throw Error("Unexpected upload");
    const name = decodeURIComponent(new Headers(init.headers).get("X-Filename")!);
    const url = `uploads/${uploads.size}.${init.body.type === "image/png" ? "png" : "jpg"}`;
    uploads.set(url, init.body);
    return Promise.resolve(Response.json({ name, url }));
  });
  const sent: { name: string; url: string }[][] = [];
  const store = new ComposerDraftStore({
    workspaceId: "ws",
    selectedWsId: { current: "ws" },
    hasComposer: true,
    sealed: false,
    usesPi: () => true,
    sendMessage: (_, _content, _target, images) => {
      sent.push(images!);
      return Promise.resolve("accepted");
    },
    cancelQueued: () => {
      throw Error("Unexpected cancel");
    },
    showError: (message) => {
      throw Error(message);
    },
    setNotice: () => {},
    dismissSuggestions: () => {},
  });
  const target = mainDraftTarget("ws");
  return { store, target, uploads, sent };
}

it("fits an oversized Box crop below the Pi upload limit", async () => {
  const { store, target, uploads, sent } = imageDraft();
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 1250;
  const ctx = canvas.getContext("2d")!;
  const pixels = ctx.createImageData(canvas.width, canvas.height);
  let seed = 17;
  for (let i = 0; i < pixels.data.length; i++) {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    pixels.data[i] = seed >>> 24;
  }
  ctx.putImageData(pixels, 0, 0);
  store.attachAnnotations(target.key, [await boxPick(canvas)]);
  await store.handleSend(target);
  const [crop] = sent[0];
  expect(uploads.get(crop.url)!.size).toBeLessThanOrEqual(3_700_000);
});

it("preserves transparency when sending a PNG attachment", async () => {
  const { store, target, uploads, sent } = imageDraft();
  const canvas = document.createElement("canvas");
  canvas.width = 3008;
  canvas.height = 400;
  const ctx = canvas.getContext("2d")!;
  ctx.fillStyle = "red";
  ctx.fillRect(0, 0, 1536, 400);
  const source = await new Promise<Blob>((resolve) => canvas.toBlob((blob) => resolve(blob!)));
  store.appendFiles(target, [new File([source], "scroll.png", { type: source.type })]);
  await store.handleSend(target);
  const bitmap = await createImageBitmap(uploads.get(sent[0].at(-1)!.url)!);
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(bitmap, 0, 0);
  const alpha = ctx.getImageData(bitmap.width - 1, 0, 1, 1).data[3];
  bitmap.close();
  expect(alpha).toBe(0);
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
  expect(JSON.stringify(pick)).not.toContain("outside");
});

it("does not dismiss the Voice popover when arming Box", async () => {
  await themedViewport(1280, 800, "light");
  const ws = workspace("ws-box-menu", { agents: [agent("a")] });
  mountSocketApp(ws.id, initFrame([ws]));
  await page.getByRole("button", { name: /^Debug tools/ }).click();
  await button("Voice").click();
  const voice = page.getByRole("region", { name: "Voice" });
  await expect.element(voice).toBeVisible();
  await button("Selection mode").click();
  await button("Box selection").click();
  await expect
    .element(page.getByRole("application", { name: "Select a page region" }))
    .toBeVisible();
  await expect.element(voice).toBeVisible();
});

it("captures an entering Board overlay at frame zero", async () => {
  await themedViewport(1280, 800, "light");
  const { container } = render(
    <div className="app" style={{ position: "relative", width: 1000, height: 600 }} />,
  );
  const app = get(".app", container);

  // Mount a `.board-overlay` + `.board-page` directly so it starts on frame 0 of
  // `@starting-style { opacity: 0 }` with its CSS opacity transition running.
  const overlay = document.createElement("div");
  overlay.className = "board-overlay";
  const board = document.createElement("div");
  board.className = "board-page";
  const heading = document.createElement("p");
  heading.textContent = "Frame-zero board title";
  board.append(heading);
  overlay.append(board);
  app.append(overlay);

  expect(getComputedStyle(overlay).opacity).toBe("0");

  const capture = await capturePageRegion(box(board), app, "ask", [], []);
  expect(capture?.markdown).toContain("Frame-zero board title");
});

it("keeps the Box highlight visible over the sibling of a scrollable grid cell", async () => {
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
  render(<SelectionBar {...selectionBarProps([pick!])} />);
  await nextPaint();
  expect(box(get(".page-box-strip")).right).toBeCloseTo(crossBox.left + crossBox.width, 0);
});

it("anchors a box spanning text and code to its message and clips a code-only box", async () => {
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
  // Scroll the code block cleanly into the middle of .messages first.
  messagesEl.scrollTop = 140;
  await nextPaint();

  const messagesRect = box(messagesEl);
  const preRect = box(preEl);
  const introTop = box(get(".intro", container)).top + 2;
  const spanningBox = {
    left: preRect.left + 8,
    top: introTop,
    width: 140,
    height: preRect.top + 36 - introTop,
  };
  const spanningPick = await capturePageRegion(spanningBox, container, "ask", [agent("a")], [msg]);
  expect(spanningPick?.region?.messageRect).toBeDefined();

  const innerBox = {
    left: preRect.left + 12,
    top: preRect.top + 12,
    width: 120,
    height: 44,
  };
  const innerPick = await capturePageRegion(innerBox, container, "ask", [agent("a")], [msg]);
  render(<SelectionBar {...selectionBarProps([innerPick!])} />);
  await nextPaint();
  const strip = get(".page-box-strip");
  // Scroll .messages down so the boxed region crosses above .messages top (must not bleed into .chat-header).
  messagesEl.scrollTop += innerBox.top - messagesRect.top + 20;
  await nextPaint();
  expect(box(strip).top).toBeCloseTo(messagesRect.top, 0);
});
