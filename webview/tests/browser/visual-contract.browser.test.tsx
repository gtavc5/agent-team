import { fireEvent, render } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { cdp, page, userEvent, type Locator } from "vitest/browser";
import type {} from "@vitest/browser-playwright";
import { MdBlock } from "../../src/chat/markdown";
import { BannerItem, EventItem, MessageItem, StepGroup } from "../../src/chat/messages";
import { TranscriptChoiceScope } from "../../src/chat/transcriptChoices";
import { SidePanel } from "../../src/panels/SidePanel";
import { PanelFallback } from "../../src/shell/WorkspaceView";
import { AgentsPanel } from "../../src/panels/AgentsPanel";
import { initFrame } from "../fakeSocket";
import {
  bounds,
  box,
  centerY,
  cleanupSocketApp,
  contentsRange,
  emulateMotion,
  emulateTouch,
  expectInViewport,
  expectNoHorizontalOverflow,
  expectTouchCorners,
  get,
  hits,
  mountSocketApp,
  socketReceiver,
  tapCenter,
  tapPoint,
  themes,
  useTheme as applyTheme,
} from "../helpers/appBrowserKit";
import { agentsActions } from "../helpers/agentsPanel";
import { nextPaint } from "../helpers/browser";
import { renderTranscript } from "../helpers/transcriptBrowserKit";
import { paintedContrast } from "../helpers/contrast";
import { agent, message, objective, project, workspace } from "../helpers/fixtures";
import { stubHealth } from "../helpers/sidebar";
import "../../src/fonts/sarasa-mono-sc/regular/result.css";
import "../../src/fonts/sarasa-mono-sc/bold/result.css";
import "../../src/styles.css";

const alpha = agent("Alpha", { name: "Alpha", state: "working" });
const beta = agent("Beta", { name: "Beta", isDefault: false, state: "idle", retryPending: true });
const reply = message("reply", { agentId: alpha.id, content: "Review the release notes." });
const session = workspace("visual", { name: "Visual contract", agents: [alpha, beta] });
const trigger = () => page.getByRole("button", { name: "Stop running agents (2)" });
const stopMenu = () => page.getByRole("group", { name: "Stop running turns" });
const no = () => {};

function bootComposer(room = session, row = reply) {
  stubHealth();
  const { sock } = mountSocketApp(room.id, initFrame([room]));
  socketReceiver(sock).historyPage(room.id, [row]);
  return sock;
}

const queuedDraft = (id: string) =>
  message(id, {
    kind: "user",
    agentId: null,
    content: "Restore this draft",
    status: "queued",
    queuedFor: alpha.id,
  });

afterEach(async () => {
  cleanupSocketApp();
  await emulateTouch(false);
  await emulateMotion();
});

function backgrounds(element: Element) {
  const colors: string[] = [];
  for (let layer: Element | null = element; layer; layer = layer.parentElement) {
    colors.unshift(getComputedStyle(layer).backgroundColor);
  }
  return colors;
}

function expectLegible(element: Element, minimum = 4.5, overlay?: string) {
  expect(
    paintedContrast(getComputedStyle(element).color, backgrounds(element).concat(overlay ?? []), {
      opaque: true,
      validateColors: !!overlay,
    }),
    element.textContent ?? "",
  ).toBeGreaterThanOrEqual(minimum);
}

// These are hittable CSS rectangles, not the size of the painted glyphs.
function expectHittable(element: Element, minimum = 1) {
  const rect = box(element);
  expectInViewport(element);
  expect(Math.min(rect.width, rect.height)).toBeGreaterThanOrEqual(minimum);
  for (const sign of [-1, 1]) expect(hits(element, rect, (sign * rect.width) / 4)).toBe(true);
}

function composerGeometry() {
  return {
    document: [document.documentElement.scrollWidth, document.documentElement.scrollHeight],
    transcript: bounds(".messages"),
    input: bounds(".chat-input"),
    stop: bounds(trigger().element()),
  };
}

function expectComposerActionsFit() {
  expectNoHorizontalOverflow(0, document.documentElement, get(".input-row"));
  for (const action of [trigger(), page.getByRole("button", { name: "Queue", exact: true })]) {
    expectHittable(action.element());
    expectTouchCorners(action.element(), 44, 44);
  }
}

async function expectMenuReachable() {
  await expect.element(stopMenu()).toBeVisible();
  expect(box(stopMenu().element()).bottom).toBeLessThanOrEqual(box(trigger().element()).top);
  for (const action of stopMenu().getByRole("button").elements()) expectHittable(action, 24);
}

async function expectComposerSettled(before: ReturnType<typeof composerGeometry>) {
  // Touch tap holds :active press scale briefly (~150 ms in Blink) and transitions
  // scale back on release. Surrounding layout must never shift,
  // and the Stop button must return to its exact resting box once released.
  const immediate = composerGeometry();
  expect({
    document: immediate.document,
    transcript: immediate.transcript,
    input: immediate.input,
  }).toEqual({
    document: before.document,
    transcript: before.transcript,
    input: before.input,
  });
  await expect.poll(() => composerGeometry()).toEqual(before);
}

async function narrowStop() {
  expect(matchMedia("(hover: none)").matches).toBe(true);
  const sock = bootComposer();
  const input = page.elementLocator(get(".chat-input"));
  await input.fill("One line");
  expectComposerActionsFit();
  const singleLine = composerGeometry();
  await input.fill("Long draft\n".repeat(100));
  expect(box(input.element()).height).toBeGreaterThan(singleLine.input.height);
  await input.fill("One line");
  expect(composerGeometry()).toEqual(singleLine);
  await input.fill("First line\nSecond line\nThird line");
  const before = composerGeometry();
  expect(before.input.height).toBeGreaterThan(singleLine.input.height);
  expect(before.stop.y + before.stop.height).toBe(singleLine.stop.y + singleLine.stop.height);
  expectComposerActionsFit();

  socketReceiver(sock).receive({ type: "error", message: "A long error message ".repeat(16) });
  const { left, right, bottom } = box(".error-toast");
  expect(left).toBeGreaterThanOrEqual(16);
  expect(left).toBeCloseTo(innerWidth - right);
  expect(bottom).toBeLessThan(box(".input-area").top);
  expectComposerActionsFit();
  get(".error-toast").click();

  await tapCenter(trigger().element(), true);
  await expectMenuReachable();
  await expectComposerSettled(before);
  await tapCenter(input.element(), true);
  await expect.element(stopMenu()).not.toBeInTheDocument();
  expect(sock.frames("interrupt")).toEqual([]);

  await expect.element(input).toHaveFocus();
  await userEvent.tab();
  await expect.element(page.getByRole("button", { name: "Voice input" })).toHaveFocus();
  await userEvent.tab();
  await expect.element(trigger()).toHaveFocus();
  await userEvent.keyboard("{Enter}{ArrowDown}");
  await expect.element(stopMenu().getByRole("button", { name: "Stop Alpha" })).toHaveFocus();
  await userEvent.keyboard("{ArrowUp}");
  await expect.element(stopMenu().getByRole("button", { name: "Stop all (2)" })).toHaveFocus();
  await userEvent.keyboard("{Escape}");
  await expect.element(trigger()).toHaveFocus();
  await expect.element(stopMenu()).not.toBeInTheDocument();
  expect(sock.frames("interrupt")).toEqual([]);

  await tapCenter(trigger().element(), true);
  await expectMenuReachable();
  await tapCenter(stopMenu().getByRole("button", { name: "Stop Beta" }).element(), true);
  await expect.element(stopMenu()).not.toBeInTheDocument();
  expect(sock.frames("interrupt")).toEqual([
    { type: "interrupt", workspaceId: session.id, agentId: beta.id },
  ]);
  await expectComposerSettled(before);
  expectComposerActionsFit();
}

async function sessionOverview() {
  await emulateMotion("reduce");
  const advisors = ["Laffey", "Perseus", "Ayanami"].map((name, i) =>
    agent(name, { name, context: { tokens: (i + 1) * 120000, window: 828000 } }),
  );
  const worker = workspace("worker", {
    name: "Shorekeeper: a long worker title ".repeat(4),
    agents: [agent("a", { name: "Shorekeeper" })],
    awaitsUser: true,
  });
  const lead = workspace("lead", { agents: advisors });
  const archived = workspace("archived", { archivedAt: Date.now(), agents: advisors });
  const busy = workspace("busy", {
    agents: [
      agent("running", { state: "working" }),
      agent("waiting", { name: "Perseus", state: "waiting" }),
    ],
  });
  const { container } = render(
    <SidePanel
      title="Agents"
      subtitle="Project"
      maximized={false}
      width={null}
      onWidth={no}
      onMaximize={no}
      onClose={no}
    >
      <AgentsPanel
        sessions={[lead, worker, busy, archived]}
        project={undefined}
        activeWsId={lead.id}
        connected
        models={[]}
        overview
        actions={agentsActions({}, () => no)}
      />
    </SidePanel>,
  );
  await document.fonts.ready;
  const cards = [...container.querySelectorAll(".ap-session")];
  function check(card: Element) {
    const title = box(get(".ap-session-name .clip", card));
    const people = [...card.querySelectorAll(".ap-brief-agent")];
    const last = box(get(".agent-avatar", people[people.length - 1]));
    const first = box(get(".agent-avatar", people[0]));
    const dot = box(get(".ap-dot", card));
    // Compare the visible lines, independently of the larger header hit rectangles.
    const top = title.top - box(card).top;
    const bottom = box(card).bottom - last.bottom;
    expect(Math.abs(top - bottom)).toBeLessThan(4);
    expect(bottom).toBeGreaterThan(last.height / 2);
    expect(first.top).toBeGreaterThan(title.bottom);
    expect(first.left + first.width / 2).toBeCloseTo(dot.left + dot.width / 2, 0);
    expect(box(get(".clip", people[0])).left).toBeCloseTo(title.left, 0);
    expectNoHorizontalOverflow(0, card, get(".ap-brief", card));
    for (const control of card.querySelectorAll("button")) expectHittable(control, 44);
  }
  check(cards[0]);
  check(cards[1]);
  const toggle = get(".ap-toggle", cards[1]);
  const title = box(get(".ap-session-name .clip", cards[1]));
  await page.elementLocator(toggle).click();
  await expect.element(page.getByRole("button", { name: /^Fold Shorekeeper/ })).toBeVisible();
  expect(box(get(".ap-agent-name", cards[1])).left).toBeCloseTo(title.left, 0);
  await page.elementLocator(toggle).click();
  const summary = get(".ap-archived > summary", container);
  expectHittable(summary, 44);
  await page.elementLocator(summary).click();
  check(cards[3]);
  const waiting = cards[2].querySelectorAll(".ap-brief-agent")[1];
  const label = get(".clip", waiting);
  const status = get(".ap-brief-meta", waiting);
  expectNoHorizontalOverflow(0, label, status);
  expect(box(label).width).toBeGreaterThan(0);
  const stop = get(".ap-actions button", cards[2]);
  expect(box(status).right).toBeLessThan(box(stop).left);
  expectHittable(stop, 44);
}

