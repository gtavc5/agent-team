import { afterEach, expect, it, vi } from "vitest";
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
  document.body.innerHTML = `
    <div class="messages">
      <div id="old" class="message message-agent">OLD_TRANSCRIPT</div>
      <div id="live" class="message message-agent"><div class="message-body">
        <div class="message-header"><span class="streaming-dot"></span></div>
        <div class="step-group open"><div class="events-list">${tools}</div></div>
      </div></div>
      <div class="message message-user message-queued">OLDER_QUEUE_ENTRY</div>
      <div class="system-message">System notice</div>
      <div class="message message-user message-queued">Recent queue entry</div>
      <div class="message message-user message-queued">Latest queue entry</div>
    </div>`;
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
  expect(document.querySelector("#old")).not.toBeNull();
});

it("removes tool, panel action and subagent payloads from the serialized snapshot, not the DOM", () => {
  document.body.innerHTML = `
    <div class="messages"><div id="live" class="message message-agent"><div class="message-body">
      <div class="message-header"><span class="streaming-dot"></span></div>
      <div class="step-group open"><div class="events-list">
        <div class="event-tool_use">
          <div class="event-row"><span class="event-chip chip-tool">Read</span></div>
          <div class="event-summary-line">PRIVATE_TOOL_SUMMARY</div>
          <div class="event-content">PRIVATE_TOOL_INPUT</div>
          <div class="event-result">PRIVATE_TOOL_OUTPUT</div>
        </div>
      </div></div>
      <div class="banner-action"><div class="banner-text">
        <span class="banner-label">Message</span><span class="action-target">worker</span>
        <div class="banner-first-line">PRIVATE_ACTION_INPUT</div>
        <div class="action-result">PRIVATE_ACTION_OUTPUT</div>
      </div></div>
      <div class="subagent-prompt">PRIVATE_PROMPT</div>
      <div class="subagent-summary">PRIVATE_SUMMARY</div>
      <div class="subagent-events">
        <div class="event-content">PRIVATE_EVENT</div><div class="banner-text">PRIVATE_BANNER</div>
      </div>
      <script>/* PRIVATE_SCRIPT */</script>
    </div></div></div>`;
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
