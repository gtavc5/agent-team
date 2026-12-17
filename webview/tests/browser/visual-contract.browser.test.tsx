import { render } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { cdp, page, userEvent, type Locator } from "vitest/browser";
import type {} from "@vitest/browser-playwright";
import { MdBlock } from "../../src/chat/markdown";
import { BannerItem, EventItem, MessageItem, StepGroup } from "../../src/chat/messages";
import { TranscriptChoiceScope } from "../../src/chat/transcriptChoices";
import { SidePanel } from "../../src/panels/SidePanel";
import { FilesPanelFallback } from "../../src/shell/WorkspaceView";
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
import { agent, message, workspace } from "../helpers/fixtures";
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
  expectHittable(get(".target-select-btn"), 40);
  for (const action of [trigger(), page.getByRole("button", { name: "Queue", exact: true })]) {
    expectHittable(action.element());
    expectTouchCorners(action.element(), 40, 40);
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
  await tapCenter(get(".target-select-btn"), true);
  await expect.element(page.getByRole("listbox", { name: "Send messages to" })).toBeVisible();
  await tapCenter(input.element(), true);
  await expect
    .element(page.getByRole("listbox", { name: "Send messages to" }))
    .not.toBeInTheDocument();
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
  const upcoming = Date.now() + 3600000;
  socketReceiver(sock).receive({
    type: "workspace_updated",
    workspace: {
      ...session,
      agents: [{ ...alpha, name: "A long destination agent name" }, beta],
      schedules: [
        {
          id: "scheduled",
          workspaceId: session.id,
          agentId: alpha.id,
          text: "Check progress",
          trigger: { kind: "once", runAt: upcoming },
          createdAt: Date.now(),
          createdBy: "user",
          status: "scheduled",
        },
      ],
    },
  });
  await expect.element(page.elementLocator(get(".composer-schedule-trigger"))).toBeVisible();
  const editor = get(".chat-input");
  const style = getComputedStyle(editor);
  expect(
    box(editor).width - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight),
  ).toBeGreaterThanOrEqual(72);
  get(".target-select-btn").focus();
  await userEvent.keyboard("{Enter}{ArrowDown}");
  expectVisibleFocus(get('.target-select-option[aria-selected="true"]'));
  await userEvent.keyboard("{Escape}");
  expectComposerActionsFit();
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

  // Composer clock entry and purple next-time trigger fit without overflow.
  const clockBtn = page.getByRole("button", { name: "Schedule a message" }).element();
  expectHittable(clockBtn);
  expectTouchCorners(clockBtn, 40, 40);
  const pendingTrigger = get(".composer-schedule-trigger");
  expectTouchCorners(pendingTrigger, 40, 40);
  expectLegible(get(".composer-schedule-time", pendingTrigger));
  expectLegible(get(".composer-schedule-count", pendingTrigger));
  expectNoHorizontalOverflow(0, document.documentElement, get(".input-row"));

  // Switch to missed state: error styling takes priority over purple.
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
        <FilesPanelFallback failed={failed} retry={no} />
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
    specimen("scheduled messages popover", scheduleGeometry, theme, phone),
  ]),
  specimen("pin availability and keyboard access", disabledPin, "light", { width: 1000 }),
  specimen("Files panel loading and error recovery", filesFallbackGeometry, "dark", phone),
  specimen("single-line touch copy", touchCopy, "light", copyPhone),
  specimen("sticky code and diagram controls", stickyCopy, "dark", desktop),
  specimen("transcript status and disclosure in reduced motion", reducedMotion, "dark", compact),
  specimen("composer Stop with touch and keyboard", narrowStop, "light", { ...phone, width: 320 }),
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

it("keeps MessageStatus speed chip and narrow AgentsPanel context+speed row legible without overlap or overflow", async () => {
  const speed = {
    tps: 42.6,
    outputTokens: 1200,
    decodeMs: 28_169,
    basis: "decode" as const,
    ttftMs: 450,
  };
  const ctx = { tokens: 96_000, window: 1_000_000, estimated: true as const };
  const row = message("speed-row", {
    agentId: alpha.id,
    content: "Throughput check.",
    context: ctx,
    outputSpeed: speed,
  });
  const a1 = agent("Alpha", { name: "Alpha", context: ctx, outputSpeed: speed });

  for (const theme of themes) {
    applyTheme(theme);
    await page.viewport(390, 844);
    const { container, unmount } = render(
      <div style={{ width: 260 }}>
        <MessageItem msg={row} agents={[a1]} />
        <div className="side-panel" style={{ position: "static", width: 260 }}>
          <div className="side-panel-body">
            <AgentsPanel
              sessions={[workspace("w-speed", { name: "Main", agents: [a1] })]}
              project={undefined}
              activeWsId="w-speed"
              connected
              models={[]}
              actions={agentsActions()}
            />
          </div>
        </div>
      </div>,
    );
    try {
      await nextPaint();
      const statusRow = container.querySelector<HTMLElement>(".message-status")!;
      const ctxChip = container.querySelector<HTMLElement>(".ctx-chip")!;
      const speedChip = container.querySelector<HTMLElement>(".speed-chip")!;
      const apUsage = container.querySelector<HTMLElement>(".ap-context")!;
      const apSpeed = container.querySelector<HTMLElement>(".ap-speed")!;
      const apContext = container.querySelector<HTMLElement>(".ap-identity")!;

      expectNoHorizontalOverflow(0, statusRow, apContext);
      const nonOverlapping = (a: DOMRect, b: DOMRect) =>
        a.right <= b.left + 1 ||
        b.right <= a.left + 1 ||
        a.bottom <= b.top + 1 ||
        b.bottom <= a.top + 1;
      expect(nonOverlapping(box(ctxChip), box(speedChip))).toBe(true);
      expect(nonOverlapping(box(apUsage), box(apSpeed))).toBe(true);
      expectLegible(speedChip, 4.5);
      expectLegible(apSpeed, 4.5);
    } finally {
      unmount();
    }
  }
});