async function sessionMotion() {
  await emulateMotion("reduce");
  const worker = workspace("worker", {
    cwd: "/repo/mobile",
    git: { branch: "feat/mobile", dirty: 1, ahead: 0, behind: 0 },
    agents: [
      agent("one", {
        name: "Shorekeeper",
        state: "working",
        effort: "high",
        effortLevels: ["high", "low"],
      }),
    ],
  });
  const task = objective("ui/layout", { sessions: [worker.id], title: "Review the phone layout" });
  const board = project("p", { objectives: [task] });
  const after = Array.from({ length: 10 }, (_, i) => workspace("next" + i, { agents: [alpha] }));
  const view = (overview: boolean) => (
    <AgentsPanel
      sessions={overview ? [worker, ...after] : [worker]}
      activeWsId={worker.id}
      project={board}
      overview={overview}
      connected
      models={[]}
      actions={agentsActions({}, () => no)}
    />
  );
  const { container, rerender } = render(
    <SidePanel
      title="Agents"
      maximized={false}
      width={null}
      onWidth={no}
      onMaximize={no}
      onClose={no}
    >
      {view(true)}
    </SidePanel>,
  );
  await document.fonts.ready;
  await emulateMotion("no-preference");
  const card = get(".ap-session", container);
  const toggle = get(".ap-toggle", card);
  const next = card.nextElementSibling!;
  const top = box(toggle).top;
  const start = box(next).top;
  function seek(fraction: number) {
    for (const animation of card.getAnimations({ subtree: true })) {
      if (animation.effect?.getTiming().iterations === Infinity) continue;
      if (fraction === 1) animation.finish();
      else {
        animation.pause();
        animation.currentTime = Number(animation.effect!.getComputedTiming().endTime) * fraction;
      }
    }
    expect(box(toggle).top).toBeCloseTo(top, 0);
    return box(next).top;
  }
  function checkDetail() {
    const model = get(".ap-meta", container);
    const work = get(".ap-work", container);
    const checkout = page.getByRole("button", { name: "mobile" }).element();
    expect(box(model).bottom).toBeLessThan(box(work).top);
    expect(box(work).bottom).toBeLessThan(box(checkout).top);
    expect(getComputedStyle(work).borderInlineStartStyle).not.toBe("none");
    expect(checkout.getAttribute("aria-expanded")).toBe("false");
  }
  // Stop and Add use the same trailing edge on phones. The old mark must
  // not activate a different command while the content is changing.
  const stop = box(get(".ap-icon-action", card));
  fireEvent.click(toggle);
  seek(0);
  expect(hits(get(".ap-add", card), stop)).toBe(false);
  const opening = seek(0.2);
  const end = seek(1);
  expect(opening).toBeGreaterThan(start);
  expect(opening).toBeLessThan(end);
  // The outgoing subtree is released by React after the transition promises settle.
  await expect.poll(() => hits(get(".ap-add", card))).toBe(true);
  checkDetail();
  const add = box(get(".ap-add", card));
  expectHittable(get(".ap-add", card));
  fireEvent.click(toggle);
  seek(0);
  expect(hits(get(".ap-brief .ap-icon-action", card), add)).toBe(false);
  const closing = seek(0.6);
  expect(closing).toBeLessThan(end);
  expect(closing).toBeGreaterThan(start);
  expect(page.getByRole("button", { name: "mobile" }).query()).toBeNull();
  fireEvent.click(toggle);
  expect(seek(0)).toBeCloseTo(closing, 0);
  expect(seek(1)).toBeCloseTo(end, 0);
  await nextPaint();
  await emulateMotion("reduce");
  fireEvent.click(toggle);
  expect(box(next).top).toBeCloseTo(start, 0);
  const lower = container.querySelectorAll<HTMLElement>(".ap-session")[8];
  const lowerToggle = get(".ap-toggle", lower);
  lowerToggle.scrollIntoView({ block: "end" });
  fireEvent.click(lowerToggle);
  expect(hits(lowerToggle)).toBe(true);
  expect(hits(get(".ap-location", lower))).toBe(true);
  rerender(view(false));
  checkDetail();
}

function compactCardStop() {
  render(
    <div style={{ width: "min(350px, 100%)", height: 200, overflowY: "auto" }}>
      <div style={{ height: 400 }} />
      <AgentsPanel
        sessions={[session]}
        project={undefined}
        activeWsId={null}
        connected
        models={[]}
        overview
        actions={agentsActions({}, () => no)}
      />
    </div>,
  );
  const card = page.getByRole("region", { name: session.name });
  const button = card.getByRole("button", { name: "Stop", exact: true });
  button.element().scrollIntoView({ block: "center" });
  const action = box(button.element());
  const section = box(card.element());
  expect(action.top).toBeGreaterThan(section.top);
  expect(action.bottom).toBeLessThan(section.bottom);
  expectHittable(button.element(), 40);
}

async function desktopStop() {
  const sock = bootComposer();
  const before = composerGeometry();
  await trigger().hover();
  await expectMenuReachable();
  const action = stopMenu().getByRole("button", { name: "Stop Beta" });
  await action.hover();
  await expect.element(action).toBeVisible();
  await page.elementLocator(get(".chat-input")).hover();
  await expect.element(stopMenu()).not.toBeInTheDocument();
  expect(composerGeometry()).toEqual(before);

  await trigger().click();
  await userEvent.keyboard("{ArrowUp}");
  await expect.element(stopMenu().getByRole("button", { name: "Stop all (2)" })).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  await expect.element(stopMenu()).not.toBeInTheDocument();
  expect(sock.frames("interrupt")).toEqual(
    [alpha, beta].map(({ id }) => ({
      type: "interrupt",
      workspaceId: session.id,
      agentId: id,
    })),
  );
}

async function uncertainDeliveryGeometry() {
  const report = message("uncertain", {
    kind: "user",
    agentId: null,
    status: "outcome_unknown",
    from: { workspaceId: "worker", role: "worker", name: "A very long worker name ".repeat(5) },
    content: "Finished",
  });
  bootComposer(session, report);
  await document.fonts.ready;
  const row = get("#msg-uncertain");
  const header = get(".message-header", row);
  const label = get(".delivery-inline", header);
  const note = get(".delivery-outcome-unknown", row);
  expect(label.textContent).toBe("Unconfirmed");
  expect(label.scrollWidth).toBeLessThanOrEqual(label.clientWidth);
  expectNoHorizontalOverflow(0, row, header, note);
  expectLegible(note);
  expect(box(note).top).toBeGreaterThanOrEqual(box(header).bottom);
}

async function queuedActions() {
  const queued = { ...queuedDraft("queued"), canPromote: true };
  const room = { ...session, agents: [{ ...alpha, steerTurnId: "turn" }] };
  const socket = bootComposer(room, queued);
  const steer = page.getByRole("button", { name: "Send into current turn" });
  const remove = page.getByRole("button", { name: "Remove from queue" });
  expectHittable(steer.element());
  expectHittable(remove.element());
  expect(box(steer.element()).right).toBeLessThanOrEqual(box(remove.element()).left);
  expectLegible(steer.element());
  expectLegible(remove.element());

  await page.elementLocator(get(".chat-input")).fill("Keep my draft");
  await remove.click();
  const confirm = page.getByRole("button", {
    name: "Cancel queued message and replace composer draft",
  });
  await expect.element(confirm).toHaveFocus();
  expectHittable(confirm.element());
  expectLegible(confirm.element());
  expectNoHorizontalOverflow(0, get("#msg-queued"));
  await userEvent.keyboard("{Escape}");
  await expect.element(remove).toHaveFocus();
  expect(socket.frames("steer_queued", "cancel_queued")).toEqual([]);
}

async function reducedMotion() {
  const retry = "Rate limit reached. Retrying shortly.";
  const thought = "Checked the release notes.";
  const { container } = renderTranscript(
    <TranscriptChoiceScope id="release-notes">
      <div className="message message-highlight">
        <div className="message-content">
          <BannerItem ev={{ kind: "retry", content: retry }} />
          <StepGroup group={{ step: 0, events: [{ kind: "thinking", content: thought }] }} />
        </div>
      </div>
    </TranscriptChoiceScope>,
    { height: "100dvh" },
  );
  const status = page.getByText(retry, { exact: false });
  const disclosure = page.getByRole("button", { expanded: false });
  await emulateMotion("no-preference");
  // A live effect is the positive control: the media override must change motion.
  expect(
    container
      .getAnimations({ subtree: true })
      .some((animation) => animation.effect?.getTiming().iterations === Infinity),
  ).toBe(true);
  const resting = bounds(disclosure.element());
  await emulateMotion("reduce");
  expect(matchMedia("(prefers-reduced-motion: reduce)").matches).toBe(true);
  await expect.element(status).toBeVisible();
  expectLegible(status.element());
  expect(container.getAnimations({ subtree: true })).toHaveLength(0);
  const motionStarted = vi.fn();
  container.addEventListener("animationstart", motionStarted);
  container.addEventListener("transitionrun", motionStarted);
  expectHittable(disclosure.element());
  await disclosure.click();
  const expanded = page.getByRole("button", { expanded: true });
  await expect.element(page.getByText(thought)).toBeVisible();
  expectHittable(expanded.element());
  expect(bounds(expanded.element())).toEqual(resting);
  expect(container.getAnimations({ subtree: true })).toHaveLength(0);
  await userEvent.keyboard("{Enter}");
  await expect.element(page.getByText(thought)).not.toBeInTheDocument();
  await expect.element(status).toBeVisible();
  await nextPaint();
  expect(motionStarted).not.toHaveBeenCalled();
}

