import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { page } from "vitest/browser";
import { capturePageRegion } from "../../src/composer/regionCapture";
import { CodeView } from "../../src/documents/CodeView";
import { DiffView } from "../../src/panels/ChangesView";
import { SidePanel } from "../../src/panels/SidePanel";
import { agent, message } from "../helpers/fixtures";
import "../../src/styles.css";

afterEach(cleanup);

it.each([390, 1180])(
  "captures the visible Diff row without the chat under a floating drawer at %i px",
  async (width) => {
    await page.viewport(width, 740);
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
      item?.region?.dump?.elements.some(
        (el) => el.styles.display && el.classes.includes("diff-add"),
      ),
    ).toBe(true);
    expect(item?.region?.dump?.html.join("")).toContain("after");
  },
);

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
