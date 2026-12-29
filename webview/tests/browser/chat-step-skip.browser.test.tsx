import { fireEvent, render } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { cdp, page } from "vitest/browser";
import type { Message } from "../../src/domain/client";
import pilot from "../../../service/tests/corpus/anon-pilot.jsonl?raw";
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
import { nextPaint, scrollTo, themedViewport } from "../helpers/browser";
import { StepTimeline } from "../../src/chat/StepTimeline";
import {
  attachTranscriptTailSlack,
  hasTranscriptTailSlack,
} from "../../src/viewport/transcriptTailSlack";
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

const corpus = JSON.parse(pilot) as { workspaces: { messages: Message[] }[] };
const [reply] = corpus.workspaces.flatMap((w) => w.messages);
// Keep the contiguous steps between the cached answer and the first child card.
const events = reply.events!.slice(13, 28);
const trailingReply = reply.events![5].toolResult!;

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
      agentId: "a1",
      content: withTrailingReply ? reply.content + "\n\n" + trailingReply : reply.content,
      events,
      timestamp: 2000,
      status: "done",
    }),
  ];
  rx.historyPage(ws.id, messages);
  const scroller = get(".messages");

  await page.getByRole("button", { name: "Expand steps" }).click();
  await expect.element(page.getByText("Collapse steps")).toBeInTheDocument();

  // At the top the header is visible. Scrolling past it exposes the skip action.
  expect(document.querySelector(".step-rail-skip")).toBeNull();
  scrollTo(scroller, 320);
  await expect.element(button("Jump to end of steps")).toBeVisible();
  expect(box(".step-header").bottom).toBeLessThan(box(scroller).top);
  expect(box(".trace-collapse-footer").top).toBeGreaterThan(
    box(scroller).bottom + scroller.clientHeight,
  );
  return { scroller, rx };
}

it("lands Collapse steps at the bottom of the reading viewport in one click despite content-visibility: auto", async () => {
  const { scroller } = await mountLongStepChat(true);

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
      content: trailingReply,
      timestamp: 3000,
      status: "done",
    }),
  );
  await expect.element(button("Jump to latest")).toBeVisible();
  expect(Math.abs(scroller.scrollTop - landedTop)).toBeLessThanOrEqual(2);
});

it("offers one skip rail, tracks expanding results and leaves keyboard focus with the reader", async ({
  onTestFinished,
}) => {
  await themedViewport(1280, 800, "light");
  const transcript = (count: number) => (
    <>
      <div className="messages" style={{ height: 500 }}>
        <div className="messages-content">
          <pre>{reply.events![11].toolResult}</pre>
          <StepTimeline blocks={[{ kind: "steps", events: events.slice(0, count) }]} />
          <div style={{ whiteSpace: "pre-wrap" }}>{trailingReply}</div>
        </div>
      </div>
      <textarea />
    </>
  );
  const view = render(transcript(events.length - 2));
  const host = get(".messages");
  const group = get(".step-group");
  const header = get(".step-header", group);
  const toggle = get(".trace-header-toggle", group);
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  for (const target of [toggle, header, header, toggle]) {
    const wasOpen = toggle.getAttribute("aria-expanded") === "true";
    fireEvent.click(target);
    expect(toggle.getAttribute("aria-expanded")).toBe(String(!wasOpen));
  }
  fireEvent.click(header);
  const footer = get(".trace-collapse-footer", group);
  const collapse = get("button", footer);
  const skip = () => get(".step-rail-skip", group);
  scrollTo(host, 200);
  await nextPaint();
  expect(box(header).top).toBeGreaterThan(box(host).bottom);
  expect(document.querySelectorAll(".step-rail-col")).toHaveLength(1);
  expect(document.querySelector(".step-rail-skip")).toBeNull();
  scrollTo(host, host.scrollTop + box(header).bottom - box(host).top + 80);
  await expect.element(button("Jump to end of steps")).toBeVisible();

  let pins = 0;
  const slack = attachTranscriptTailSlack(host, get(".messages-content"), () => pins++);
  onTestFinished(() => slack.dispose());
  const start = host.scrollTop;
  fireEvent.click(skip(), { detail: 1 });
  expect(group.hasAttribute("data-skipping")).toBe(true);
  expect(host.hasAttribute("data-skipping")).toBe(true);
  expect(slack.pending).toBe(true);
  expect(hasTranscriptTailSlack(host)).toBe(false);
  expect(footer.classList.contains("landed")).toBe(false);
  await new Promise(requestAnimationFrame);
  expect(host.scrollTop).toBeGreaterThan(start);
  expect(box(footer).top).toBeGreaterThan(box(host).bottom);
  const interrupted = host.scrollTop;
  fireEvent.wheel(host, { deltaY: -40 });
  await nextPaint();
  expect(host.scrollTop).toBe(interrupted);
  expect(group.hasAttribute("data-skipping")).toBe(false);
  expect(footer.classList.contains("landed")).toBe(false);

  // New recorded tool calls can move the destination while the reader is gliding.
  fireEvent.click(skip(), { detail: 0 });
  expect(document.activeElement).toBe(collapse);
  const input = get("textarea");
  input.focus({ preventScroll: true });
  await new Promise(requestAnimationFrame);
  expect(host.scrollTop).toBeGreaterThan(interrupted);
  const oldBottom = box(footer).bottom + host.scrollTop;
  view.rerender(transcript(events.length - 1));
  expect(box(footer).bottom + host.scrollTop).toBeGreaterThan(oldBottom);
  await expect.poll(() => slack.pending).toBe(false);
  await expect.element(button("Jump to end of steps")).not.toBeInTheDocument();
  expect(document.activeElement).toBe(input);
  expect(group.hasAttribute("data-skipping")).toBe(false);
  expect(host.hasAttribute("data-skipping")).toBe(false);
  expect(footer.classList.contains("landed")).toBe(true);
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  expect(pins).toBe(1);
  expect(Math.abs(box(host).bottom - box(footer).bottom - 56)).toBeLessThanOrEqual(1);

  // Resize alone can put the footer out of view again.
  const landed = host.scrollTop;
  view.rerender(transcript(events.length));
  await expect.element(button("Jump to end of steps")).toBeVisible();
  expect(host.scrollTop).toBe(landed);
});

it("lands immediately at the tail with reduced motion and restores focus on collapse", async ({
  onTestFinished,
}) => {
  const session = cdp();
  onTestFinished(async () => {
    await session.send("Emulation.setEmulatedMedia", { features: [] });
  });
  await session.send("Emulation.setEmulatedMedia", {
    features: [{ name: "prefers-reduced-motion", value: "reduce" }],
  });
  const { scroller: host } = await mountLongStepChat(false);
  const toggle = get(".step-group > .trace-header-toggle");
  const footer = get(".trace-collapse-footer");
  const collapse = get("button", footer);
  fireEvent.click(get(".step-rail-skip"), { detail: 0 });
  expect(host.scrollTop).toBe(host.scrollHeight - host.clientHeight);
  expect(hasTranscriptTailSlack(host)).toBe(false);
  expect(footer.classList.contains("landed")).toBe(false);
  expect(document.activeElement).toBe(collapse);
  fireEvent.click(collapse);
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  expect(document.activeElement).toBe(toggle);
});