const fence = (code: string, lang = "") => `\`\`\`${lang}\n${code}\n\`\`\``;
const tool = (toolName: string, body: string, timing?: { durationMs: number }) => (
  <EventItem ev={{ kind: "tool_use", toolName, content: `**${toolName}**${body}`, ...timing }} />
);
const summary = (name: string, path: string) => tool(name, ` \`${path}\``);
const msg = (kind: "agent" | "system", content: string) => (
  <MessageItem msg={message(kind, { kind, content })} agents={[]} />
);
const readPath = "/src/example.ts";
const command = "printf '%s' 'a one-line command'";
const codeLine = "One line of message code";
const diagram = fence("digraph { a -> b }", "dot");
const copyButton = (root: ParentNode) => get(".copy-btn", root);
const renderCopyMessage = (children: ReactNode) =>
  render(
    <div className="message" style={{ display: "block" }}>
      {children}
    </div>,
  ).container;

function compactCopy(button: HTMLElement, surface: HTMLElement) {
  const mark = box(button);
  const frame = box(surface);
  expect(mark.top).toBeGreaterThanOrEqual(frame.top);
  expect(mark.bottom).toBeLessThanOrEqual(frame.bottom);
  expect(mark.right).toBeLessThanOrEqual(frame.right);
  expectTouchCorners(button, 36, 32);
  return mark;
}

async function touchCopy() {
  expect(matchMedia("(hover: none) and (pointer: coarse)").matches).toBe(true);
  const write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
  const container = renderCopyMessage(
    <>
      {summary("Read", readPath)}
      {tool("Bash", `\n${fence(command, "bash")}`)}
      {msg("agent", `${fence(codeLine)}\n\n${diagram}`)}
      {msg("system", fence("System code"))}
    </>,
  );
  await document.fonts.ready;
  const blocks = [...container.querySelectorAll<HTMLElement>(".event-summary-line, .code-block")];
  const expected = [readPath, command, codeLine, "digraph { a -> b }", "System code"];
  expect(blocks).toHaveLength(expected.length);
  for (const [i, block] of blocks.entries()) {
    const surface = get("pre", block) ?? block;
    const text = get("code", surface);
    const toggle = get(".diagram-toggle", block);
    if (toggle) compactCopy(toggle, surface);
    const mark = compactCopy(copyButton(block), surface);
    expect(contentsRange(text).getBoundingClientRect().right).toBeLessThan(mark.left - 4);
    write.mockClear();
    await tapPoint({ x: mark.left - 2, y: centerY(mark) });
    await expect.poll(() => write.mock.calls).toEqual([[expected[i]]]);
  }
  const whole = get(".message-actions .btn-copy-message", container);
  write.mockClear();
  await tapCenter(whole, true);
  await expect.poll(() => write.mock.calls[0]?.[0]).toContain(codeLine);
}

async function stickyCopy() {
  const line = `const value = '${"long code ".repeat(32)}';`;
  const sources = [
    fence(line, "ts"),
    fence(Array(50).fill(line).join("\n"), "ts"),
    diagram,
    fence(`digraph { ${Array.from({ length: 30 }, (_, i) => i).join(" -> ")} }`, "dot"),
  ];
  const { container } = renderTranscript(
    <div className="message-content" style={{ flex: "none", paddingBlock: 300 }}>
      <MdBlock>{sources.join("\n\n")}</MdBlock>
    </div>,
    { height: 270 },
  );
  const scroller = get(".messages", container);
  for (const block of container.querySelectorAll(".code-block")) {
    const toggle = get(".diagram-toggle", block);
    checkSurface(block, get("pre", block));
    if (toggle) {
      toggle.click();
      await expect.poll(() => get(".diagram-preview:has(svg)", block)).toBeTruthy();
      checkSurface(block, get(".diagram-preview", block));
    }
  }
  function checkSurface(block: Element, surface: HTMLElement) {
    const actions = get(".code-block-actions, .copy-btn", block);
    surface.scrollLeft = 140;
    if (!block.matches(".code-block--diagram")) expect(surface.scrollLeft).toBe(140);
    const { top, height } = box(surface);
    const start = scroller.scrollTop + top - box(scroller).top;
    for (const offset of [0, height / 2, height - 12, height + 40]) {
      scroller.scrollTop = start + offset;
      const mark = box(actions);
      expect(mark.bottom).toBeLessThanOrEqual(box(surface).bottom);
      if (height > 100 && offset === height / 2) {
        expect(mark.top).toBeGreaterThanOrEqual(box(scroller).top);
        expect(mark.right).toBeLessThan(box(surface).right);
        expect(hits(copyButton(block))).toBe(true);
      }
    }
  }
}

async function goalGeometry() {
  await emulateMotion("reduce");
  const { BoardPage } = await import("../../src/project/BoardPage");
  const task = {
    id: "t",
    text: "Verify the installation guide",
    state: "review" as const,
    session: "writer",
  };
  const plan = objective("docs/install", {
    title: "Installation guide",
    goal: "Let readers install the app without guessing which package to use.",
    tasks: [task],
  });
  const board = project("docs", { objectives: [plan] });
  const worker = workspace(task.session, {
    agents: [agent("writer", { goal: "Check every step in a clean directory." })],
  });
  const edge = (el: Element) => {
    expect(box(el).height).toBeGreaterThan(0);
    const style = getComputedStyle(el);
    expect(parseFloat(style.borderInlineStartWidth)).toBeGreaterThan(0);
    expect(paintedContrast(style.borderInlineStartColor, backgrounds(el))).toBeGreaterThanOrEqual(
      3,
    );
    expectNoHorizontalOverflow(1, el);
    return style.borderInlineStartColor;
  };
  const agents = render(
    <AgentsPanel
      sessions={[worker]}
      project={board}
      activeWsId={worker.id}
      connected
      models={[]}
      actions={agentsActions({}, () => no)}
    />,
  );
  const goalColor = edge(page.getByRole("note", { name: "Agent goal" }).element());
  expect(edge(get(".ap-work"))).toBe(goalColor);
  expectLegible(get(".ap-goal"));
  expectLegible(get(".ap-task"));
  agents.unmount();
  render(
    <BoardPage
      project={board}
      sessions={new Map()}
      onClose={no}
      onOpenSession={no}
      onRename={no}
      onDelete={no}
    />,
  );
  const card = get(".bp-card");
  expect(edge(get(".bp-card-goal", card))).toBe(goalColor);
  expectLegible(get(".bp-card-goal", card));
  const stage = get(".bp-stage", card);
  expectLegible(stage);
  const review = getComputedStyle(stage).color;
  expect(review).not.toBe(goalColor);
  await page.elementLocator(card).click();
  expect(edge(get(".bp-goal"))).toBe(goalColor);
  expectLegible(get(".bp-goal"));
  expect(getComputedStyle(get(".bp-task-mark")).color).toBe(review);
}

