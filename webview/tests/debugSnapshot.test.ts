import { afterEach, expect, it, vi } from "vitest";
import activeTurn from "./fixtures/debug-active-turn.html?raw";
import queuedTurn from "./fixtures/debug-queued-turn.html?raw";
import { collectSnapshot, uploadSnapshot } from "../src/dev/debugSnapshot";

afterEach(() => {
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

it("retains the active turn past trailing messages and bounds the captured history and tools", () => {
  const tools = Array.from(
    { length: 16 },
    (_, i) =>
      `<div class="event event-tool_use"><div class="event-row">
      <span class="event-chip chip-tool">Tool${i + 1}</span>
    </div></div>`,
  ).join("");
  document.body.innerHTML = queuedTurn.replace("TOOL_CHIPS", tools);
  const snapshot = collectSnapshot();
  expect(snapshot.activeTurn).toMatchObject({ id: "live", trailingSiblings: 4 });
  const step = snapshot.activeTurn?.stepGroup;
  expect(step).toMatchObject({ open: true, toolChipsTotal: 16, toolChipsTruncated: true });
  expect(step?.toolChips.map((chip) => chip.label)).toEqual(
    Array.from({ length: 12 }, (_, i) => `Tool${i + 5}`),
  );
  expect(snapshot.html).toContain('id="live"');
  expect(snapshot.html).toContain("Latest queue entry");
  expect(snapshot.html).not.toMatch(/OLD_TRANSCRIPT|OLDER_QUEUE_ENTRY/);
  const old = document.querySelector("#old")!;
  vi.spyOn(old.parentElement!, "getBoundingClientRect").mockReturnValue(
    new DOMRect(0, 100, 400, 300),
  );
  vi.spyOn(old, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 80, 400, 40));
  expect(collectSnapshot().html).toMatch(/OLD_TRANSCRIPT[\s\S]*id="live"[\s\S]*Latest queue entry/);
  expect(document.querySelector("#old")).not.toBeNull();
});

it("removes tool, panel action and subagent payloads from the serialized snapshot, not the DOM", () => {
  document.body.innerHTML = activeTurn;
  const snapshot = collectSnapshot();
  expect(snapshot.activeTurn?.stepGroup?.toolChips).toMatchObject([{ label: "Read" }]);
  expect(snapshot.html).toContain('class="action-target">worker');
  expect(snapshot.html).toContain('class="event-chip chip-tool">Read');
  expect(JSON.stringify(snapshot)).not.toContain("PRIVATE_");
  expect(document.querySelector(".event-result")?.textContent).toBe("PRIVATE_TOOL_OUTPUT");
});

it("only explicit upload posts the captured data, never later DOM changes or a server error body", async () => {
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ path: "snapshot.json" }))
    .mockResolvedValueOnce(Response.json({ error: "private server path" }, { status: 500 }));
  vi.stubGlobal("fetch", fetch);
  const snapshot = collectSnapshot();
  expect(fetch).not.toHaveBeenCalled();
  document.body.textContent = "Later DOM mutation";
  expect(snapshot.html).not.toContain("Later DOM mutation");
  await expect(uploadSnapshot(snapshot)).resolves.toBe("snapshot.json");
  expect(fetch).toHaveBeenCalledExactlyOnceWith("debug/snapshot", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    credentials: "include",
    body: JSON.stringify(snapshot),
  });
  await expect(uploadSnapshot(snapshot)).rejects.toThrow(/^snapshot upload failed: 500$/);
});

it("drops emptied transcript-row wrappers and measures the actual first and last transcript entries", () => {
  document.body.innerHTML = `
    <div class="messages">
      <div class="messages-content">
        <div class="history-hint">Scroll up for older messages</div>
        <div aria-hidden="true" style="height: 400px;"></div>
        <div data-transcript-row="msg-1" data-window-first="true"><div id="msg-1" class="message">First</div></div>
        <div data-transcript-row="msg-2"><div id="msg-2" class="message">Second</div></div>
        <div data-transcript-row="msg-3"><div id="msg-3" class="message">Third</div></div>
        <div data-transcript-row="msg-4"><div id="msg-4" class="message">Fourth</div></div>
        <div data-transcript-row="msg-5" data-window-last="true"><div id="msg-5" class="message">Fifth</div></div>
        <div aria-hidden="true"></div>
      </div>
    </div>
  `;
  const content = document.querySelector(".messages-content")!;
  const first = document.querySelector("#msg-1")!;
  const last = document.querySelector("#msg-5")!;
  vi.spyOn(content, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 600, 1200));
  vi.spyOn(first, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 20, 600, 80));
  vi.spyOn(last, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 1100, 600, 60));

  const snapshot = collectSnapshot();
  expect(snapshot.html).not.toContain('data-transcript-row="msg-1"');
  expect(snapshot.html).not.toContain('data-transcript-row="msg-2"');
  expect(snapshot.html).toContain('data-transcript-row="msg-3"');
  expect(snapshot.html).toContain('data-transcript-row="msg-5"');
  expect(document.querySelector('[data-transcript-row="msg-1"]')).not.toBeNull();

  const firstGeom = snapshot.elements.find(
    (e) => e.selector === ".messages :first-transcript-item",
  );
  const lastGeom = snapshot.elements.find((e) => e.selector === ".messages :last-transcript-item");
  expect(firstGeom?.rect).toMatchObject({ top: 20, height: 80 });
  expect(lastGeom?.rect).toMatchObject({ top: 1100, height: 60 });
});
