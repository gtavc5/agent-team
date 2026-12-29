import { afterEach, expect, it } from "vitest";
import { cdp, page } from "vitest/browser";
import type { Message, StreamEvent } from "../../src/domain/client";
import { initFrame } from "../fakeSocket";
import { agent, message, workspace } from "../helpers/fixtures";
import {
  box,
  button,
  cleanupSocketApp,
  get,
  mountSocketApp,
  socketReceiver,
} from "../helpers/appBrowserKit";
import { themedViewport } from "../helpers/browser";
import "../../src/styles.css";

afterEach(cleanupSocketApp);

async function clickCenter(el: Element) {
  const rect = box(el);
  const frame = window.frameElement!.getBoundingClientRect();
  const x = frame.x + ((rect.left + rect.right) / 2) * (frame.width / innerWidth);
  const y = frame.y + ((rect.top + rect.bottom) / 2) * (frame.height / innerHeight);
  const session = cdp();
  await session.send("Input.dispatchMouseEvent", {
    type: "mouseMoved",
    x,
    y,
    button: "none",
  });
  await session.send("Input.dispatchMouseEvent", {
    type: "mousePressed",
    x,
    y,
    button: "left",
    clickCount: 1,
  });
  await session.send("Input.dispatchMouseEvent", {
    type: "mouseReleased",
    x,
    y,
    button: "left",
    clickCount: 1,
  });
}

function tallStepEvents(count: number): StreamEvent[] {
  const events: StreamEvent[] = [];
  for (let i = 0; i < count; i++) {
    events.push({
      kind: "tool_use",
      toolName: "Bash",
      content: `\`\`\`bash\n# step ${i}\necho "line 1 for step ${i}"\necho "line 2 for step ${i}"\necho "line 3 for step ${i}"\necho "line 4 for step ${i}"\necho "line 5 for step ${i}"\n\`\`\``,
      durationMs: 25,
    });
  }
  return events;
}

async function mountLongStepChat(withTrailingReply: boolean) {
  await themedViewport(1280, 800, "light");
  const ws = workspace("ws-step-skip", {
    name: "Step Skip",
    agents: [agent("a1", { name: "Alpha", isDefault: true })],
  });
  const { sock } = mountSocketApp(ws.id, initFrame([ws]));
  const rx = socketReceiver(sock, ws.id);
  const messages: Message[] = [
    message("m1", { kind: "user", content: "Run all checks", timestamp: 1000 }),
    message("m2", {
      kind: "agent",
      agentId: "a1",
      content: withTrailingReply
        ? Array.from(
            { length: 18 },
            (_, i) => `Reply paragraph ${i + 1} with summary details.`,
          ).join("\n\n")
        : "",
      events: tallStepEvents(45),
      timestamp: 2000,
      status: "done",
    }),
  ];
  rx.historyPage(ws.id, messages);
  return { scroller: get(".messages"), rx };
}

it("lands Collapse steps at the bottom of the reading viewport in one click despite content-visibility: auto", async () => {
  const { scroller } = await mountLongStepChat(true);

  await page.getByRole("button", { name: "Expand steps" }).click();
  await expect.element(page.getByText("Collapse steps")).toBeInTheDocument();

  // Scroll into the middle of the 45-step trace so header is above and footer is far below.
  scroller.scrollTop = 320;
  scroller.dispatchEvent(new Event("scroll"));
  const skip = button("Jump to end of steps");
  await expect.element(skip).toBeVisible();

  // Single real mouse click must reach the end in one shot (no 2nd/3rd click from content-visibility: auto).
  const scrollSamples: number[] = [];
  const onScroll = () => scrollSamples.push(scroller.scrollTop);
  scroller.addEventListener("scroll", onScroll, { passive: true });
  await clickCenter(get(".step-rail-skip"));
  await expect.poll(() => document.querySelector(".step-rail-skip")).toBeNull();
  await expect.poll(() => document.querySelector(".step-group[data-skipping]")).toBeNull();
  scroller.removeEventListener("scroll", onScroll);

  // Smooth glide produces intermediate scroll frames rather than a single instant jump.
  expect(scrollSamples.length).toBeGreaterThan(2);

  // Collapse steps must land near the bottom of .messages (above the composer
  // and clear of any floating .jump-latest pill), never hoisted to the top.
  const hostRect = box(scroller);
  const footerRect = box(".trace-collapse-footer");
  expect(footerRect.bottom).toBeLessThanOrEqual(hostRect.bottom + 1);
  expect(footerRect.top).toBeGreaterThanOrEqual(hostRect.top + hostRect.height * 0.5);
  const jumpLatest = document.querySelector(".jump-latest");
  if (jumpLatest) {
    expect(footerRect.bottom).toBeLessThanOrEqual(box(jumpLatest).top);
  }

  await page.getByText("Collapse steps").click();
  await expect.element(page.getByRole("button", { name: "Expand steps" })).toBeVisible();
});

it("lands Collapse steps cleanly above the composer with zero blank void and keeps tail follow off when StepBox is at the tail", async () => {
  const { scroller, rx } = await mountLongStepChat(false);

  await page.getByRole("button", { name: "Expand steps" }).click();
  await expect.element(page.getByText("Collapse steps")).toBeInTheDocument();

  scroller.scrollTop = 320;
  scroller.dispatchEvent(new Event("scroll"));
  const skip = button("Jump to end of steps");
  await expect.element(skip).toBeVisible();

  await clickCenter(get(".step-rail-skip"));
  await expect.poll(() => document.querySelector(".step-rail-skip")).toBeNull();
  await expect.poll(() => document.querySelector(".step-group[data-skipping]")).toBeNull();

  const hostRect = box(scroller);
  const footerRect = box(".trace-collapse-footer");
  expect(footerRect.bottom).toBeLessThanOrEqual(hostRect.bottom + 1);
  expect(footerRect.bottom).toBeGreaterThanOrEqual(hostRect.bottom - 48);

  // Appending a new message after a tail-clamped skip must NOT silently re-engage
  // live tail follow and pull Collapse steps away from where the reader landed.
  const landedTop = scroller.scrollTop;
  rx.append(
    message("m3", {
      kind: "agent",
      agentId: "a1",
      content: Array.from({ length: 16 }, (_, i) => `Follow-up line ${i + 1}`).join("\n\n"),
      timestamp: 3000,
      status: "done",
    }),
  );
  await expect.element(button("Jump to latest")).toBeVisible();
  expect(Math.abs(scroller.scrollTop - landedTop)).toBeLessThanOrEqual(2);
});