async function scheduleGeometry() {
  const now = Date.now();
  const date = now - 60_000;
  const upcoming = now + 30 * 60_000;
  const later = now + 90 * 60_000;
  const pendingRoom = {
    ...session,
    schedules: [
      {
        id: "soon",
        workspaceId: session.id,
        text: "Check CI status after rebase.",
        trigger: { kind: "once" as const, runAt: upcoming },
        createdAt: date,
        createdBy: "user" as const,
        status: "scheduled" as const,
        triggerId: "check-ci",
      },
      {
        id: "later",
        workspaceId: session.id,
        text: "Post release summary.",
        trigger: { kind: "once" as const, runAt: later },
        createdAt: date,
        createdBy: "agent" as const,
        status: "scheduled" as const,
        triggerId: "release-summary",
      },
    ],
  };
  const sock = bootComposer(pendingRoom);
  socketReceiver(sock).historyPage(session.id, [
    message("sched-fired", {
      kind: "user",
      agentId: null,
      content: "Check CI status after rebase.",
      triggerId: "check-ci",
    }),
    message("sched-reply", {
      kind: "agent",
      agentId: alpha.id,
      content: "Scheduled the follow-up.",
      events: [
        {
          kind: "tool_use",
          toolName: "mcp__panel__schedule_message",
          toolUseId: "t-sched",
          toolInput: { tool: "schedule_message", scheduleAction: "create", runAt: upcoming },
          content: "**schedule_message** Schedule message\n\n> Check CI status after rebase.",
          toolResult: JSON.stringify({ id: "soon", status: "scheduled" }),
        },
      ],
    }),
  ]);
  const hitMin = innerWidth <= 768 ? 40 : 32;

  // Transcript schedule banner and fired user header badge stay legible and aligned without overflow.
  const firedRow = get("#msg-sched-fired");
  const firedAuthor = get(".user-author", firedRow);
  expect(box(firedAuthor).width).toBeGreaterThan(0);
  expect(firedAuthor.scrollWidth).toBeLessThanOrEqual(firedAuthor.clientWidth);
  const firedBadge = get(".message-scheduled", firedRow);
  expectLegible(firedBadge);
  const banner = get(".banner-schedule");
  expectNoHorizontalOverflow(1, banner);
  expectLegible(get(".banner-label", banner));
  expectLegible(get(".schedule-banner-time", banner));

  // Composer pen menu clock entry and next-time trigger fit without overflow.
  const input = get<HTMLTextAreaElement>(".chat-input");
  const left = box(input).left;
  await page.elementLocator(input).fill("Follow up");
  expectComposerActionsFit();
  const time = get(".composer-schedule-time");
  expect(time.clientWidth).toBeGreaterThanOrEqual(time.scrollWidth);
  expect(box(input).left).toBe(left);
  expect(box(input).width).toBeGreaterThan(100);
  await page.elementLocator(input).fill("");
  const pen = page.getByRole("button", { name: "Selection mode" }).element() as HTMLButtonElement;
  expectTouchCorners(pen, 44, 44);
  pen.focus();
  await userEvent.keyboard("{ArrowUp}");
  const clockBtn = page.getByRole("button", { name: "Schedule a message" }).element();
  expectHittable(clockBtn);
  expectTouchCorners(clockBtn, 40, 40);
  await userEvent.keyboard("{Escape}");
  expect(document.activeElement).toBe(pen);
  const pendingTrigger = get(".composer-schedule-trigger");
  expectTouchCorners(pendingTrigger, 40, 40);
  expectLegible(get(".composer-schedule-time", pendingTrigger));
  expectLegible(get(".composer-schedule-count", pendingTrigger));
  expectNoHorizontalOverflow(0, document.documentElement, get(".input-row"));

  // Switch to missed state: error styling takes priority over the scheduled state.
  socketReceiver(sock).receive({
    type: "workspace_updated",
    workspace: {
      ...session,
      schedules: [
        {
          id: "missed",
          workspaceId: session.id,
          text: "Follow up on the release notes.",
          trigger: { kind: "once", runAt: date },
          createdAt: date - 60_000,
          createdBy: "user",
          status: "missed",
          triggerId: "release-follow-up",
        },
      ],
    },
  });
  const edge = page.getByRole("button", { name: "1 unsent" });
  expectLegible(edge.element());
  await edge.click();
  const panel = page.getByRole("group", { name: "Scheduled messages" }).element();
  // Measure rendered boxes: the list fits above the editor without covering it.
  expectInViewport(panel);
  expect(box(panel).bottom).toBeLessThanOrEqual(box(".input-row").top);
  expectNoHorizontalOverflow(1, panel);
  expectLegible(get(".attention-missed", panel));
  expectHittable(page.getByRole("button", { name: "Send now" }).element(), hitMin);
  await userEvent.keyboard("{Escape}");
  expect(document.activeElement).toBe(edge.element());
  await page.elementLocator(get(".chat-input")).fill("/schedule");
  await userEvent.keyboard("{Enter}");
  await page.getByLabelText("Message", { exact: true }).fill("Follow up");
  // Measure settled hit boxes, not the dialog's animated entrance scale.
  await Promise.all(
    page
      .getByRole("dialog")
      .element()
      .getAnimations()
      .map((a) => a.finished),
  );
  const presets = ["+15m", "+1h", "+3h", "Tomorrow at 9"].map((name) =>
    page.getByRole("button", { name }).element(),
  );
  for (const preset of presets) {
    expectLegible(preset);
    expectHittable(preset, hitMin);
  }
  // All four quick-time presets share one horizontal row.
  const firstTop = box(presets[0]).top;
  for (const preset of presets.slice(1))
    expect(Math.abs(box(preset).top - firstTop)).toBeLessThanOrEqual(2);
  await page.getByLabelText(/^Local time/).fill("2000-01-01T10:00");
  await page.getByRole("button", { name: "Schedule message" }).click();
  const alert = page.getByRole("alert").element();
  expectLegible(alert);
  await cdp().send("Emulation.setTimezoneOverride", { timezoneId: "America/New_York" });
  try {
    await page.getByLabelText(/^Local time/).fill("2030-11-03T01:30");
    const second = page.getByRole("radio", { name: "Second (UTC−5)" });
    await second.click();
    expectInViewport(second.element());
    expectLegible(second.element().closest("label")!);
  } finally {
    await cdp().send("Emulation.setTimezoneOverride", { timezoneId: "" });
  }
}

async function tabFrom(control: Locator) {
  (control.element() as HTMLElement).focus();
  await userEvent.tab();
}

function expectVisibleFocus(element: Element) {
  expect(document.activeElement).toBe(element);
  expect(element.matches(":focus-visible")).toBe(true);
  const style = getComputedStyle(element);
  expect(style.outlineStyle).not.toBe("none");
  expect(parseFloat(style.outlineWidth)).toBeGreaterThan(0);
  expect(
    paintedContrast(style.outlineColor, backgrounds(element), { opaque: true }),
  ).toBeGreaterThanOrEqual(3);
}

async function disabledPin() {
  render(
    <div style={{ position: "relative", height: "100dvh", width: "65vw" }}>
      <SidePanel
        title="Files"
        pinned={false}
        maximized={false}
        width={null}
        onPin={no}
        onMaximize={no}
        onClose={no}
        onWidth={no}
      >
        Repository files
      </SidePanel>
    </div>,
  );
  const maximize = page.getByRole("button", { name: "Maximise over the chat" });
  const close = page.getByRole("button", { name: "Close Files" });
  const enabled = page.getByRole("button", { name: "Pin beside the chat", exact: true });

  const iconContrast = (control: Locator) => {
    const el = control.element();
    const { color, opacity } = getComputedStyle(el);
    return paintedContrast(
      `color-mix(in srgb, ${color} ${Number(opacity) * 100}%, transparent)`,
      backgrounds(el),
      { opaque: true },
    );
  };
  await expect.element(enabled).toBeEnabled();
  const enabledContrast = iconContrast(enabled);
  expect(enabledContrast).toBeGreaterThanOrEqual(3);
  await tabFrom(maximize);
  await expect.element(enabled).toHaveFocus();

  await page.viewport(840, 800);
  const disabled = page.getByRole("button", { name: "Too narrow to pin beside the chat" });
  await expect.element(disabled).toBeDisabled();
  const disabledContrast = iconContrast(disabled);
  expect(disabledContrast).toBeLessThan(enabledContrast);
  await disabled.hover();
  expect(iconContrast(disabled)).toBe(disabledContrast);
  await tabFrom(maximize);
  await expect.element(close).toHaveFocus();
}

async function filesFallbackGeometry() {
  const desktopMode = window.innerWidth > 768;
  const hitMin = desktopMode ? 24 : 40;

  const frame = (failed: boolean) => (
    <div className="app">
      <SidePanel
        title="Files"
        subtitle="clice"
        kind="wide"
        pinned
        maximized={false}
        width={desktopMode ? 520 : null}
        flush
        onPin={no}
        onMaximize={no}
        onClose={no}
        onWidth={no}
      >
        <PanelFallback subject="files" failed={failed} retry={no} />
      </SidePanel>
    </div>
  );
  const view = render(frame(false));
  const aside = page.getByRole("complementary", { name: "Files" }).element();
  const status = page.getByRole("status").element();
  expectInViewport(status);
  expectNoHorizontalOverflow(0, aside);
  expectLegible(status);

  view.rerender(frame(true));
  const alert = page.getByRole("alert").element();
  const retryLocator = page.getByRole("button", { name: "Retry" });
  const retry = retryLocator.element();
  expectInViewport(alert);
  expectInViewport(retry);
  expectNoHorizontalOverflow(0, aside);
  expectLegible(alert);
  expectLegible(retry);
  expectHittable(retry, hitMin);
  await tabFrom(page.getByRole("button", { name: "Close Files" }));
  expectVisibleFocus(retry);
  await userEvent.keyboard("{Enter}");

  expect(document.activeElement).toBe(aside);
}

type Theme = (typeof themes)[number];
type Viewport = { width: number; height?: number; touch?: boolean };
const desktop = { width: 1280 };
const phone = { width: 390, height: 844, touch: true };
const compact = { ...phone, height: 800 };
const copyPhone = { ...phone, width: 402, height: 674 };

type Probe = () => void | Promise<void>;
function specimen(surface: string, run: Probe, theme: Theme, viewport: Viewport) {
  return { surface, run, theme, ...viewport };
}

const specimens = [
  ...themes.flatMap((theme) => [
    specimen("queued actions and draft confirmation", queuedActions, theme, phone),
    specimen("unconfirmed report attached to its row", uncertainDeliveryGeometry, theme, phone),
    specimen(
      "goal markers across the session and board",
      goalGeometry,
      theme,
      theme === "light" ? desktop : phone,
    ),
  ]),
  specimen("scheduled messages popover", scheduleGeometry, "dark", phone),
  specimen("scheduled messages with Stop and Queue", scheduleGeometry, "light", {
    ...phone,
    width: 320,
  }),
  specimen("pin availability and keyboard access", disabledPin, "light", { width: 1000 }),
  specimen("Files panel loading and error recovery", filesFallbackGeometry, "dark", phone),
  specimen("single-line touch copy", touchCopy, "light", copyPhone),
  specimen("sticky code and diagram controls", stickyCopy, "dark", desktop),
  specimen("transcript status and disclosure in reduced motion", reducedMotion, "dark", compact),
  specimen("composer Stop with touch and keyboard", narrowStop, "light", { ...phone, width: 320 }),
  specimen("session card alignment", sessionOverview, "dark", { ...phone, width: 402 }),
  specimen("session card alignment", sessionOverview, "light", { ...phone, width: 320 }),
  specimen("session disclosure motion and detail parity", sessionMotion, "dark", phone),
  specimen("session disclosure motion and detail parity", sessionMotion, "light", desktop),
  specimen("collapsed Agents card Stop after scrolling", compactCardStop, "dark", compact),
  specimen("composer Stop hover and keyboard", desktopStop, "dark", desktop),
];

it.each(specimens)(
  "$surface at $width px in $theme",
  async ({ width, height = 800, theme, touch, run }) => {
    await page.viewport(width, height);
    applyTheme(theme);
    if (touch) await emulateTouch(true);
    await run();
  },
);

