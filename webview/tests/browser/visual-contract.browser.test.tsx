import { render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { page, userEvent, type Locator } from "vitest/browser";
import type {} from "@vitest/browser-playwright";
import { BannerItem, EventItem, MessageItem, StepGroup } from "../../src/chat/messages";
import { TranscriptChoiceScope } from "../../src/chat/transcriptChoices";
import { AgentsPanel } from "../../src/panels/AgentsPanel";
import { SidePanel } from "../../src/panels/SidePanel";
import { Sidebar } from "../../src/sidebar/Sidebar";
import { agentNameColor } from "../../src/workspace/agents";
import { FakeSocket, initFrame } from "../fakeSocket";
import {
  box,
  centerY,
  cleanupSocketApp,
  emulateMotion,
  emulateTouch,
  get,
  mountSocketApp,
  socketReceiver,
  tapCenter,
  themes,
  useTheme,
} from "../helpers/appBrowserKit";
import { agentsActions } from "../helpers/agentsPanel";
import { nextPaint } from "../helpers/browser";
import { paintedContrast } from "../helpers/contrast";
import { agent, message, workspace } from "../helpers/fixtures";
import { sidebarProps, stubHealth } from "../helpers/sidebar";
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

function expectLegible(element: Element, minimum = 4.5) {
  expect(
    paintedContrast(getComputedStyle(element).color, backgrounds(element), { opaque: true }),
    element.textContent ?? "",
  ).toBeGreaterThanOrEqual(minimum);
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

// These are hittable CSS rectangles, not the size of the painted glyphs.
function expectHittable(element: Element, minimum = 1) {
  const { left, top, right, bottom, width, height } = box(element);
  expect(width).toBeGreaterThanOrEqual(minimum);
  expect(height).toBeGreaterThanOrEqual(minimum);
  expect(left).toBeGreaterThanOrEqual(0);
  expect(top).toBeGreaterThanOrEqual(0);
  expect(right).toBeLessThanOrEqual(innerWidth);
  expect(bottom).toBeLessThanOrEqual(innerHeight);
  for (const x of [left + width / 4, right - width / 4]) {
    expect(element.contains(document.elementFromPoint(x, top + height / 2))).toBe(true);
  }
}

function bounds(el: Element) {
  const { x, y, width, height } = box(el);
  return { x, y, width, height };
}

function composerGeometry() {
  return {
    document: [document.documentElement.scrollWidth, document.documentElement.scrollHeight],
    transcript: bounds(get(".messages")),
    input: bounds(get(".chat-input")),
    stop: bounds(trigger().element()),
  };
}

function expectComposerActionsFit() {
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(innerWidth);
  expect(get(".input-row").scrollWidth).toBeLessThanOrEqual(get(".input-row").clientWidth);
  expectHittable(trigger().element(), 40);
  expectHittable(page.getByRole("button", { name: "Queue", exact: true }).element(), 40);
}

async function expectMenuReachable() {
  await expect.element(stopMenu()).toBeVisible();
  expect(box(stopMenu().element()).bottom).toBeLessThanOrEqual(box(trigger().element()).top);
  for (const action of stopMenu().getByRole("button").elements()) expectHittable(action, 24);
}

function interruptions(sock: FakeSocket) {
  return sock.frames("interrupt");
}

async function narrowStop() {
  expect(matchMedia("(hover: none)").matches).toBe(true);
  const sock = bootComposer();
  const input = page.elementLocator(get(".chat-input"));
  await input.fill("One line");
  expectComposerActionsFit();
  const singleLine = composerGeometry();
  await input.fill("First line\nSecond line\nThird line");
  const before = composerGeometry();
  expect(before.input.height).toBeGreaterThan(singleLine.input.height);
  expect(before.stop.y + before.stop.height).toBe(singleLine.stop.y + singleLine.stop.height);
  expectComposerActionsFit();

  await tapCenter(trigger().element(), true);
  await expectMenuReachable();
  expect(composerGeometry()).toEqual(before);
  await tapCenter(input.element(), true);
  await expect.element(stopMenu()).not.toBeInTheDocument();
  expect(interruptions(sock)).toEqual([]);

  await expect.element(input).toHaveFocus();
  await userEvent.tab();
  await expect.element(trigger()).toHaveFocus();
  await userEvent.keyboard("{Enter}{ArrowDown}");
  await expect.element(stopMenu().getByRole("button", { name: "Stop Alpha" })).toHaveFocus();
  await userEvent.keyboard("{Escape}");
  await expect.element(trigger()).toHaveFocus();
  await expect.element(stopMenu()).not.toBeInTheDocument();
  expect(interruptions(sock)).toEqual([]);

  await tapCenter(trigger().element(), true);
  await expectMenuReachable();
  await tapCenter(stopMenu().getByRole("button", { name: "Stop Beta" }).element(), true);
  await expect.element(stopMenu()).not.toBeInTheDocument();
  expect(interruptions(sock)).toEqual([
    { type: "interrupt", workspaceId: session.id, agentId: beta.id },
  ]);
  expect(composerGeometry()).toEqual(before);
  expectComposerActionsFit();
}

async function compactCardStop() {
  const stop = vi.fn();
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
        actions={agentsActions({ onStop: stop }, () => no)}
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
  await tapCenter(button.element(), true);
  expect(stop.mock.calls).toEqual([[session.id]]);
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
  expect(interruptions(sock)).toEqual(
    [alpha, beta].map(({ id }) => ({
      type: "interrupt",
      workspaceId: session.id,
      agentId: id,
    })),
  );
}

// DOM ranges describe text layout, not where the glyphs are painted.
async function inkRows(element: Element) {
  const base64 = await page.elementLocator(element).screenshot({ save: false, scale: "css" });
  const image = new Image();
  image.src = `data:image/png;base64,${base64}`;
  await image.decode();
  const canvas = document.createElement("canvas");
  canvas.width = image.width;
  canvas.height = image.height;
  const ctx = canvas.getContext("2d")!;
  ctx.drawImage(image, 0, 0);
  const { data } = ctx.getImageData(0, 0, image.width, image.height);
  // At rest the crop corner is the unpainted strip background.
  const rows: number[] = [];
  for (let y = 0; y < image.height; y++) {
    for (let x = 0; x < image.width; x++) {
      const i = 4 * (y * image.width + x);
      if ([0, 1, 2].some((c) => Math.abs(data[i + c] - data[c]) >= 28)) {
        rows.push(y);
        break;
      }
    }
  }
  expect(rows.length).toBeGreaterThan(0);
  return { first: rows[0], last: rows.at(-1)!, cropHeight: image.height };
}

async function quoteAlignment(theme: (typeof themes)[number]) {
  bootComposer();
  await expect.element(page.getByText(reply.content, { exact: true })).toBeVisible();
  const row = get(`#msg-${reply.id}`);
  const author = get(".message-author", row);
  expectLegible(author);
  // A jump highlight paints a translucent layer behind the same custom profile name.
  const highlight = getComputedStyle(row).getPropertyValue("--bg-highlight").trim();
  expect(
    paintedContrast(getComputedStyle(author).color, [...backgrounds(author), highlight], {
      opaque: true,
      validateColors: true,
    }),
  ).toBeGreaterThanOrEqual(4.5);
  await page.elementLocator(row).hover();
  await page.elementLocator(get(".btn-quote", row)).click();
  const preview = page.getByRole("button", { name: /Jump to quoted message from Alpha/ });
  const remove = page.elementLocator(get(".quote-bar-close"));
  await expect.element(preview).toBeVisible();
  const text = get(".quote-bar-preview");
  if (theme === "light") {
    expect(await document.fonts.load('12px "Sarasa Mono SC"', reply.content)).not.toHaveLength(0);
    await document.fonts.ready;
    const strip = get(".quote-bar");
    // The boxes align exactly. Chromium on Linux and Windows paints the close
    // glyph one row lower at the bottom, with a one-row difference at the top.
    expect(box(text).top).toBe(box(remove.element()).top);
    expect(box(text).height).toBe(box(remove.element()).height);
    expect(centerY(box(text))).toBe(centerY(box(strip)));
    const previewInk = await inkRows(text);
    const removeInk = await inkRows(remove.element());
    expect(removeInk.cropHeight).toBe(previewInk.cropHeight);
    expect([0, 1]).toContain(removeInk.first - previewInk.first);
    expect(removeInk.last - previewInk.last).toBe(1);
  }
  expectHittable(preview.element());
  expectHittable(remove.element());
  expectLegible(text);
  await remove.hover();
  await nextPaint();
  expectLegible(text);
  (remove.element() as HTMLElement).focus();
  await userEvent.tab({ shift: true });
  expectVisibleFocus(preview.element());
  expectLegible(text);
  await userEvent.tab();
  expectVisibleFocus(remove.element());
}

async function queuedConflictGeometry() {
  await emulateMotion("no-preference");
  const queued = queuedDraft("queued-visual");
  const queuedSession = workspace("queued-visual-session", {
    name: "Queued restore",
    agents: [alpha],
  });
  const sock = bootComposer(queuedSession, queued);
  const input = page.elementLocator(get(".chat-input"));
  await input.fill("Current composer draft");
  const row = get(`#msg-${queued.id}`);
  const badge = get(".queued-badge", row);
  const header = get(".message-header", row);
  const label = get(".queued-label", row);
  const time = get(".message-time", row);
  const confirmElement = get(".queued-confirm-action", row);
  const removeElement = get(".queued-cancel:not(.queued-confirm-action)", row);
  const geometry = () => ({
    badge: bounds(badge),
    header: bounds(header),
    time: bounds(time),
    confirmWidth: box(confirmElement).width,
  });
  const expectExpanded = (rest: ReturnType<typeof geometry>) => {
    const { badge, header, time, confirmWidth } = geometry();
    expect(confirmWidth).toBe(18);
    expect(badge.width).toBeCloseTo(rest.badge.width + 18);
    expect({ ...badge, width: rest.badge.width }).toEqual(rest.badge);
    expect(header).toEqual(rest.header);
    expect(time.x).toBeCloseTo(rest.time.x + 18);
    expect([time.y, time.height]).toEqual([rest.time.y, rest.time.height]);
  };
  const rest = geometry();
  // Element boxes prove that no invisible 18px action slot remains at rest.
  expect(rest.confirmWidth).toBe(0);
  expect(rest.badge.height).toBe(17);
  expect(rest.badge.width).toBeCloseTo(box(label).width + box(removeElement).width + 10);
  expect(box(removeElement).left).toBeCloseTo(box(label).right);
  expect(getComputedStyle(get(".message-queued")).opacity).toBe("1");
  const transitionProperties: string[] = [];
  badge.addEventListener("transitionrun", (transition) =>
    transitionProperties.push(transition.propertyName),
  );
  const remove = page.getByRole("button", { name: "Remove from queue" });
  remove.element().focus();
  await userEvent.keyboard("{Enter}");
  const confirm = page.getByRole("button", {
    name: "Cancel queued message and replace composer draft",
  });
  await expect.element(confirm).toBeVisible();
  // Focus moves immediately; the button's outline must not fade with its glyph.
  expectVisibleFocus(confirm.element());
  expect(getComputedStyle(confirmElement).opacity).toBe("1");
  await expect.poll(() => box(confirmElement).width).toBe(18);
  const expandedHit = box(confirmElement);
  expect(
    confirmElement.contains(
      document.elementFromPoint(expandedHit.left + expandedHit.width / 2, expandedHit.top - 2),
    ),
  ).toBe(true);
  expect(label.textContent).toBe("!");
  expectExpanded(rest);
  expect(transitionProperties).toContain("width");
  expectVisibleFocus(confirm.element());
  expectLegible(label);
  expectLegible(confirm.element());
  const escapeConflict = async (animated = true) => {
    await userEvent.keyboard("{Escape}");
    await expect.element(remove).toBeVisible();
    if (animated) await expect.poll(() => box(confirmElement).width).toBe(0);
    expect(geometry()).toEqual(rest);
    expectVisibleFocus(remove.element());
  };
  await escapeConflict();
  await userEvent.keyboard("{Enter}");
  await expect.element(confirm).toBeVisible();
  await expect.poll(() => box(confirmElement).width).toBe(18);
  await input.click();
  await escapeConflict();

  await emulateMotion("reduce");
  expect(matchMedia("(prefers-reduced-motion: reduce)").matches).toBe(true);
  transitionProperties.length = 0;
  await userEvent.keyboard("{Enter}");
  await expect.element(confirm).toBeVisible();
  expect(getComputedStyle(confirmElement).transitionDuration).toBe("0s");
  expect(badge.getAnimations({ subtree: true })).toHaveLength(0);
  expectExpanded(rest);
  await escapeConflict(false);
  expect(transitionProperties).toEqual([]);
  expect(sock.frames("cancel_queued")).toEqual([]);
}

async function queuedNarrowConflictGeometry() {
  const queued = queuedDraft("queued-narrow-visual");
  render(
    <div className="messages" style={{ width: 280 }}>
      <MessageItem
        msg={queued}
        agents={[alpha]}
        user={{ name: "WWWWWWWW", avatar: "" }}
        composerHasDraft={() => true}
        onCancelQueued={() => {}}
      />
    </div>,
  );
  await document.fonts.ready;
  const row = get(`#msg-${queued.id}`);
  const header = get(".message-header", row);
  const author = get(".user-author", row);
  const badge = get(".queued-badge", row);
  const time = get(".message-time", row);
  const remove = page.getByRole("button", { name: "Remove from queue" });
  const rect = () => ({
    header: box(header).height,
    authorWidth: box(author).width,
    badgeX: box(badge).x,
    timeX: box(time).x,
    timeY: box(time).y,
  });
  // An asymmetric split makes the two deltas distinct on every platform's fonts.
  const spare = 5;
  header.style.width = "max-content";
  header.style.width = `${box(header).width + spare}px`;
  const rest = rect();
  expect(author.scrollWidth).toBe(author.clientWidth);

  (remove.element() as HTMLElement).focus();
  await userEvent.keyboard("{Enter}");
  const confirm = page.getByRole("button", {
    name: "Cancel queued message and replace composer draft",
  });
  await expect.element(confirm).toBeVisible();
  await expect.poll(() => box(confirm.element()).width).toBe(18);
  const expanded = rect();
  expect(expanded.header).toBe(rest.header);
  expect(expanded.timeY).toBe(rest.timeY);
  // The timestamp takes the spare width; the author gives up the rest of the slot.
  expect(expanded.timeX).toBeCloseTo(rest.timeX + spare);
  expect(expanded.badgeX).toBeCloseTo(rest.badgeX - (18 - spare));
  expect(expanded.authorWidth).toBeCloseTo(rest.authorWidth - (18 - spare));
  expect(author.scrollWidth).toBeGreaterThan(author.clientWidth);
}

async function bashTimeoutMetadata() {
  const view = (durationMs?: number) => (
    <TranscriptChoiceScope id="bash-timeout">
      <EventItem
        ev={{
          kind: "tool_use",
          toolName: "bash",
          content: "**Bash**\n```bash\nnpm test\n```",
          timeoutSeconds: 10,
          durationMs,
        }}
      />
    </TranscriptChoiceScope>
  );
  const dom = render(view(1200));
  await document.fonts.ready;
  const time = get(".event-time", dom.container);
  const timeout = get(".event-timeout", dom.container);
  expect(time.textContent).toBe("1.2s");
  expect(timeout.textContent).toBe(" / 10s");
  expect(timeout.getAttribute("title")).toBe("Timeout: 10s");
  expect(box(timeout).left).toBeGreaterThanOrEqual(box(time).right);
  expect(centerY(box(timeout))).toBe(centerY(box(time)));
  expect(getComputedStyle(timeout).fontVariantNumeric).toBe("tabular-nums");
  expectLegible(time);
  expectLegible(timeout);
  expect(dom.container.querySelector(".event-summary-line")).toBeNull();
  expect(dom.container.querySelector(".event-content pre code")?.textContent?.trim()).toBe(
    "npm test",
  );

  dom.rerender(view());
  expect(dom.container.querySelector(".event-time")).toBeNull();
  expect(get(".event-timeout", dom.container).textContent).toBe("max 10s");
  expect(dom.container.querySelector(".event-summary-line")).toBeNull();
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(innerWidth);
}

function transcriptPalette(): Promise<void> {
  const { container } = render(
    <div className="message-content">
      <span>Agent name</span>
    </div>,
  );
  const name = get("span", container);
  const tokens = getComputedStyle(document.documentElement);
  const token = (name: string) => tokens.getPropertyValue(`--${name}`).trim();
  const ratio = (fg: string, ...bg: string[]) =>
    paintedContrast(fg, bg, { opaque: true, validateColors: true });
  for (const color of ["#ffffff", "#000000", "#528bff"]) {
    name.style.color = agentNameColor(color);
    for (const surface of ["bg-primary", "bg-secondary", "bg-tertiary", "bg-elevated"]) {
      expect(
        ratio(getComputedStyle(name).color, token(surface)),
        `${color} on ${surface}`,
      ).toBeGreaterThanOrEqual(4.5);
    }
  }
  for (const [foreground, surface, tint] of [
    ["syntax-keyword", "bg-tertiary", "error-soft"],
    ["text-muted", "bg-tertiary", "accent-soft"],
    ["error", "bg-primary", "error-soft"],
  ])
    expect(
      ratio(token(foreground), token(surface), token(tint)),
      foreground,
    ).toBeGreaterThanOrEqual(4.5);
  return Promise.resolve();
}

async function activeSidebar() {
  stubHealth();
  const active = workspace("review", { name: "Review", awaitsUser: true });
  const next = workspace("next", { name: "Next session" });
  const archive = vi.fn();
  render(
    <div style={{ width: 260 }}>
      <Sidebar
        {...sidebarProps({
          workspaces: [active, next],
          activeWsId: active.id,
          onArchiveWorkspace: archive,
        })}
      />
    </div>,
  );
  const cue = page.getByText("Your turn", { exact: true });
  const current = cue.element().closest(".task-item")!;
  const neighbor = page.getByText(next.name, { exact: true }).element();
  const activeTitle = page.getByText(active.name, { exact: true }).element();
  const action = page.elementLocator(current).getByRole("button", { name: "Archive session" });
  const rowGeometry = () => [box(current).height, box(cue.element()).top, box(neighbor).top];
  const rest = rowGeometry();
  expectLegible(activeTitle, document.documentElement.dataset.theme === "light" ? 3 : 4.5);
  expectLegible(cue.element());
  await page.elementLocator(current).hover();
  await expect.element(action).toBeVisible();
  await action.hover();
  expectHittable(action.element());
  expectLegible(action.element());
  expectLegible(cue.element());
  expect(rowGeometry()).toEqual(rest);
  await action.click();
  expect(archive.mock.calls).toEqual([[active.id]]);
}

async function disabledPin() {
  const pin = vi.fn();
  render(
    <SidePanel
      title="Files"
      pinned={false}
      maximized={false}
      inset={230}
      width={null}
      onPin={pin}
      onMaximize={no}
      onClose={no}
      onWidth={no}
    >
      Repository files
    </SidePanel>,
  );
  const maximize = page.getByRole("button", { name: "Maximise over the chat" });
  const close = page.getByRole("button", { name: "Close Files" });
  const enabled = page.getByRole("button", { name: "Pin beside the chat", exact: true });
  const tabFromMaximize = async (expected: Locator) => {
    (maximize.element() as HTMLElement).focus();
    await userEvent.tab();
    await expect.element(expected).toHaveFocus();
  };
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
  await tabFromMaximize(enabled);
  await userEvent.keyboard("{Enter}");
  expect(pin).toHaveBeenCalledOnce();

  await page.viewport(840, 800);
  const disabled = page.getByRole("button", { name: "Too narrow to pin beside the chat" });
  await expect.element(disabled).toBeDisabled();
  const disabledContrast = iconContrast(disabled);
  expect(disabledContrast).toBeLessThan(enabledContrast);
  await disabled.hover();
  expect(iconContrast(disabled)).toBe(disabledContrast);
  await tabFromMaximize(close);
  await disabled.click({ force: true });
  expect(pin).toHaveBeenCalledOnce();
}

async function sidebarRevealGeometry() {
  await emulateMotion("no-preference");
  stubHealth();
  render(
    <div className="sidebar sidebar-open" style={{ width: 280, height: "100dvh" }}>
      <Sidebar
        {...sidebarProps({
          systemStatus: {
            osName: "Test OS",
            osArch: "arm64",
            cpuModel: "Test CPU",
            cpuCores: 8,
            cpuUsage: 25,
            memUsed: 2 * 1024 ** 3,
            memTotal: 8 * 1024 ** 3,
            uptime: 1,
            hostname: "test",
          },
          quota: {
            refreshing: false,
            rows: [
              {
                provider: "openai-codex",
                name: "Codex",
                availability: "available",
                observedAt: Date.now(),
                windows: [{ label: "5h", usedPct: 40 }],
              },
            ],
          },
        })}
      />
    </div>,
  );
  const sidebar = get(".sidebar");
  const strip = get(".sidebar-debug-strip");
  const resources = get(".system-resources");
  const details = get(".quota-details");
  const quotaPanel = get(".quota-panel");
  const debug = page.getByRole("button", { name: "Debug tools", exact: true });
  const quota = page.getByRole("button", { name: /^Codex/ });
  const capture = page.getByRole("button", { name: "Capture debug snapshot" });
  const detailText = page.getByText("40% used", { exact: true });
  const transitionProperties: string[] = [];
  const gridTransitionTargets = new Set<Element>();
  sidebar.addEventListener("transitionrun", (transition) => {
    transitionProperties.push(transition.propertyName);
    if (transition.propertyName === "grid-template-rows" && transition.target instanceof Element)
      gridTransitionTargets.add(transition.target);
  });
  const settle = async (...elements: Element[]) => {
    await nextPaint();
    await Promise.all(
      elements.flatMap((element) =>
        element.getAnimations().map((animation) => animation.finished.catch(() => undefined)),
      ),
    );
  };
  const disclosures = [strip, resources, details];
  const expectDisclosure = (open: boolean, ...elements: HTMLElement[]) => {
    for (const element of elements) {
      const height = expect(box(element).height, element.className);
      if (open) height.toBeGreaterThan(0);
      else height.toBe(0);
      expect(element.getAttribute("aria-hidden")).toBe(String(!open));
      expect(element.hasAttribute("inert")).toBe(!open);
    }
  };
  expectDisclosure(false, ...disclosures);
  expect(getComputedStyle(quotaPanel).scrollbarGutter).toBe("stable");
  const quotaWidth = quotaPanel.clientWidth;
  (debug.element() as HTMLElement).focus();
  await userEvent.tab();
  expect(document.activeElement).toBe(get(".search-bar input"));

  await debug.click();
  await settle(strip, resources);
  expectDisclosure(true, strip, resources);
  await expect.element(capture).toBeVisible();
  expect(gridTransitionTargets).toContain(strip);
  expect(gridTransitionTargets).toContain(resources);
  await quota.click();
  await settle(details);
  expectDisclosure(true, details);
  await expect.element(detailText).toBeVisible();
  expect(gridTransitionTargets).toContain(details);
  expectLegible(get(".quota-details-content"));
  expect(quotaPanel.clientWidth).toBe(quotaWidth);
  expect(transitionProperties).toContain("grid-template-rows");

  await debug.click();
  await quota.click();
  await settle(...disclosures);
  expectDisclosure(false, ...disclosures);
  await expect.element(capture).not.toBeInTheDocument();
  expect(getComputedStyle(details).opacity).toBe("0");
  (debug.element() as HTMLElement).focus();
  await userEvent.tab();
  expect(document.activeElement).toBe(get(".search-bar input"));
  expect(sidebar.scrollWidth).toBeLessThanOrEqual(sidebar.clientWidth);
  expect(quotaPanel.scrollWidth).toBeLessThanOrEqual(quotaPanel.clientWidth);
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(innerWidth);

  await emulateMotion("reduce");
  expect(matchMedia("(prefers-reduced-motion: reduce)").matches).toBe(true);
  transitionProperties.length = 0;
  gridTransitionTargets.clear();
  await debug.click();
  await quota.click();
  await nextPaint();
  expectDisclosure(true, ...disclosures);
  for (const element of disclosures) {
    expect(getComputedStyle(element).transitionDuration).toBe("0s");
    expect(element.getAnimations()).toHaveLength(0);
  }
  await debug.click();
  await quota.click();
  expectDisclosure(false, ...disclosures);
  expect(transitionProperties).toEqual([]);
  expect(gridTransitionTargets.size).toBe(0);
}

async function reducedMotion() {
  const retry = "Rate limit reached. Retrying shortly.";
  const thought = "Checked the release notes.";
  const { container } = render(
    <div className="messages" style={{ height: "100dvh" }}>
      <TranscriptChoiceScope id="release-notes">
        <div className="message message-highlight">
          <div className="message-content">
            <BannerItem ev={{ kind: "retry", content: retry }} />
            <StepGroup group={{ step: 0, events: [{ kind: "thinking", content: thought }] }} />
          </div>
        </div>
      </TranscriptChoiceScope>
    </div>,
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

type Theme = (typeof themes)[number];
type Viewport = { width: number; height?: number; touch?: boolean };
const desktop = { width: 1280 };
const phone = { width: 390, height: 844, touch: true };
const compact = { ...phone, height: 800 };

// Keep the viewport/theme witness explicit for each production surface.
function specimen(surface: string, run: () => Promise<void>, theme: Theme, viewport: Viewport) {
  return { surface, run, theme, ...viewport };
}
function bothWidths(surface: string, run: () => Promise<void>, theme: Theme) {
  return [desktop, phone].map((viewport) => specimen(surface, run, theme, viewport));
}

const specimens = [
  ...themes.flatMap((theme) => [
    specimen("composer quote text and focus", () => quoteAlignment(theme), theme, {
      width: 1200,
      height: 640,
    }),
    ...bothWidths("queued draft conflict geometry and focus", queuedConflictGeometry, theme),
    specimen(
      "queued narrow draft conflict without header reflow",
      queuedNarrowConflictGeometry,
      theme,
      phone,
    ),
    ...bothWidths("Bash timeout inline metadata", bashTimeoutMetadata, theme),
    specimen("transcript name and text palette", transcriptPalette, theme, desktop),
    specimen("active sidebar cue and action", activeSidebar, theme, desktop),
    ...bothWidths("sidebar disclosure motion and access", sidebarRevealGeometry, theme),
    specimen("companion Pin enabled and disabled", disabledPin, theme, { width: 1000 }),
  ]),
  specimen("transcript status and disclosure in reduced motion", reducedMotion, "dark", compact),
  ...[390, 320].map((width) =>
    specimen("composer Stop with touch and keyboard", narrowStop, "light", { ...phone, width }),
  ),
  specimen("collapsed Agents card Stop after scrolling", compactCardStop, "dark", compact),
  specimen("composer Stop hover and keyboard", desktopStop, "dark", desktop),
];

it.each(specimens)(
  "$surface at $width px in $theme",
  async ({ width, height = 800, theme, touch, run }) => {
    await page.viewport(width, height);
    useTheme(theme);
    if (touch) await emulateTouch(true);
    await run();
  },
);