it("keeps transcript attachment bounds on desktop and compact viewports", async () => {
  const images = [
    [960, 480],
    [480, 960],
  ].map(([width, height]) => ({
    name: `Attachment ${width}`,
    url: `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"/>`)}`,
  }));
  const row = message("attachment", { kind: "user", agentId: null, images });
  const { container } = render(<MessageItem msg={row} agents={[]} />);
  const attachments = [...container.querySelectorAll<HTMLImageElement>(".msg-images img")];
  await Promise.all(attachments.map((image) => image.decode()));
  for (const [width, height] of [
    [1280, 844],
    [390, 844],
    [1280, 480],
  ]) {
    await page.viewport(width, height);
    for (const image of attachments) {
      const rect = box(image);
      expectInViewport(image);
      const preview = image.closest("button")!;
      expect(preview.clientWidth).toBeCloseTo(rect.width, 0);
      expectInViewport(preview);
      expect(rect.width / rect.height).toBeCloseTo(image.naturalWidth / image.naturalHeight, 1);
    }
  }
});

it.each([1280, 390])("keeps workflow source inside its disclosure at %i px", async (width) => {
  await page.viewport(width, 800);
  const content = "Starting review.\n\n```js workflow\nconst reviewResult = 42;\n```";
  const row = message("workflow", {
    content,
    events: [
      {
        kind: "tool_use",
        toolName: "subagent",
        toolUseId: "workflow",
        content: '**subagent**\n```json\n{"workflow":true}\n```',
        contentOffset: content.length,
      },
      {
        kind: "subagent_start",
        content: "",
        toolUseId: "workflow",
        contentOffset: content.length,
        subagent: { taskId: "review", description: "Review", status: "running" },
      },
    ],
  });
  render(<MessageItem msg={row} agents={[]} />);
  await expect.element(page.getByText("Starting review.")).toBeVisible();
  expect(get("#msg-workflow").textContent).not.toContain("const reviewResult = 42;");
  await page.getByRole("button", { name: "Expand steps" }).click();
  const code = page.getByText("const reviewResult = 42;", { exact: true });
  await expect.element(code).toBeVisible();
  expectInViewport(code.element());
});

it.each(themes)(
  "aligns single-DOM avatar tangents on wide and full-width body on narrow in %s",
  async (theme) => {
    applyTheme(theme);
    await emulateMotion("reduce");
    const speaker = agent("laffey", {
      name: "Laffey",
      model: "antigravity-acp/gemini-4-neon",
      effort: "high",
      context: { tokens: 120_000, window: 828_000 },
    });
    const userRow = message("u1", {
      kind: "user",
      agentId: null,
      content:
        "Use our conversation and the quoted context to interpret my annotations as a whole without any drop-cap indent jump on the first line.\n\nSecond paragraph also stays flush left under the avatar.",
    });
    const workerReportRow = message("w1", {
      kind: "user",
      agentId: null,
      from: { workspaceId: "worker-1", role: "worker", name: "Laffey: UI polish" },
      content: "Finished:\n\nImplemented the responsive layout across narrow and wide viewports.",
    });
    const agentRow = message("a1", {
      kind: "agent",
      agentId: speaker.id,
      model: speaker.model,
      effort: speaker.effort ?? undefined,
      context: speaker.context,
      content: "Verified alignment across wide and narrow containers.",
    });
    const agentPlainRow = message("a-plain", {
      kind: "agent",
      agentId: speaker.id,
      model: speaker.model,
      content:
        "Status-less agent reply that wraps across multiple lines without indenting line one.\n\nSecond paragraph also starts flush left.",
    });
    const compactRow = message("a2", {
      kind: "agent",
      agentId: speaker.id,
      model: speaker.model,
      content: "Compact follow-up paragraph.",
    });

    const { container } = renderTranscript(
      <>
        <MessageItem msg={userRow} agents={[speaker]} />
        <MessageItem msg={workerReportRow} agents={[speaker]} workerAgent={speaker} />
        <MessageItem msg={agentRow} agents={[speaker]} onOpenContext={no} />
        <MessageItem msg={agentPlainRow} agents={[speaker]} />
        <MessageItem msg={compactRow} agents={[speaker]} compact />
      </>,
      { height: "720px" },
    );
    await document.fonts.ready;
    const scroller = get<HTMLElement>(".messages", container);

    // Wide (>560px): Discord 2-column grid with top/bottom flush avatar on 2-line meta messages.
    await page.viewport(1280, 800);
    scroller.style.width = "820px";
    await nextPaint();
    for (const id of ["msg-u1", "msg-w1", "msg-a1"]) {
      const row = get(`#${id}`, container);
      expect(row.querySelectorAll(":scope > .message-gutter")).toHaveLength(1);
      expect(row.querySelectorAll(":scope > .message-meta")).toHaveLength(1);
      expect(row.querySelectorAll(":scope > .message-body")).toHaveLength(1);
    }
    const agentWide = get("#msg-a1", container);
    const wideAvatar = box(get(".message-gutter .agent-avatar", agentWide));
    const wideHeader = box(get(".message-header", agentWide));
    const wideStatus = box(get(".message-status", agentWide));
    const wideMeta = box(get(".message-meta", agentWide));
    const wideBody = box(get(".message-body", agentWide));
    expect(Math.abs(wideAvatar.top - wideHeader.top)).toBeLessThanOrEqual(1);
    expect(Math.abs(wideAvatar.bottom - wideStatus.bottom)).toBeLessThanOrEqual(1);
    expect(Math.abs(wideAvatar.height - wideMeta.height)).toBeLessThanOrEqual(1);
    expect(wideBody.left).toBeGreaterThanOrEqual(wideAvatar.right);
    expectNoHorizontalOverflow(0, agentWide);

    const workerWide = get("#msg-w1", container);
    const wideWorkerMeta = get(".message-meta", workerWide);
    const wideWorkerBody = get(".message-body", workerWide);
    const wideWorkerPrefix = get(".worker-report-prefix", wideWorkerMeta);
    expect(wideWorkerBody.querySelector(".worker-report-prefix")).toBeNull();
    expect(wideWorkerBody.textContent).not.toMatch(/^Finished:/);
    const wideWorkerAvatar = box(get(".message-gutter .avatar-from", workerWide));
    const wideWorkerHeader = box(get(".message-header", wideWorkerMeta));
    const wideWorkerBadgeAvatar = box(get(".worker-report-avatar", wideWorkerPrefix));
    expect(Math.abs(wideWorkerAvatar.height - wideAvatar.height)).toBeLessThanOrEqual(0.5);
    expect(Math.abs(wideWorkerAvatar.top - wideWorkerHeader.top)).toBeLessThanOrEqual(1);
    expect(Math.abs(wideWorkerAvatar.bottom - wideWorkerBadgeAvatar.bottom)).toBeLessThanOrEqual(1);
    expect(box(wideWorkerBody).left).toBeGreaterThanOrEqual(wideWorkerAvatar.right);
    expectNoHorizontalOverflow(0, workerWide);

    const userWide = get("#msg-u1", container);
    const wideUserAvatar = box(get(".message-gutter .avatar-user", userWide));
    const wideUserHeader = box(get(".message-header", userWide));
    const wideUserBody = box(get(".message-body", userWide));
    expect(Math.abs(wideUserAvatar.top - wideUserHeader.top)).toBeLessThanOrEqual(1.5);
    expect(wideUserBody.left).toBeGreaterThanOrEqual(wideUserAvatar.right);
    expect(wideUserBody.top - wideUserHeader.bottom).toBeLessThanOrEqual(6);

    // Narrow (<=560px): pure CSS Grid top avatar row + flush-left full-width body on all messages.
    for (const [vw, containerW] of [
      [1280, "520px"],
      [390, "100%"],
    ] as const) {
      await page.viewport(vw, 844);
      scroller.style.width = containerW;
      await nextPaint();

      const narrowAvatar = box(get(".message-gutter .agent-avatar", agentWide));
      const narrowHeader = box(get(".message-header", agentWide));
      const narrowStatus = box(get(".message-status", agentWide));
      const narrowMeta = box(get(".message-meta", agentWide));
      const narrowBody = box(get(".message-body", agentWide));
      expect(narrowAvatar.height).toBeGreaterThanOrEqual(37.5);
      expect(narrowAvatar.height).toBeLessThanOrEqual(38.5);
      expect(Math.abs(narrowAvatar.top - narrowHeader.top)).toBeLessThanOrEqual(1);
      expect(Math.abs(narrowAvatar.bottom - narrowStatus.bottom)).toBeLessThanOrEqual(1);
      expect(Math.abs(narrowBody.left - narrowAvatar.left)).toBeLessThanOrEqual(1.5);
      expect(narrowBody.top).toBeGreaterThanOrEqual(narrowAvatar.bottom);
      expect(narrowBody.width).toBeGreaterThan(narrowMeta.width + 30);
      expectNoHorizontalOverflow(0, agentWide);

      // Worker report shares the exact same 2-line .message-meta alignment as agent messages.
      const narrowWorkerMeta = get(".message-meta", workerWide);
      const narrowWorkerBody = get(".message-body", workerWide);
      const narrowWorkerAvatar = box(get(".message-gutter .avatar-from", workerWide));
      const narrowWorkerHeader = box(get(".message-header", narrowWorkerMeta));
      const narrowWorkerBadgeAvatar = box(
        get(".worker-report-prefix .worker-report-avatar", narrowWorkerMeta),
      );
      const narrowWorkerBodyBox = box(narrowWorkerBody);
      expect(Math.abs(narrowWorkerAvatar.height - narrowAvatar.height)).toBeLessThanOrEqual(0.5);
      expect(Math.abs(narrowWorkerAvatar.top - narrowWorkerHeader.top)).toBeLessThanOrEqual(1);
      expect(
        Math.abs(narrowWorkerAvatar.bottom - narrowWorkerBadgeAvatar.bottom),
      ).toBeLessThanOrEqual(1);
      expect(Math.abs(narrowWorkerBodyBox.left - narrowWorkerAvatar.left)).toBeLessThanOrEqual(1.5);
      expect(narrowWorkerBodyBox.top).toBeGreaterThanOrEqual(narrowWorkerAvatar.bottom);
      expectNoHorizontalOverflow(0, workerWide);

      // 1-line header messages keep the same 38px avatar, center .message-meta vertically on Row 1,
      // and place every line of .message-body flush-left at the avatar's left edge (zero float indent).
      for (const [rowId, avatarSelector] of [
        ["#msg-u1", ".message-gutter .avatar-user"],
        ["#msg-a-plain", ".message-gutter .agent-avatar"],
      ] as const) {
        const singleRow = get(rowId, container);
        const singleAvatar = box(get(avatarSelector, singleRow));
        const singleMeta = box(get(".message-meta", singleRow));
        const singleBody = box(get(".message-body", singleRow));
        const paragraphs = [...singleRow.querySelectorAll<HTMLElement>(".message-content p")];
        expect(paragraphs.length).toBeGreaterThanOrEqual(2);
        const firstParaLines = [...contentsRange(paragraphs[0]).getClientRects()].filter(
          (r) => r.width > 0 && r.height > 0,
        );
        expect(firstParaLines.length).toBeGreaterThanOrEqual(2);
        const avatarCenterY = (singleAvatar.top + singleAvatar.bottom) / 2;
        const metaCenterY = (singleMeta.top + singleMeta.bottom) / 2;
        expect(Math.abs(singleAvatar.height - narrowAvatar.height)).toBeLessThanOrEqual(0.5);
        expect(Math.abs(metaCenterY - avatarCenterY)).toBeLessThanOrEqual(1.5);
        expect(singleBody.top).toBeGreaterThanOrEqual(singleAvatar.bottom);
        expect(Math.abs(singleBody.left - singleAvatar.left)).toBeLessThanOrEqual(1.5);
        for (const line of firstParaLines) {
          expect(Math.abs(line.left - singleAvatar.left)).toBeLessThanOrEqual(1.5);
        }
        const secondLine = contentsRange(paragraphs[1]).getBoundingClientRect();
        expect(Math.abs(secondLine.left - singleAvatar.left)).toBeLessThanOrEqual(1.5);
        expectNoHorizontalOverflow(0, singleRow);
      }

      const compactNarrow = get("#msg-a2", container);
      expect(
        Math.abs(box(get(".message-body", compactNarrow)).left - narrowAvatar.left),
      ).toBeLessThanOrEqual(1.5);
      expectNoHorizontalOverflow(0, compactNarrow);
    }
  },
);

it.each(themes)(
  "aligns BoardPage 3-column header slots, tidies filters, compacts cards, and runs header menu in %s",
  async (theme) => {
    await page.viewport(1470, 1026);
    applyTheme(theme);
    await emulateMotion("reduce");
    const { BoardPage } = await import("../../src/project/BoardPage");
    const plans = [
      objective("ui/layout", {
        title: "Board header alignment",
        goal: "Keep the header slots aligned to the three body columns.",
        status: "active",
      }),
      objective("ui/polish", {
        title: "Later polish item",
        goal: "Refine empty states after layout ships.",
        status: "later",
      }),
    ];
    const boardProject = project("yaat", { name: "yaat", objectives: plans });
    const onArchive = vi.fn();
    const onSeal = vi.fn();
    const onDelete = vi.fn();
    const onClose = vi.fn();

    render(
      <BoardPage
        project={boardProject}
        sessions={new Map()}
        onClose={onClose}
        onOpenSession={no}
        onRename={no}
        onArchive={onArchive}
        onSeal={onSeal}
        onDelete={onDelete}
      />,
    );
    await document.fonts.ready;

    const dialog = page.getByRole("dialog", { name: "yaat objectives" }).element();
    expect(dialog.querySelector(".bp-summary")).toBeNull();
    expect(dialog.querySelector(".bp-project-actions")).toBeNull();

    const bpName = get(".bp-name", dialog);
    const bpNav = get(".bp-nav", dialog);
    const bpArea = get(".bp-area", bpNav);
    const bpAreaName = get(".bp-area-name", bpArea);
    const bpModes = get(".bp-modes", dialog);
    const bpSearch = get(".bp-search", dialog);

    // Measure both control frames and visible text marks for flush left alignment.
    expect(Math.abs(box(bpName).left - box(bpArea).left)).toBeLessThanOrEqual(1.5);
    expect(
      Math.abs(
        contentsRange(bpName).getBoundingClientRect().left -
          contentsRange(bpAreaName).getBoundingClientRect().left,
      ),
    ).toBeLessThanOrEqual(1.5);
    expect(box(bpModes).left).toBeGreaterThanOrEqual(box(bpNav).right - 0.5);
    expect(box(bpSearch).left).toBeGreaterThanOrEqual(box(bpModes).right);

    // 4 status chips form a balanced 2x2 grid in the 190px nav column (no 3+1 wrap).
    const chips = [...bpNav.querySelectorAll<HTMLElement>(".bp-statuses > .bp-chip")];
    expect(chips).toHaveLength(4);
    const rowTops = [...new Set(chips.map((c) => Math.round(box(c).top)))];
    expect(rowTops).toHaveLength(2);
    for (const top of rowTops) {
      expect(chips.filter((c) => Math.round(box(c).top) === top)).toHaveLength(2);
    }

    // Open detail: search stays strictly left of bp-detail, and card goals compact away.
    const card = get(".bp-card", dialog);
    expect(box(get(".bp-card-goal", card)).height).toBeGreaterThan(0);
    await page.elementLocator(card).click();
    const bpDetail = get(".bp-detail", dialog);
    expect(box(bpSearch).right).toBeLessThanOrEqual(box(bpDetail).left - 0.5);
    expect(box(bpModes).left).toBeGreaterThanOrEqual(box(bpNav).right - 0.5);
    expect(box(get(".bp-card-goal", card)).height).toBe(0);
    expectNoHorizontalOverflow(0, dialog);

    // Quiet header project actions menu opens in top layer and closes on Escape without closing board.
    const menuTrigger = page.getByRole("button", { name: "Project actions" });
    await menuTrigger.click();
    const menu = page.getByRole("group", { name: "Project actions" });
    await expect.element(menu).toBeVisible();
    for (const label of ["Archive project", "Seal project", "Delete project"]) {
      const btn = menu.getByRole("button", { name: label }).element();
      expectHittable(btn, 24);
      expectLegible(btn);
    }
    await userEvent.keyboard("{Escape}");
    await expect.element(menu).not.toBeInTheDocument();
    expect(get(".bp-action-list", dialog).matches(":popover-open")).toBe(false);
    await expect.element(menuTrigger).toHaveFocus();
    expect(onClose).not.toHaveBeenCalled();

    // Narrow desktop (800px): search wraps inside .bp-head-main instead of overlapping .bp-view.
    await page.viewport(800, 800);
    await nextPaint();
    const viewCtrl = get(".bp-view", dialog);
    expect(box(bpSearch).right).toBeLessThanOrEqual(box(viewCtrl).left + 0.5);
    expectNoHorizontalOverflow(0, dialog);

    // Phone (390px): status chips stay on a single horizontal strip (not a 2x2 grid).
    await page.viewport(390, 844);
    await nextPaint();
    const mobileChips = [...bpNav.querySelectorAll<HTMLElement>(".bp-statuses > .bp-chip")];
    expect(mobileChips).toHaveLength(4);
    expect([...new Set(mobileChips.map((c) => Math.round(box(c).top)))]).toHaveLength(1);
    expectNoHorizontalOverflow(0, dialog);
  },
);

it.each(themes)(
  "renders framed reader mode controls, unmistakable Outline active state, and unclipped toolbars in %s",
  async (theme) => {
    await page.viewport(1280, 840);
    applyTheme(theme);
    await emulateMotion("reduce");
    const { FilesPanel } = await import("../../src/panels/FilesPanel");
    const { BoardPage } = await import("../../src/project/BoardPage");

    const mdContent = "# Reader Guide\n\nIntro paragraph.\n\n## Details\n\nMore details.\n";
    const htmlContent = "<!doctype html><p>Hello</p>";
    const fetchStub = vi.fn((input: RequestInfo | URL) => {
      const url = new URL(
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
        "http://reader.test/",
      );
      const p = url.searchParams.get("path") ?? "";
      if (url.pathname === "/api/file") {
        if (p === "notes") {
          return Promise.resolve(
            Response.json({
              kind: "dir",
              path: "notes",
              entries: [{ name: "guide.md", dir: false, size: mdContent.length }],
            }),
          );
        }
        if (p.endsWith("guide.md")) {
          return Promise.resolve(
            Response.json({
              kind: "text",
              path: p.startsWith("/") ? p : `/repo/${p}`,
              content: mdContent,
              size: mdContent.length,
            }),
          );
        }
        if (p.endsWith("page.html")) {
          return Promise.resolve(
            Response.json({
              kind: "text",
              path: "/repo/page.html",
              content: htmlContent,
              size: htmlContent.length,
            }),
          );
        }
      }
      if (url.pathname === "/api/html-previews") {
        return Promise.resolve(
          Response.json({
            id: "g1",
            mode: "static",
            url: "about:blank",
            expiresAt: Date.now() + 60_000,
          }),
        );
      }
      if (url.pathname.startsWith("/api/html-previews/")) {
        return Promise.resolve(new Response(null, { status: 204 }));
      }
      if (url.pathname === "/api/diff") {
        return Promise.resolve(
          Response.json({
            top: "/repo",
            against: "HEAD",
            base: "main",
            files: [{ path: "src/app.ts", status: "modified", added: 2, removed: 1 }],
            truncated: false,
          }),
        );
      }
      if (url.pathname === "/api/diff/file") {
        return Promise.resolve(
          Response.json({
            path: "src/app.ts",
            diff: "@@ -1 +1 @@\n-old\n+new\n",
            binary: false,
            truncated: false,
          }),
        );
      }
      return Promise.resolve(new Response(null, { status: 404 }));
    });
    vi.stubGlobal("fetch", fetchStub);
    try {
      // 1. Docked FilesPanel with Markdown document.
      const docked = render(
        <div style={{ width: 480, height: 600, display: "flex" }}>
          <SidePanel
            title="Files"
            maximized={false}
            width={480}
            pinned
            onWidth={no}
            onMaximize={no}
            onClose={no}
          >
            <FilesPanel wsId="w1" target={{ path: "/repo/guide.md" }} roots={[]} />
          </SidePanel>
        </div>,
      );
      await expect.element(page.getByRole("heading", { name: "Reader Guide" })).toBeVisible();
      const fpBar = get(".fp-bar", docked.container);
      expectNoHorizontalOverflow(1, fpBar);
      for (const control of fpBar.querySelectorAll<HTMLElement>(".fp-btn, .fp-mode-switch")) {
        expect(box(control).left).toBeGreaterThanOrEqual(box(fpBar).left - 1);
        expect(box(control).right).toBeLessThanOrEqual(box(fpBar).right + 1);
      }
      for (const iconBtn of fpBar.querySelectorAll<HTMLElement>(
        "button:has(> .icon), a:has(> .icon)",
      )) {
        expect(iconBtn.getAttribute("aria-label")).toBeTruthy();
        expect(iconBtn.getAttribute("title")).toBeTruthy();
      }

      const previewBtn = page.getByRole("button", { name: "Preview", exact: true }).element();
      const sourceBtn = page.getByRole("button", { name: "Source", exact: true }).element();
      expect(previewBtn.getAttribute("aria-pressed")).toBe("true");
      expect(sourceBtn.getAttribute("aria-pressed")).toBe("false");
      expectLegible(previewBtn);
      expectLegible(sourceBtn);
      const modeThumb = get(".fp-mode-switch .segmented-thumb", fpBar);
      expect(Math.abs(box(modeThumb).left - box(previewBtn).left)).toBeLessThanOrEqual(2);
      expect(Math.abs(box(modeThumb).width - box(previewBtn).width)).toBeLessThanOrEqual(2);

      const outlineBtn = page.getByRole("button", { name: "Outline", exact: true }).element();
      expect(outlineBtn.getAttribute("aria-expanded")).toBe("false");
      const restingBg = getComputedStyle(outlineBtn).backgroundColor;
      const restingBorder = getComputedStyle(outlineBtn).borderColor;
      const restingColor = getComputedStyle(outlineBtn).color;
      await page.elementLocator(outlineBtn).click();
      expect(outlineBtn.getAttribute("aria-expanded")).toBe("true");
      const activeStyle = getComputedStyle(outlineBtn);
      expect(activeStyle.backgroundColor).not.toBe(restingBg);
      expect(activeStyle.borderColor).not.toBe(restingBorder);
      expect(activeStyle.color).not.toBe(restingColor);

      await page.elementLocator(sourceBtn).click();
      expect(sourceBtn.getAttribute("aria-pressed")).toBe("true");
      expect(previewBtn.getAttribute("aria-pressed")).toBe("false");
      docked.unmount();

      // 2. HTML preview Run JS & Changes diff Open framed button chrome at rest.
      const htmlView = render(
        <div style={{ width: 480, height: 420, display: "flex" }}>
          <FilesPanel wsId="w1" target={{ path: "/repo/page.html" }} roots={[]} />
        </div>,
      );
      const runJs = page.getByRole("button", { name: "Run JS", exact: true });
      await expect.element(runJs).toBeEnabled();
      const runJsStyle = getComputedStyle(runJs.element());
      expect(runJsStyle.backgroundColor).not.toBe("rgba(0, 0, 0, 0)");
      expect(runJsStyle.borderColor).not.toBe("rgba(0, 0, 0, 0)");
      expectLegible(runJs.element());
      await page.getByRole("button", { name: "Changes against the base branch" }).click();
      await page.getByRole("button", { name: /app\.ts/ }).click();
      const openBtn = page.getByRole("button", { name: "Open", exact: true });
      await expect.element(openBtn).toBeVisible();
      const openStyle = getComputedStyle(openBtn.element());
      expect(openStyle.backgroundColor).not.toBe("rgba(0, 0, 0, 0)");
      expect(openStyle.borderColor).not.toBe("rgba(0, 0, 0, 0)");
      expectLegible(openBtn.element());
      htmlView.unmount();

      // 3. BoardPage Notes view toolbar geometry & active Outline state.
      render(
        <BoardPage
          project={project("p", { name: "ReaderBoard", objectives: [] })}
          sessions={new Map()}
          onClose={no}
          onOpenSession={no}
          onRename={no}
          onDelete={no}
        />,
      );
      await page.getByRole("button", { name: "Notes", exact: true }).click();
      await page.getByRole("treeitem", { name: "guide.md" }).click();
      await expect.element(page.getByRole("heading", { name: "Reader Guide" })).toBeVisible();
      const bnBar = get(".bn-bar");
      expectNoHorizontalOverflow(1, bnBar);
      for (const control of bnBar.querySelectorAll<HTMLElement>(".fp-btn, .fp-mode-switch")) {
        expect(box(control).left).toBeGreaterThanOrEqual(box(bnBar).left - 1);
        expect(box(control).right).toBeLessThanOrEqual(box(bnBar).right + 1);
      }
      const notesOutline = get("[data-outline-toggle]", bnBar);
      const notesRestingBg = getComputedStyle(notesOutline).backgroundColor;
      await page.elementLocator(notesOutline).click();
      expect(notesOutline.getAttribute("aria-expanded")).toBe("true");
      expect(getComputedStyle(notesOutline).backgroundColor).not.toBe(notesRestingBg);
    } finally {
      vi.unstubAllGlobals();
    }
  },
);

it.each(themes)(
  "gives kept text action buttons visible resting chrome and toggles a visible active delta in %s",
  async (theme) => {
    await page.viewport(1280, 840);
    applyTheme(theme);
    await emulateMotion("reduce");
    const { FrontmatterCard } = await import("../../src/documents/Frontmatter");
    const { SchedulePopover } = await import("../../src/composer/SchedulePopover");
    const { BoardPage } = await import("../../src/project/BoardPage");
    const { UsageOverview } = await import("../../src/usage/UsageOverview");
    const { ReportSwitch } = await import("../../src/workspace/ReportSwitch");
    const { AsideCard } = await import("../../src/chat/AsideCard");
    const { ServerProvider } = await import("../../src/state/serverContext");
    const { ServerClient } = await import("../../src/state/serverClient");
    const { overview, recordsUntil } = await import("../usageFixtures");

    const parentBackgrounds = (el: Element) =>
      el.parentElement ? backgrounds(el.parentElement) : [];

    // Measure actual composited border or fill contrast against the parent surface at rest.
    function expectRestingChrome(button: Element, label: string) {
      expectLegible(button);
      const style = getComputedStyle(button);
      const parentBg = parentBackgrounds(button);
      const hasBorder =
        parseFloat(style.borderTopWidth) > 0 &&
        style.borderTopStyle !== "none" &&
        paintedContrast(style.borderTopColor, parentBg, { opaque: true }) >= 1.15;
      const hasFill = paintedContrast(style.backgroundColor, parentBg, { opaque: true }) >= 1.04;
      expect(
        hasBorder || hasFill,
        `${label} (${theme}) must have visible resting border or background contrast against its parent surface`,
      ).toBe(true);
    }

    function snapshotVisualState(el: Element) {
      const style = getComputedStyle(el);
      const icon = el.querySelector<SVGElement>(".icon");
      return {
        color: style.color,
        backgroundColor: style.backgroundColor,
        borderColor: style.borderTopColor,
        boxShadow: style.boxShadow,
        filter: style.filter,
        iconTransform: icon ? getComputedStyle(icon).transform : "none",
      };
    }

    function expectVisualDelta(
      before: ReturnType<typeof snapshotVisualState>,
      el: Element,
      label: string,
    ) {
      const after = snapshotVisualState(el);
      const changed =
        after.color !== before.color ||
        after.backgroundColor !== before.backgroundColor ||
        after.borderColor !== before.borderColor ||
        after.boxShadow !== before.boxShadow ||
        after.filter !== before.filter ||
        after.iconTransform !== before.iconTransform;
      expect(changed, `${label} (${theme}) must exhibit a visible style delta when active`).toBe(
        true,
      );
    }

    // 1. AgentsPanel kept text actions (+ Agent, Stop everything, ReportSwitch, Restore).
    const busyWorker = workspace("busy-worker", {
      name: "Busy worker",
      projectLink: { projectId: "p1", role: "worker", unreported: true },
      agents: [
        agent("w1", {
          name: "Laffey",
          state: "working",
          backgroundTasks: [
            { id: "t1", type: "local_agent", description: "Audit buttons", since: Date.now() },
          ],
        }),
      ],
    });
    const archivedWorker = workspace("arch-worker", {
      name: "Archived worker",
      archivedAt: Date.now() - 60_000,
      agents: [agent("w2", { name: "Ayanami" })],
    });
    const agentsView = render(
      <SidePanel
        title="Agents"
        maximized={false}
        width={420}
        pinned
        onWidth={no}
        onMaximize={no}
        onClose={no}
      >
        <AgentsPanel
          sessions={[busyWorker, archivedWorker]}
          project={project("p1", { name: "yaat" })}
          activeWsId={busyWorker.id}
          connected
          models={[]}
          actions={agentsActions({}, () => no)}
        />
      </SidePanel>,
    );
    await document.fonts.ready;
    expectRestingChrome(page.getByRole("button", { name: "+ Agent" }).element(), "+ Agent");
    expectRestingChrome(
      page.getByRole("button", { name: "Stop everything", exact: true }).element(),
      "Stop everything",
    );
    expectRestingChrome(
      page.getByRole("button", { name: "Not reporting", exact: true }).element(),
      "Not reporting",
    );
    await page.elementLocator(get(".ap-archived > summary", agentsView.container)).click();
    expectRestingChrome(
      page.getByRole("button", { name: "Restore", exact: true }).element(),
      "Restore",
    );
    agentsView.unmount();

    // 2. ReportSwitch aria-pressed="false" -> "true" visual delta.
    const reportView = render(
      <div style={{ padding: 16, background: "var(--bg-primary)" }}>
        <ReportSwitch
          link={{ projectId: "p1", role: "worker", unreported: true }}
          className="panel-btn"
          onSet={no}
        />
      </div>,
    );
    const reportOff = page.getByRole("button", { name: "Not reporting", exact: true }).element();
    expect(reportOff.getAttribute("aria-pressed")).toBe("false");
    const reportBefore = snapshotVisualState(reportOff);
    reportView.rerender(
      <div style={{ padding: 16, background: "var(--bg-primary)" }}>
        <ReportSwitch
          link={{ projectId: "p1", role: "worker", unreported: false }}
          className="panel-btn"
          onSet={no}
        />
      </div>,
    );
    const reportOn = page.getByRole("button", { name: "Reports to lead", exact: true }).element();
    expect(reportOn.getAttribute("aria-pressed")).toBe("true");
    expectRestingChrome(reportOn, "Reports to lead");
    expectVisualDelta(reportBefore, reportOn, "ReportSwitch");
    reportView.unmount();

    // 3. PanelFallback Retry resting chrome.
    const fallbackView = render(
      <SidePanel
        title="Files"
        maximized={false}
        width={420}
        pinned
        onWidth={no}
        onMaximize={no}
        onClose={no}
      >
        <PanelFallback subject="files" failed retry={no} />
      </SidePanel>,
    );
    expectRestingChrome(
      page.getByRole("button", { name: "Retry", exact: true }).element(),
      "Retry",
    );
    fallbackView.unmount();

    // 4. SchedulePopover trigger aria-expanded delta + Send now / Dismiss / Cancel resting chrome.
    const now = Date.now();
    const schedView = render(
      <div
        className="input-row"
        style={{ padding: 20, marginTop: 220, background: "var(--bg-primary)" }}
      >
        <SchedulePopover
          schedules={[
            {
              id: "m1",
              workspaceId: "w1",
              text: "Missed follow-up",
              trigger: { kind: "once", runAt: now - 60_000 },
              createdAt: now - 120_000,
              createdBy: "user",
              status: "missed",
              triggerId: "t-m1",
            },
            {
              id: "s1",
              workspaceId: "w1",
              text: "Upcoming check",
              trigger: { kind: "once", runAt: now + 600_000 },
              createdAt: now - 30_000,
              createdBy: "user",
              status: "scheduled",
              triggerId: "t-s1",
            },
          ]}
          agents={[alpha]}
          disabled={false}
          onAction={no}
        />
      </div>,
    );
    const schedTrigger = page.getByRole("button", { name: "2 unsent" }).element();
    expect(schedTrigger.getAttribute("aria-expanded")).toBe("false");
    const schedBefore = snapshotVisualState(schedTrigger);
    await page.elementLocator(schedTrigger).click();
    expect(schedTrigger.getAttribute("aria-expanded")).toBe("true");
    expectVisualDelta(schedBefore, schedTrigger, "SchedulePopover trigger");
    for (const label of ["Send now", "Dismiss", "Cancel"]) {
      expectRestingChrome(page.getByRole("button", { name: label, exact: true }).element(), label);
    }
    schedView.unmount();

    // 5. FrontmatterCard aria-expanded delta with rotating <Icon>.
    const fmView = render(
      <div style={{ padding: 16, background: "var(--bg-primary)" }}>
        <FrontmatterCard
          frontmatter={{
            kind: "valid",
            raw: "title: Spec",
            fields: [{ key: "title", value: "Spec" }],
            body: "",
          }}
        />
      </div>,
    );
    const fmToggle = page.getByRole("button", { name: /^Metadata/ }).element();
    expect(fmToggle.getAttribute("aria-expanded")).toBe("false");
    const fmBefore = snapshotVisualState(fmToggle);
    await page.elementLocator(fmToggle).click();
    expect(fmToggle.getAttribute("aria-expanded")).toBe("true");
    expectVisualDelta(fmBefore, fmToggle, "FrontmatterCard toggle");
    fmView.unmount();

    // 6. AsideCard kept text chrome (Quote all, Load earlier turns) & iconized Expand/Collapse.
    const advisorA = agent("adv-a", { name: "Perseus" });
    const advisorB = agent("adv-b", { name: "Shorekeeper" });
    const asideWs = workspace("aside-1", {
      name: "Aside",
      agents: [advisorA, advisorB],
      hasMore: true,
      messagesLoaded: true,
      messages: [
        message("am1", { agentId: advisorA.id, content: "Option A." }),
        message("am2", { agentId: advisorB.id, content: "Option B." }),
      ],
      aside: {
        parentWorkspaceId: "w-parent",
        anchorMessageId: "m-anchor",
        anchor: { messageId: "m-anchor", author: "Laffey", content: "Anchor" },
        advisors: {
          [advisorA.id]: { agentId: advisorA.id, contextMode: "fresh" },
          [advisorB.id]: { agentId: advisorB.id, contextMode: "fresh" },
        },
        turnCount: 2,
        latestPreview: "Option B.",
        lastReplyByAdvisor: {},
        lastReplyByModel: {},
      },
    });
    const fakeClient = new ServerClient();
    const asideView = render(
      <ServerProvider client={fakeClient}>
        <div style={{ padding: 16, background: "var(--bg-primary)" }}>
          <AsideCard
            aside={asideWs}
            isScoped={false}
            expanded={false}
            onExpandedChange={no}
            onEnterScope={no}
            onExitScope={no}
            onQuoteSingle={no}
            onQuoteBundle={no}
          />
          <AsideCard
            aside={asideWs}
            isScoped={false}
            expanded
            onExpandedChange={no}
            onEnterScope={no}
            onExitScope={no}
            onQuoteSingle={no}
            onQuoteBundle={no}
          />
        </div>
      </ServerProvider>,
    );
    const quoteButtons = page.getByRole("button", { name: "Quote all", exact: true }).elements();
    expect(quoteButtons).toHaveLength(2);
    for (const btn of quoteButtons) expectRestingChrome(btn, "Quote all");
    expectRestingChrome(
      page.getByRole("button", { name: "Load earlier turns", exact: true }).element(),
      "Load earlier turns",
    );
    for (const iconName of ["Expand", "Collapse"]) {
      const iconBtn = page.getByRole("button", { name: iconName, exact: true }).element();
      expect(iconBtn.querySelector("svg.icon")).not.toBeNull();
      expect(iconBtn.getAttribute("aria-label")).toBe(iconName);
      expect(iconBtn.getAttribute("title")).toBe(iconName);
    }
    asideView.unmount();

    // 7. BoardPage Project actions aria-expanded delta.
    const boardView = render(
      <BoardPage
        project={project("p-toggle", { name: "ToggleBoard", objectives: [] })}
        sessions={new Map()}
        onClose={no}
        onOpenSession={no}
        onRename={no}
        onArchive={no}
        onSeal={no}
        onDelete={no}
      />,
    );
    const actionsBtn = page.getByRole("button", { name: "Project actions", exact: true }).element();
    expect(actionsBtn.getAttribute("aria-expanded")).toBe("false");
    const actionsBefore = snapshotVisualState(actionsBtn);
    await page.elementLocator(actionsBtn).click();
    expect(actionsBtn.getAttribute("aria-expanded")).toBe("true");
    expectVisualDelta(actionsBefore, actionsBtn, "BoardPage Project actions");
    boardView.unmount();

    // 8. UsageOverview interactive model legend button resting chrome & aria-pressed delta.
    const firstModel = overview.ranking.find((r) => r.model !== null)!.model!;
    const usageView = render(
      <div style={{ padding: 16, background: "var(--bg-primary)" }}>
        <UsageOverview
          data={overview}
          since={Date.UTC(2026, 4, 5)}
          until={recordsUntil}
          granularity="day"
          channelLabel="All channels"
          mode="models"
          setMode={no}
          onSessionSelect={no}
        />
      </div>,
    );
    const legendBtn = page.getByRole("button", { name: firstModel }).first().element();
    expectRestingChrome(legendBtn, "Usage legend model filter");
    expect(legendBtn.getAttribute("aria-pressed")).toBe("false");
    const legendBefore = snapshotVisualState(legendBtn);
    await page.elementLocator(legendBtn).click();
    expect(legendBtn.getAttribute("aria-pressed")).toBe("true");
    expectVisualDelta(legendBefore, legendBtn, "Usage legend model filter");
    usageView.unmount();

    // 9. Queued lifted worker report dims .message-meta > .worker-report-prefix and .attachment-chips
    // without double-dimming a non-lifted Setext prefix inside dimmed .message-content.
    const reporter = agent("laffey", { name: "Laffey" });
    const queuedLifted = message("q-lifted", {
      kind: "user",
      agentId: null,
      status: "queued",
      from: { workspaceId: "w-rep", role: "worker", name: "Laffey: Report" },
      content: "Finished:\n\nQueued lifted worker report.",
      files: [{ name: "spec.md", url: "/files/spec.md" }],
    });
    const queuedSetext = message("q-setext", {
      kind: "user",
      agentId: null,
      status: "queued",
      from: { workspaceId: "w-rep", role: "worker", name: "Laffey: Setext" },
      content: "Finished:\n---\nQueued setext worker report.",
    });
    const queuedView = renderTranscript(
      <>
        <MessageItem msg={queuedLifted} agents={[reporter]} workerAgent={reporter} />
        <MessageItem msg={queuedSetext} agents={[reporter]} workerAgent={reporter} />
      </>,
    );
    const liftedRow = get("#msg-q-lifted", queuedView.container);
    expect(
      Number(getComputedStyle(get(".message-meta > .worker-report-prefix", liftedRow)).opacity),
    ).toBeCloseTo(0.55, 2);
    expect(Number(getComputedStyle(get(".attachment-chips", liftedRow)).opacity)).toBeCloseTo(
      0.55,
      2,
    );
    expect(Number(getComputedStyle(get(".message-content", liftedRow)).opacity)).toBeCloseTo(
      0.55,
      2,
    );

    const setextRow = get("#msg-q-setext", queuedView.container);
    expect(setextRow.querySelector(".message-meta > .worker-report-prefix")).toBeNull();
    expect(Number(getComputedStyle(get(".message-content", setextRow)).opacity)).toBeCloseTo(
      0.55,
      2,
    );
    expect(
      Number(getComputedStyle(get(".message-content .worker-report-prefix", setextRow)).opacity),
    ).toBeCloseTo(1, 2);
    queuedView.unmount();
  },
);
