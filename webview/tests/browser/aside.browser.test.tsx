import { afterEach, describe, expect, it } from "vitest";
import { page, userEvent } from "vitest/browser";
import type {} from "@vitest/browser-playwright";
import type {
  AgentPreset,
  AsideInfo,
  Message,
  ModelOption,
  Workspace,
} from "../../src/domain/client";
import { initFrame } from "../fakeSocket";
import {
  box,
  bounds,
  centerY,
  cleanupSocketApp,
  emulateMotion,
  emulateTouch,
  expectInViewport,
  expectNoHorizontalOverflow,
  get,
  hits,
  mountSocketApp,
  socketReceiver,
  tapCenter,
  themes,
} from "../helpers/appBrowserKit";
import { nextPaint, rowOffset, scrollGap, scrollTo, themedViewport } from "../helpers/browser";
import { paintedContrast } from "../helpers/contrast";
import { agent as makeAgent, message, streamEvent, workspace } from "../helpers/fixtures";
import "../../src/fonts/sarasa-mono-sc/regular/result.css";
import "../../src/fonts/sarasa-mono-sc/bold/result.css";
import "../../src/styles.css";

const presets: AgentPreset[] = [
  { name: "Perseus", avatar: "avatars/Perseus.jpg", color: "#C0C0C0", model: "claude-opus-5-5" },
  { name: "Laffey", avatar: "avatars/Laffey.jpg", color: "#D8A0D8", model: "claude-sonnet-5-5" },
  {
    name: "Shorekeeper",
    avatar: "avatars/Shorekeeper.jpg",
    color: "#7DD3FC",
    model: "antigravity-acp/gemini-3-pro",
  },
  { name: "Allen", avatar: "avatars/Allen.jpg", color: "#8AB4F8", model: "openai-codex/gpt-5.4" },
  { name: "Ayanami", avatar: "avatars/Ayanami.jpg", color: "#A5B4FC" },
];

const modelOpt = (
  id: string,
  label: string,
  backend: ModelOption["backend"] = "pi",
  extra: Partial<ModelOption> = {},
): ModelOption => ({ id, label, backend, ...extra });

const models: ModelOption[] = [
  modelOpt("claude-opus-5-5", "opus 5.5"),
  modelOpt("claude-sonnet-5-5", "sonnet 5.5"),
  modelOpt("antigravity-acp/gemini-3-pro", "gemini 3 pro"),
  modelOpt("openai-codex/gpt-5.4", "gpt 5.4", "codex"),
  modelOpt("gemini-4-carbon", "gemini 4 carbon", "pi", {
    effortLevels: ["low", "medium", "high"],
    defaultEffort: "medium",
  }),
  modelOpt("gemini-4-hydrogen", "gemini 4 hydrogen"),
  modelOpt("gemini-4-oxygen", "gemini 4 oxygen"),
  modelOpt("gemini-4-nitrogen", "gemini 4 nitrogen"),
];

function backgrounds(element: Element): string[] {
  const colors: string[] = [];
  for (let layer: Element | null = element; layer; layer = layer.parentElement) {
    colors.unshift(getComputedStyle(layer).backgroundColor);
  }
  return colors;
}

function expectLegible(element: Element, minimum = 4.5) {
  expect(
    paintedContrast(getComputedStyle(element).color, backgrounds(element), { opaque: true }),
    element.textContent ?? element.className,
  ).toBeGreaterThanOrEqual(minimum);
}

function expectHittable(element: Element) {
  const rect = box(element);
  expectInViewport(element);
  expect(Math.min(rect.width, rect.height)).toBeGreaterThan(0);
  expect(hits(element, rect)).toBe(true);
}

function expectSeparateTargets(controls: Element[], expanded: Element[]) {
  // Compare the hit boxes, including outward touch padding, not just visible marks.
  const targets = controls.map((el) => {
    expectHittable(el);
    const r = box(el);
    const after = getComputedStyle(el, "::after");
    const left = r.left + (parseFloat(after.left) || 0);
    const top = r.top + (parseFloat(after.top) || 0);
    const right = r.right - (parseFloat(after.right) || 0);
    const bottom = r.bottom - (parseFloat(after.bottom) || 0);
    if (expanded.includes(el)) {
      expect(Math.min(right - left, bottom - top)).toBeGreaterThanOrEqual(40);
      for (const x of [left + 1, right - 1])
        for (const y of [top + 1, bottom - 1])
          expect(el.contains(document.elementFromPoint(x, y))).toBe(true);
    }
    return { left, right, top, bottom };
  });
  for (const [i, a] of targets.entries())
    for (const b of targets.slice(i + 1))
      expect(a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top).toBe(
        true,
      );
}

function asideInfo(
  parentWorkspaceId: string,
  anchorMessageId: string,
  overrides: Partial<AsideInfo> = {},
): AsideInfo {
  return {
    parentWorkspaceId,
    anchorMessageId,
    anchor: {
      messageId: anchorMessageId,
      author: "Allen",
      content: "Anchor message content",
    },
    advisors: {},
    turnCount: 2,
    latestPreview: "Perseus reply",
    lastReplyByAdvisor: {},
    lastReplyByModel: {},
    ...overrides,
  };
}

function presetAgent(
  id: string,
  name: string,
  model: string,
  color: string,
  extra: Partial<ReturnType<typeof makeAgent>> = {},
) {
  return adv(id, name, { avatar: `avatars/${name}.jpg`, color, model, ...extra });
}

function buildScenario() {
  const allen = presetAgent("a1", "Allen", "openai-codex/gpt-5.4", "#8AB4F8");
  const perseus = presetAgent("adv1", "Perseus", "claude-opus-5-5", "#C0C0C0", {
    context: { tokens: 42_000, window: 1_000_000 },
  });
  const shorekeeper = presetAgent("adv2", "Shorekeeper", "antigravity-acp/gemini-3-pro", "#7DD3FC");
  const parent = workspace("w1", { name: "fix/ws-reconnect-lock", agents: [allen] });
  const aside = workspace("aside-1", {
    agents: [perseus, shorekeeper],
    messagesLoaded: true,
    messages: [
      dMsg("d1", 100, {
        kind: "parallel",
        advisorNames: ["Perseus", "Shorekeeper"],
        advisorIds: ["adv1", "adv2"],
      }),
      uMsg("u1", "Check the lock ordering and read safety.", 110),
      rMsg("r1", "adv1", "Lock ordering looks sound; avoid holding across await.", 120, {
        replyTo: "u1",
        events: [
          streamEvent("tool_use", { toolName: "Read", content: "**Read** `service/src/ws.ts`" }),
          streamEvent("tool_result", { toolName: "Read", toolResult: "ok" }),
        ],
      }),
    ],
    aside: asideInfo("w1", "m1", {
      turnCount: 2,
      latestPreview: "Lock ordering looks sound; avoid holding across await.",
      lastReplyByModel: {
        "gemini-4-carbon": {
          messageId: "r-carbon",
          agentId: "adv-c",
          agentName: "Ayanami",
          model: "gemini-4-carbon",
          agentAvatar: "avatars/Ayanami.jpg",
          agentColor: "#A5B4FC",
          timestamp: Date.now() - 60_000,
          preview: "Prior carbon conclusion",
        },
      },
    }),
  });
  const anchor = rMsg("m1", "a1", "Let us serialize reconnects on a per-session lock.", 50);
  return { parent, aside, anchor };
}

// Shared compact fixture/interaction helpers for the browser aside suite.
function uMsg(
  id: string,
  content: string,
  timestamp: number,
  extra: Partial<Message> = {},
): Message {
  return message(id, { kind: "user", agentId: null, content, timestamp, ...extra });
}

function rMsg(
  id: string,
  agentId: string,
  content: string,
  timestamp: number,
  extra: Partial<Message> = {},
): Message {
  return message(id, { agentId, content, timestamp, ...extra });
}

function dMsg(id: string, timestamp: number, asideDivider: NonNullable<Message["asideDivider"]>) {
  return message(id, { kind: "system", agentId: null, timestamp, asideDivider });
}

function adv(id: string, name: string, extra: Partial<ReturnType<typeof makeAgent>> = {}) {
  return makeAgent(id, { name, ...extra });
}

function browserAsideConfig(withCodexAuth = false) {
  return {
    presets,
    models,
    commands: [],
    hosts: {},
    ...(withCodexAuth
      ? {
          codexAuth: {
            cliAvailable: true,
            authenticated: true,
            status: "authenticated" as const,
            checkedAt: 1,
          },
        }
      : {}),
  };
}

async function pressEl(element: Element, mobile: boolean): Promise<void> {
  if (mobile) await tapCenter(element, true);
  else await page.elementLocator(element).click();
  await nextPaint();
}

async function expandAside(mobile: boolean, id = "aside-1"): Promise<void> {
  const button = get(`[data-aside-id="${id}"] .aside-expand-btn`);
  if (mobile) {
    button.scrollIntoView({ block: "nearest" });
    await nextPaint();
  }
  await pressEl(button, mobile);
}

async function bootBrowserAside(opts: {
  parent: Workspace;
  extraWorkspaces?: Workspace[];
  asides?: Workspace[];
  config?: ReturnType<typeof browserAsideConfig>;
  history: Message[];
}) {
  const { sock } = mountSocketApp(
    opts.parent.id,
    initFrame([opts.parent, ...(opts.extraWorkspaces ?? [])], {
      ...(opts.asides ? { asides: opts.asides } : {}),
      ...(opts.config ? { config: opts.config } : {}),
    }),
  );
  socketReceiver(sock).historyPage(opts.parent.id, opts.history);
  await document.fonts.ready;
  await nextPaint();
  return sock;
}

afterEach(async () => {
  cleanupSocketApp();
  await emulateTouch(false);
  await emulateMotion();
});

describe("Aside in the browser", () => {
  it.each(themes.flatMap((theme) => [320, 375, 390, 430, 1280].map((width) => ({ theme, width }))))(
    "keeps the Aside composer controls on their rows ($width $theme)",
    async ({ theme, width }) => {
      const mobile = width < 768;
      await emulateMotion("reduce");
      await themedViewport(width, 844, theme);
      if (mobile) await emulateTouch(true);
      const { parent, aside, anchor } = buildScenario();
      const long = [
        "gpt-6.3-astra[1m]",
        "antigravity-acp/gemini-4-neon",
        "gemini-4-hydrogen",
        "gemini-4-nitrogen",
      ];
      const short = ["claude-opus-5-5", "claude-sonnet-5-5", "gpt-5.4"];
      parent.agents[0].model = long[1];
      const sock = await bootBrowserAside({ parent, asides: [aside], history: [anchor] });
      await expandAside(mobile);
      await pressEl(get(".aside-card-body"), mobile);
      const strip = get(".aside-scope-strip");
      const recv = socketReceiver(sock, aside.id);
      function show(ids: string[], fork: boolean, streaming = false) {
        const agents = ids.map((model, i) =>
          adv("adv" + (i + 1), presets[i].name, {
            model,
            avatar: presets[i].avatar,
            ...(i === 1 && streaming ? { busy: true, lastStreamAt: 100 } : {}),
          }),
        );
        recv.receive({
          type: "workspace_updated",
          workspace: {
            ...aside,
            agents,
            aside: asideInfo(parent.id, anchor.id, {
              advisors: !fork ? {} : { adv2: { agentId: "adv2", contextMode: "fork" } },
            }),
          },
        });
      }
      const geometry = () => [strip, ...strip.querySelectorAll("button")].map(bounds);
      for (const { ids, fork, wrapBelow } of [
        { ids: long.slice(0, 1), fork: false, wrapBelow: 0 },
        { ids: long.slice(0, 2), fork: true, wrapBelow: 375 },
        { ids: short, fork: false, wrapBelow: 390 },
        { ids: long.slice(0, 3), fork: true, wrapBelow: 768 },
        { ids: long, fork: true, wrapBelow: 768 },
        { ids: long, fork: false, wrapBelow: 768 },
      ]) {
        show(ids, fork);
        await document.fonts.ready;
        await nextPaint();
        const chips = [...strip.querySelectorAll(".aside-scope-chip")];
        expect(chips).toHaveLength(ids.length);
        const jump = get(".aside-scope-jump", strip);
        const close = get(".aside-scope-close", strip);
        const add = get(".aside-scope-add", strip);
        const rows = chips.map((chip) => centerY(box(chip)));
        const single = width >= wrapBelow;
        if (single) expect(new Set(rows).size).toBe(1);
        else {
          expect(rows.at(-1)).toBeGreaterThan(rows[0]);
          expect(new Set(rows).size).toBeLessThanOrEqual(width === 320 && ids.length === 4 ? 3 : 2);
          if (ids.length === 4 && width >= 375) {
            expect(rows[0]).toBe(rows[1]);
            expect(rows[2]).toBe(rows[3]);
          }
        }
        expect(centerY(box(jump))).toBe(rows[0]);
        expect(centerY(box(close))).toBe(rows[0]);
        expect(centerY(box(add))).toBe(rows.at(-1));
        expectNoHorizontalOverflow(0, document.documentElement, strip, get(".aside-scope-chips"));
        const controls = [jump, ...chips, add, close];
        if (mobile) {
          expect(box(jump).width).toBeGreaterThanOrEqual(28);
          expect(box(close).width).toBeGreaterThanOrEqual(32);
          expect(box(add).width).toBeGreaterThanOrEqual(30);
          for (const el of controls) {
            expect(box(el).height).toBeGreaterThanOrEqual(el === jump || el === add ? 30 : 32);
            expect(box(el).height).toBeLessThanOrEqual(34);
          }
        }
        expectSeparateTargets(controls, mobile ? [jump, close] : []);
        for (const label of strip.querySelectorAll<HTMLElement>(
          ".aside-scope-chip-name,.aside-scope-chip-context",
        )) {
          expectLegible(label);
          if ((single && ids.length !== 2) || !mobile || label.textContent === "(fork)")
            expect(label.scrollWidth).toBe(label.clientWidth);
        }
        if (ids.length === 2) {
          expect(get(".aside-scope-chip-context", strip).textContent).toBe("(fork)");
          await pressEl(chips[1], mobile);
          expectLegible(get(".aside-scope-chip.active .aside-scope-chip-context"));
          const before = geometry();
          show(ids, fork, true);
          await nextPaint();
          const dot = get(".aside-scope-dot", strip);
          expect(geometry()).toEqual(before);
          expect(
            paintedContrast(getComputedStyle(dot).backgroundColor, backgrounds(chips[1])),
          ).toBeGreaterThanOrEqual(4.5);
          show(ids, fork);
          await nextPaint();
          expect(strip.querySelector(".aside-scope-dot")).toBeNull();
          expect(geometry()).toEqual(before);
        }
      }
    },
  );

  it.each(
    themes.flatMap((theme) => [
      { width: 1280, height: 800, theme, mobile: false },
      { width: 390, height: 844, theme, mobile: true },
    ]),
  )(
    "keeps Aside actions legible and reachable through quoting, hand-off and model selection ($width $theme)",
    async ({ width, height, theme, mobile }) => {
      await themedViewport(width, height, theme);
      if (mobile) await emulateTouch(true);

      const { parent, aside, anchor } = buildScenario();
      const collapsedAside: Workspace = {
        ...aside,
        id: "aside-collapsed",
        archivedAt: 123,
        messages: [
          ...aside.messages,
          rMsg("r2", "adv2", "Also verify reconnect backoff.", 130, { replyTo: "u1" }),
        ],
        aside: asideInfo("w1", "m2", {
          turnCount: 4,
          latestPreview: "Collapsed summary line",
        }),
      };
      const m2 = rMsg("m2", "a1", "Second anchor message.", 200);
      const m3 = rMsg("m3", "a1", "Third message ready for new aside.", 250);

      await bootBrowserAside({
        parent,
        asides: [aside, collapsedAside],
        config: browserAsideConfig(true),
        history: [anchor, m2, m3],
      });

      await expandAside(mobile, aside.id);
      const card = get(`.aside-card[data-aside-id="${aside.id}"]`);
      const collapsed = get(`.aside-collapsed[data-aside-id="${collapsedAside.id}"]`);
      // 2. WCAG >= 4.5 contrast across header, capability note, buttons, body, and collapsed row.
      for (const sel of [
        ".aside-card-label",
        ".aside-capability",
        ".aside-quote-bundle-btn",
        ".aside-collapse-btn",
        ".aside-turn-content p",
      ]) {
        expectLegible(get(sel, card));
      }
      for (const sel of [
        ".aside-collapsed-summary",
        ".aside-quote-bundle-btn",
        ".aside-expand-btn",
      ]) {
        expectLegible(get(sel, collapsed));
      }
      const collapsedQuoteBtn = get(".aside-quote-bundle-btn", collapsed);
      const collapsedExpandBtn = get(".aside-expand-btn", collapsed);
      expect(collapsedQuoteBtn.textContent).toBe("Quote all");
      expectHittable(collapsedQuoteBtn);
      expectHittable(collapsedExpandBtn);
      // Both collapsed actions stay inside the row without wrapping or overflowing.
      expect(box(collapsedQuoteBtn).right).toBeLessThanOrEqual(box(collapsedExpandBtn).left);
      expect(box(collapsedExpandBtn).right).toBeLessThanOrEqual(box(collapsed).right);
      expect(
        Math.abs(box(collapsedQuoteBtn).top - box(collapsedExpandBtn).top),
      ).toBeLessThanOrEqual(2);
      // Clicking Quote all on the collapsed row populates the main composer quote bar without expanding.
      await pressEl(collapsedQuoteBtn, mobile);
      expect(
        document.querySelector(`.aside-collapsed[data-aside-id="${collapsedAside.id}"]`),
      ).not.toBeNull();
      expect(document.querySelectorAll(".quote-bundle-chip").length).toBe(2);
      await pressEl(get(".quote-bar-close"), mobile);

      await pressEl(collapsedExpandBtn, mobile);
      // Expand is local: no workspace_updated round-trip is needed.
      const expandedCard = get(`.aside-card[data-aside-id="${collapsedAside.id}"]`);

      const advisorTrigger = get(".aside-advisor-trigger", card);
      await pressEl(advisorTrigger, mobile);
      const menu = get(".aside-advisor-menu", card);
      const menuItems = [...menu.querySelectorAll(".aside-advisor-menu-item")];
      expect(menuItems.length).toBe(3);
      for (const item of menuItems) {
        expect(Math.abs(box(item).left - box(menuItems[0]).left)).toBeLessThanOrEqual(1);
      }
      for (const item of menuItems) expectLegible(item);

      const handoffItem = menuItems[2];
      await pressEl(handoffItem, mobile);
      const dialog = get(".aside-promote-dialog");
      expectInViewport(dialog);
      expectNoHorizontalOverflow(0, document.documentElement, dialog);
      expectLegible(get(".aside-promote-cost", dialog));
      await userEvent.keyboard("{Escape}");
      await nextPaint();

      // 5. Zero horizontal overflow & single-composer upward model list + touch keyboard hygiene.
      expectNoHorizontalOverflow(0, document.documentElement, get(".messages"), card, expandedCard);
      expectHittable(get(".aside-quote-bundle-btn", card));
      expectHittable(get(".aside-collapse-btn", card));

      const msgAsideBtn = get("#msg-m3 .btn-aside");
      if (mobile) {
        const scroller = get(".messages");
        scrollTo(scroller, scroller.scrollHeight);
        await nextPaint();
      } else {
        await page.elementLocator(msgAsideBtn).hover();
      }
      await pressEl(msgAsideBtn, mobile);

      const popup = get(".aside-model-popup");
      const dock = get(".composer-dock.fused");
      expectInViewport(popup);
      expect(box(popup).bottom).toBeLessThanOrEqual(box(dock).top + 2);
      expectNoHorizontalOverflow(0, document.documentElement, popup, dock);

      // Touch keyboard hygiene: mobile coarse pointer must NOT focus textarea while picker is open.
      if (mobile) {
        expect(document.activeElement).not.toBe(get("textarea.chat-input"));
      }

      const scrollBox = get(".aside-model-scroll", popup);
      expect(scrollBox.scrollHeight).toBeGreaterThan(scrollBox.clientHeight);

      // Select gemini 4 carbon and verify chip, avatar, effort select, continues sub-line, and contrast.
      const carbonBtn = [...popup.querySelectorAll(".aside-model-btn")].find((btn) =>
        btn.textContent?.includes("gemini 4 carbon"),
      )!;
      if (mobile) {
        scrollTo(
          scrollBox,
          carbonBtn.getBoundingClientRect().top - scrollBox.getBoundingClientRect().top,
        );
        await nextPaint();
      }
      await pressEl(carbonBtn, mobile);

      for (const sel of [
        ".aside-scope-jump",
        ".aside-scope-chip",
        ".aside-scope-add",
        ".aside-scope-close",
      ]) {
        expectHittable(get(sel, dock));
      }
      expectLegible(get(".aside-scope-chip-name", dock));
      expectLegible(get(".aside-model-continues", popup));
      expectHittable(get(".aside-model-carry-dismiss", popup));

      // First Escape closes upward model list; second Escape exits draft aside scope.
      await userEvent.keyboard("{Escape}");
      await nextPaint();
      expect(page.getByRole("region", { name: "Select aside models" }).query()).toBeNull();
      expect(document.querySelector(".aside-scope-strip")).not.toBeNull();
      await userEvent.keyboard("{Escape}");
      await nextPaint();
      expect(document.querySelector(".aside-scope-strip")).toBeNull();
    },
  );

  it.each(
    themes.flatMap((theme) => [
      { width: 1280, height: 800, theme },
      { width: 390, height: 844, theme },
    ]),
  )(
    "preserves readingAnchor scroll position during dual simultaneous streaming inside expanded aside ($width $theme)",
    async ({ width, height, theme }) => {
      await themedViewport(width, height, theme);
      const allen = adv("a1", "Allen", { model: "openai-codex/gpt-5.4" });
      const perseus = adv("adv1", "Perseus", {
        model: "claude-opus-5-5",
        busy: true,
        state: "working",
        lastStreamAt: 200,
      });
      const laffey = adv("adv2", "Laffey", {
        model: "claude-sonnet-5-5",
        busy: true,
        state: "working",
        lastStreamAt: 201,
      });
      const parent = workspace("w1", { name: "Reader aside", agents: [allen] });
      const history: Message[] = Array.from({ length: 16 }, (_, i) =>
        rMsg(
          `m${i + 1}`,
          "a1",
          `Main message ${i + 1}\n\n${"Context detail paragraph for reading continuity. ".repeat(3)}`,
          100 + i,
        ),
      );
      const aside = workspace("aside-1", {
        agents: [perseus, laffey],
        messagesLoaded: true,
        messages: [
          uMsg("u1a", "Review concurrently", 500, {
            aside: { fanout: "f1", index: 0, included: [] },
          }),
          uMsg("u1b", "Review concurrently", 501, {
            aside: { fanout: "f1", index: 1, included: [] },
          }),
          rMsg("r1a", "adv1", "Initial Perseus stream", 510, {
            replyTo: "u1a",
            status: "streaming",
          }),
          rMsg("r1b", "adv2", "Initial Laffey stream", 511, {
            replyTo: "u1b",
            status: "streaming",
          }),
        ],
        aside: asideInfo("w1", "m16", { turnCount: 1 }),
      });

      const sock = await bootBrowserAside({ parent, asides: [aside], history });
      await expandAside(width < 768);
      const recv = socketReceiver(sock, aside.id);
      const scroll = get(".messages");
      scrollTo(scroll, scroll.scrollHeight);
      await expect.poll(() => scrollGap(scroll)).toBeLessThanOrEqual(1);

      // Scroll up to read an earlier message (#msg-m5) while the aside below streams.
      scroll.style.overflowAnchor = "none";
      const anchor = get("#msg-m5");
      const targetTop = Math.max(20, anchor.offsetTop - 40);
      scrollTo(scroll, targetTop);
      await nextPaint();
      const heldOffset = rowOffset(scroll, anchor);

      // Simultaneous streaming chunks for both advisors in the expanded aside.
      for (let chunk = 1; chunk <= 4; chunk++) {
        recv.streamText(
          "r1b",
          `\n\nLaffey streaming paragraph ${chunk}: checking race conditions and lock boundaries.`,
          aside.id,
        );
        recv.streamText(
          "r1a",
          `\n\nPerseus streaming paragraph ${chunk}: verifying reconnect snapshot equivalence.`,
          aside.id,
        );
        await nextPaint();
      }
      const doneStream = (messageId: string, content: string) =>
        recv.receive({
          type: "message_done",
          workspaceId: aside.id,
          messageId,
          status: "done",
          content,
        });
      doneStream("r1b", "Initial Laffey stream\n\nLaffey final multi-line answer.");
      doneStream("r1a", "Initial Perseus stream\n\nPerseus final multi-line answer.");
      await nextPaint();

      expect(Math.abs(rowOffset(scroll, anchor) - heldOffset)).toBeLessThanOrEqual(1.5);

      // Start-order pinning: Perseus remains ordered before Laffey even though Laffey finished first.
      const card = get(`.aside-card[data-aside-id="${aside.id}"]`);
      const authors = [...card.querySelectorAll(".aside-turn-author, .aside-advisor-trigger")].map(
        (el) => el.textContent,
      );
      expect(authors).toEqual(["You", "Perseus", "Laffey"]);
    },
  );

  it("remembers an expanded Aside through virtualization and workspace switches without keeping tool folds", async () => {
    await themedViewport(1280, 640, "light");
    const { parent, aside, anchor } = buildScenario();
    const away = workspace("away", { name: "Away room", agents: parent.agents });
    const sock = await bootBrowserAside({
      parent,
      extraWorkspaces: [away],
      asides: [aside],
      history: [
        anchor,
        ...Array.from({ length: 120 }, (_, i) =>
          uMsg(
            `later-${i}`,
            `Follow-up ${i}\n\nMore transcript content.`,
            anchor.timestamp + i + 1,
          ),
        ),
      ],
    });
    const scroller = get(".messages");
    const asideRow = () => document.querySelector(`[data-aside-id="${aside.id}"]`);
    const toolFold = () => get<HTMLButtonElement>(".step-header button", asideRow()!);
    scrollTo(scroller, 0);
    await expect.poll(asideRow).not.toBeNull();
    await expandAside(false, aside.id);
    await pressEl(toolFold(), false);
    expect(toolFold().getAttribute("aria-expanded")).toBe("true");

    get("textarea.chat-input").focus(); // Focused transcript rows are pinned.
    scrollTo(scroller, scroller.scrollHeight);
    await expect.poll(asideRow).toBeNull();
    scrollTo(scroller, 0);
    await expect.poll(() => asideRow()?.textContent).toContain("Lock ordering looks sound");
    expect(toolFold().getAttribute("aria-expanded")).toBe("true");

    await page.getByText(away.name, { exact: true }).click();
    socketReceiver(sock).historyPage(away.id, [uMsg("away-prompt", "In the away room", 50)]);
    await expect.element(page.getByText("In the away room")).toBeVisible();
    await page.getByText(parent.name, { exact: true }).click();
    await expect.poll(() => asideRow()?.textContent).toContain("Lock ordering looks sound");
    expect(toolFold().getAttribute("aria-expanded")).toBe("false");
    await page.getByRole("button", { name: "Collapse", exact: true }).click();
    await page.getByText(away.name, { exact: true }).click();
    await page.getByText(parent.name, { exact: true }).click();
    await expect.element(page.getByRole("button", { name: "Expand", exact: true })).toBeVisible();
  });

  it("quote jump lands the aside reply in the viewport past a long anchor message", async () => {
    await themedViewport(1280, 800, "light");
    const allen = adv("a1", "Allen", { model: "openai-codex/gpt-5.4" });
    const perseus = adv("adv1", "Perseus", { model: "claude-opus-5-5", color: "#C0C0C0" });
    const parent = workspace("w1", { name: "Long anchor", agents: [allen] });
    const aside = workspace("aside-1", {
      agents: [perseus],
      messagesLoaded: true,
      messages: [
        uMsg("u1", "Review?", 110),
        rMsg("r1", "adv1", "Short quoted take.", 120, { replyTo: "u1" }),
        ...Array.from({ length: 4 }, (_, i) => uMsg(`follow-${i}`, `Follow-up ${i}`, 130 + i)),
      ],
      aside: asideInfo("w1", "m1", { turnCount: 6, latestPreview: "Short quoted take." }),
    });
    const longAnchor = rMsg(
      "m1",
      "a1",
      Array.from(
        { length: 60 },
        (_, i) => `Anchor paragraph ${i + 1}: a long message the reader must scroll past.`,
      ).join("\n\n"),
      50,
    );
    const quoting = uMsg("m2", "Apply the quoted take", 300, {
      forwardRef: {
        messageId: "r1",
        workspaceId: "aside-1",
        asideId: "aside-1",
        anchorMessageId: "m1",
        fromAgent: "Perseus",
        fromAvatar: "P",
        preview: "Short quoted take.",
      },
    });

    await bootBrowserAside({ parent, asides: [aside], history: [longAnchor, quoting] });

    await page.elementLocator(get("#msg-m2 .forward-ref")).click();
    await expect
      .poll(() =>
        document.querySelector('[id="aside-msg:r1"]')?.classList.contains("message-highlight"),
      )
      .toBe(true);

    const reply = get('[id="aside-msg:r1"]');
    expectInViewport(reply);
    const replyBox = box(reply);
    const scrollBox = box(get(".messages"));
    expect(replyBox.top).toBeGreaterThanOrEqual(scrollBox.top);
    expect(replyBox.bottom).toBeLessThanOrEqual(scrollBox.bottom);
    expect(document.activeElement).toBe(reply);
    expect(get("#msg-m1").classList.contains("message-highlight")).toBe(false);
  });

  it("renders the same aside summary and advisor personas live and from a fresh snapshot", async () => {
    await themedViewport(1280, 800, "light");
    const allen = adv("a1", "Allen", { model: "openai-codex/gpt-5.4" });
    const perseus = adv("adv1", "Perseus", { model: "claude-opus-5-5" });
    const laffey = adv("adv2", "Laffey", { model: "claude-sonnet-5-5" });
    const parent = workspace("w1", { name: "Snapshot equivalence", agents: [allen] });
    const anchor = rMsg("m1", "a1", "Anchor", 50);
    const asideMessages: Message[] = [
      uMsg("u1a", "Review?", 110, { aside: { fanout: "f1", index: 0, included: [] } }),
      uMsg("u1b", "Review?", 111, { aside: { fanout: "f1", index: 1, included: [] } }),
      rMsg("r1b", "adv2", "Laffey take", 120, { replyTo: "u1b" }),
      rMsg("r1a", "adv1", "Perseus take", 130, { replyTo: "u1a" }),
    ];
    const summary = asideInfo("w1", "m1", { turnCount: 3, latestPreview: "Perseus take" });
    const capture = async () => {
      const collapsedSummary = get(".aside-collapsed-summary").textContent;
      await expandAside(false);
      const card = () => get('.aside-card[data-aside-id="aside-1"]');
      await expect
        .poll(() =>
          [...card().querySelectorAll(".aside-advisor-trigger")].map((el) => el.textContent),
        )
        .toEqual(["Perseus", "Laffey"]);
      const personas = [...card().querySelectorAll(".aside-advisor-trigger")].map(
        (el) => el.textContent,
      );
      return { personas, collapsedSummary };
    };

    const snapWorkspace = () =>
      workspace("aside-1", {
        agents: [perseus, laffey],
        messagesLoaded: true,
        messages: asideMessages,
        aside: summary,
      });
    // Continuously connected view: the aside arrives over live frames.
    const live = mountSocketApp(parent.id, initFrame([parent]));
    const liveRecv = socketReceiver(live.sock);
    const asideRecv = socketReceiver(live.sock, "aside-1");
    liveRecv.historyPage(parent.id, [anchor]);
    asideRecv.receive({
      type: "aside_created",
      aside: workspace("aside-1", {
        agents: [perseus, laffey],
        aside: asideInfo("w1", "m1", { turnCount: 0, latestPreview: "" }),
      }),
    });
    for (const msg of asideMessages) asideRecv.append(msg);
    asideRecv.receive({ type: "workspace_updated", workspace: snapWorkspace() });
    await document.fonts.ready;
    const liveView = await capture();
    cleanupSocketApp();

    // Fresh snapshot view: the same aside arrives in the init snapshot.
    const freshAside = snapWorkspace();
    await bootBrowserAside({ parent, asides: [freshAside], history: [anchor] });
    const freshView = await capture();

    expect(liveView.personas).toEqual(["Perseus", "Laffey"]);
    expect(liveView.collapsedSummary).toContain("3 turns");
    expect(freshView).toEqual(liveView);
  });

  it.each(
    themes.flatMap((theme) => [
      { width: 1280, height: 800, theme, mobile: false },
      { width: 390, height: 844, theme, mobile: true },
    ]),
  )(
    "renders joined effort styling, advisor-limit CTA, and distinct quote-chip targets ($width $theme)",
    async ({ width, height, theme, mobile }) => {
      await themedViewport(width, height, theme);
      if (mobile) await emulateTouch(true);
      const allen = adv("a1", "Allen", { model: "openai-codex/gpt-5.4" });
      const denia = adv("adv-c", "Denia", {
        avatar: "avatars/Denia.jpg",
        model: "gemini-4-carbon",
        effort: "medium",
      });
      const indomitable = adv("adv-h", "Indomitable", {
        avatar: "avatars/Indomitable.jpg",
        model: "gemini-4-hydrogen",
      });
      const sigrika = adv("adv-o", "Sigrika", {
        avatar: "avatars/Sigrika.jpg",
        model: "gemini-4-oxygen",
      });
      const parent = workspace("w1", { name: "fix/ws-reconnect-lock", agents: [allen] });
      const aside = workspace("aside-1", {
        agents: [denia, indomitable, sigrika],
        messagesLoaded: true,
        messages: [
          uMsg("u1", "Review the lock.", 100),
          rMsg("r1", "adv-c", "Carbon take", 110, { replyTo: "u1" }),
          rMsg("r2", "adv-h", "Hydrogen take", 120, { replyTo: "u1" }),
          rMsg("r3", "adv-o", "Oxygen take", 130, { replyTo: "u1" }),
        ],
        aside: asideInfo("w1", "m1", { turnCount: 4, latestPreview: "Oxygen take" }),
      });
      await bootBrowserAside({
        parent,
        asides: [aside],
        config: browserAsideConfig(true),
        history: [rMsg("m1", "a1", "Anchor", 50)],
      });
      await expandAside(mobile);
      const card = get('.aside-card[data-aside-id="aside-1"]');

      // Bundle quote chips: jump and remove are separate, hittable,
      // keyboard-focusable targets that do not overlap.
      await pressEl(get(".aside-quote-bundle-btn", card), mobile);
      const chips = [...document.querySelectorAll(".quote-bundle-chip")];
      expect(chips).toHaveLength(3);
      const jumpBtn = get<HTMLButtonElement>(".quote-bundle-chip-jump", chips[0]);
      const removeBtn = get<HTMLButtonElement>(".quote-bundle-chip-remove", chips[0]);
      expectHittable(jumpBtn);
      expectHittable(removeBtn);
      expect(box(jumpBtn).right).toBeLessThanOrEqual(box(removeBtn).left + 1);
      jumpBtn.focus();
      expect(document.activeElement).toBe(jumpBtn);
      await userEvent.tab();
      await expect.poll(() => document.activeElement).toBe(removeBtn);
      await pressEl(jumpBtn, mobile);
      await expect
        .poll(() => get('[id="aside-msg:r1"]').classList.contains("message-highlight"))
        .toBe(true);
      expect(document.querySelectorAll(".quote-bundle-chip")).toHaveLength(3);
      await pressEl(removeBtn, mobile);
      expect(document.querySelectorAll(".quote-bundle-chip")).toHaveLength(2);

      await pressEl(get(".aside-card-body", card), mobile);
      await pressEl(get(".aside-scope-add"), mobile);
      const popup = get(".aside-model-popup");
      expectInViewport(popup);
      expectNoHorizontalOverflow(0, document.documentElement, popup);
      const effort = get<HTMLSelectElement>("select.aside-model-effort", popup);
      expect(effort.disabled).toBe(false);
      expectHittable(effort);
      const limit = get(".aside-model-limit", popup);
      expectInViewport(limit);
      expectHittable(get(".aside-model-limit-action", limit));
      const nitrogenBtn = [...popup.querySelectorAll<HTMLButtonElement>(".aside-model-btn")].find(
        (btn) => btn.textContent?.includes("gemini 4 nitrogen"),
      )!;
      expect(nitrogenBtn.disabled).toBe(true);
      await userEvent.keyboard("{Escape}");
      await nextPaint();
      expect(page.getByRole("region", { name: "Select aside models" }).query()).toBeNull();
    },
  );

  it.each(
    themes.flatMap((theme) => [
      { width: 1280, height: 800, theme, mobile: false },
      { width: 390, height: 844, theme, mobile: true },
    ]),
  )(
    "A2 fork toggle aligns in place and the live confirm footer is legible and hittable ($width $theme)",
    async ({ width, height, theme, mobile }) => {
      await themedViewport(width, height, theme);
      if (mobile) await emulateTouch(true);

      const presetModel = "antigravity-acp/gemini-4-neon";
      const parentModel = "google-ai-ultra/gemini-4-neon";
      const config = {
        ...browserAsideConfig(true),
        presets: presets.map((preset) =>
          preset.name === "Allen" ? { ...preset, model: presetModel } : preset,
        ),
        models: [
          ...models.filter((model) => model.id !== presetModel && model.id !== parentModel),
          { id: presetModel, label: "gemini 4 neon (antigravity-acp)", backend: "pi" as const },
          { id: parentModel, label: "gemini 4 neon (google-ai-ultra)", backend: "pi" as const },
        ],
      };
      const allen = presetAgent("a1", "Allen", parentModel, "#8AB4F8", {
        backend: "pi",
        busy: true,
      });
      const perseus = presetAgent("adv1", "Perseus", "claude-opus-5-5", "#C0C0C0");
      const parent = workspace("w1", { name: "Fork toggle aside", agents: [allen] });
      const aside = workspace("aside-1", {
        agents: [perseus],
        messagesLoaded: true,
        messages: [
          uMsg("u1", "Review?", 110),
          rMsg("r1", "adv1", "Perseus take", 120, { replyTo: "u1" }),
        ],
        aside: asideInfo("w1", "m1", { turnCount: 2, latestPreview: "Perseus take" }),
      });
      const anchor = rMsg("m1", "a1", "Anchor reply to fork from.", 50);
      // Draft phase boots without the aside (its button on m1 would enter the
      // live aside instead); the live phase reboots with the aside present.
      const draftSocket = await bootBrowserAside({
        parent,
        config,
        history: [anchor],
      });

      const centerYOf = (el: Element) => {
        const b = box(el);
        return (b.top + b.bottom) / 2;
      };
      const rowWith = (root: Element, text: string) =>
        [...root.querySelectorAll(".aside-model-row")].find((r) => r.textContent?.includes(text))!;
      const ensureVisible = async (el: Element, popup: Element) => {
        if (!mobile) return;
        const scroller = get(".aside-model-scroll", popup);
        const elBox = box(el);
        const scBox = box(scroller);
        if (elBox.bottom > scBox.bottom || elBox.top < scBox.top) {
          scroller.scrollTop += elBox.top - scBox.top;
          await nextPaint();
        }
      };
      const pressInPopup = async (el: Element, popup: Element) => {
        await ensureVisible(el, popup);
        await pressEl(el, mobile);
      };
      const expectAligned = (row: Element) => {
        const persona = get(".aside-model-persona", row);
        const label = get(".aside-model-ctx-label", row);
        expect(Math.abs(centerYOf(persona) - centerYOf(label))).toBeLessThanOrEqual(1.5);
      };

      // Draft phase: selecting the anchored author's row swaps the static
      // fresh tag for the in-place toggle at exactly the same height.
      get("#msg-m1").scrollIntoView({ block: "center" });
      await nextPaint();
      if (!mobile) await page.elementLocator(get("#msg-m1 .btn-aside")).hover();
      await pressEl(get("#msg-m1 .btn-aside"), mobile);
      let popup = get(".aside-model-popup");
      expectInViewport(popup);
      expectNoHorizontalOverflow(0, document.documentElement, popup);
      expect(
        page
          .elementLocator(popup)
          .getByRole("button", { name: /gemini 4 neon/ })
          .elements(),
      ).toHaveLength(1);
      let parentRow = rowWith(popup, "gemini 4 neon");
      expect(parentRow.textContent).toContain("(fresh)");
      await pressInPopup(get(".aside-model-btn", parentRow), popup);
      await expect
        .poll(() => parentRow.querySelector(".aside-model-ctx-label")?.textContent)
        .toBe("fresh");
      expectAligned(parentRow);
      expectLegible(get(".aside-model-ctx-label", parentRow));
      expect(parentRow.querySelector(".aside-model-dot")).toBeNull();
      const freshHeight = box(parentRow).height;
      const draftToggle = get(".aside-model-ctx-toggle", parentRow);
      await ensureVisible(draftToggle, popup);
      expectHittable(draftToggle);
      await pressInPopup(draftToggle, popup);
      await expect
        .poll(() => parentRow.querySelector(".aside-model-ctx-label")?.textContent)
        .toBe("fork");
      expect(Math.abs(box(parentRow).height - freshHeight)).toBeLessThanOrEqual(1);
      expectAligned(parentRow);
      expectLegible(get(".aside-model-ctx-label", parentRow));
      await pressInPopup(draftToggle, popup);
      const clearReason = "The author's context was cleared after this reply";
      socketReceiver(draftSocket).receive({
        type: "new_message",
        workspaceId: parent.id,
        message: message("clear", {
          kind: "system",
          agentId: allen.id,
          timestamp: 60,
          content: "Allen context cleared",
        }),
      });
      await expect.element(page.getByRole("button", { name: clearReason })).toBeDisabled();
      expect(draftToggle.getAttribute("title")).toBe(clearReason);
      expect(Math.abs(box(parentRow).height - freshHeight)).toBeLessThanOrEqual(1);
      expectAligned(parentRow);
      cleanupSocketApp();
      const sock = await bootBrowserAside({
        parent,
        asides: [aside],
        config,
        history: [anchor],
      });

      // Live phase: a row click stages silently; only Add sends the invite.
      await expandAside(mobile);
      const card = get('.aside-card[data-aside-id="aside-1"]');
      card.scrollIntoView({ block: "center" });
      await nextPaint();
      await pressEl(get(".aside-card-body", card), mobile);
      await pressEl(get(".aside-scope-add"), mobile);
      popup = get(".aside-model-popup");
      expectInViewport(popup);
      expect(sock.frames("aside_invite")).toEqual([]);
      parentRow = rowWith(popup, "gemini 4 neon");
      await pressInPopup(get(".aside-model-btn", parentRow), popup);
      await expect
        .poll(() => popup.querySelector(".aside-model-confirm-add")?.textContent)
        .toBe("Add Allen");
      expect(sock.frames("aside_invite")).toEqual([]);
      const footer = get(".aside-model-confirm", popup);
      expect(get(".aside-model-confirm-note", footer).textContent).toBe(
        "Can't be removed once added",
      );
      for (const sel of [
        ".aside-model-confirm-note",
        ".aside-model-confirm-cancel",
        ".aside-model-confirm-add",
      ]) {
        expectLegible(get(sel, footer));
      }
      expectHittable(get(".aside-model-confirm-cancel", footer));
      expectHittable(get(".aside-model-confirm-add", footer));
      expectAligned(parentRow);
      const liveToggle = get(".aside-model-ctx-toggle", parentRow);
      await ensureVisible(liveToggle, popup);
      expectHittable(liveToggle);
      await pressInPopup(liveToggle, popup);
      await expect
        .poll(() => parentRow.querySelector(".aside-model-ctx-label")?.textContent)
        .toBe("fork");
      expectLegible(get(".aside-model-ctx-label", parentRow));
      expectAligned(parentRow);
      expectNoHorizontalOverflow(0, document.documentElement, popup, footer);

      await pressEl(get(".aside-model-confirm-cancel", footer), mobile);
      await expect.poll(() => document.querySelector(".aside-model-confirm")).toBeNull();
      expect(sock.frames("aside_invite")).toEqual([]);

      popup = get(".aside-model-popup");
      parentRow = rowWith(popup, "gemini 4 neon");
      await pressInPopup(get(".aside-model-btn", parentRow), popup);
      await expect.poll(() => popup.querySelector(".aside-model-confirm-add")).not.toBeNull();
      await pressInPopup(get(".aside-model-ctx-toggle", parentRow), popup);
      await expect
        .poll(() => parentRow.querySelector(".aside-model-ctx-label")?.textContent)
        .toBe("fork");
      await pressEl(get(".aside-model-confirm-add", popup), mobile);
      const invite = sock.frames("aside_invite").at(-1)!;
      expect(invite).toMatchObject({
        type: "aside_invite",
        asideId: "aside-1",
        advisor: {
          model: parentModel,
          contextMode: "fork",
          carryForward: false,
        },
      });
      expectNoHorizontalOverflow(0, document.documentElement, popup);
    },
  );

  it("renders capped advisor row hover tooltip and limit footer stacked above live confirm footer", async () => {
    await themedViewport(1280, 900, "light");
    const ayanami = presetAgent("a1", "Ayanami", "antigravity-acp/gemini-4-neon", "#A5B4FC");
    const sigrika = presetAgent("adv-sig", "Sigrika", "antigravity-acp/gemini-4-carbon", "#FB7185");
    const parent = workspace("w1", { name: "Advisor cap visual", agents: [ayanami] });
    const aside = workspace("aside-cap", {
      agents: [sigrika],
      messagesLoaded: true,
      messages: [uMsg("u1", "Check?", 100), rMsg("r1", "adv-sig", "Take", 110, { replyTo: "u1" })],
      aside: asideInfo("w1", "m1", {
        anchor: { messageId: "m1", agentId: "a1", author: "Ayanami", content: "Anchor" },
        advisors: { "adv-sig": { agentId: "adv-sig" } },
      }),
    });
    const config = {
      ...browserAsideConfig(true),
      presets: [
        {
          name: "Ayanami",
          avatar: "avatars/Ayanami.jpg",
          color: "#A5B4FC",
          model: "kimi-coding/k3.1-pro-highspeed",
        },
      ],
      models: [
        {
          id: "antigravity-acp/gemini-4-neon",
          label: "gemini 4 neon",
          backend: "pi" as const,
        },
        {
          id: "antigravity-acp/gemini-4-carbon",
          label: "gemini 4 carbon",
          backend: "pi" as const,
        },
        {
          id: "kimi-coding/k3.1-pro-highspeed",
          label: "k3.1 pro highspeed",
          backend: "pi" as const,
        },
        { id: "openai-codex/gpt-6.1-terra", label: "gpt 6.1 terra", backend: "pi" as const },
        { id: "openrouter/qwen/qwen4-max", label: "qwen4 max", backend: "pi" as const },
      ],
    };
    await bootBrowserAside({
      parent,
      asides: [aside],
      config,
      history: [rMsg("m1", "a1", "Anchor", 50)],
    });

    await expandAside(false, aside.id);
    const card = get('.aside-card[data-aside-id="aside-cap"]');
    await pressEl(get(".aside-card-body", card), false);
    await pressEl(get(".aside-scope-add"), false);
    const popup = get(".aside-model-popup");
    const rowWith = (text: string) =>
      [...popup.querySelectorAll(".aside-model-row")].find((r) => r.textContent?.includes(text))!;
    await pressEl(get(".aside-model-btn", rowWith("k3.1 pro highspeed")), false);
    await pressEl(get(".aside-model-btn", rowWith("gpt 6.1 terra")), false);

    const capped = rowWith("qwen4 max");
    const hoverMain = get(".aside-model-main", capped);
    expect(hoverMain.getAttribute("title")).toBe("Guest limit reached (3 max)");
    expectHittable(hoverMain);
    const limitFooter = get(".aside-model-limit", popup);
    const confirmFooter = get(".aside-model-confirm", popup);
    expect(box(limitFooter).bottom).toBeLessThanOrEqual(box(confirmFooter).top + 1);
    expectLegible(get(".aside-model-limit-action", limitFooter));
    expectNoHorizontalOverflow(0, document.documentElement, popup, limitFooter, confirmFooter);
  });

  it("ellipsizes long multi-source aside forward-ref names on mobile width while keeping preview visible and dot-free", async () => {
    await themedViewport(375, 812, "light");
    const perseus = presetAgent("a1", "PerseusLongNameAlpha", "openai-codex/gpt-5.4", "#A5B4FC");
    const parent = workspace("w-narrow", { name: "Main", agents: [perseus] });
    await bootBrowserAside({
      parent,
      asides: [],
      history: [
        rMsg("m1", "a1", "Anchor reply", 50),
        uMsg("m2", "Apply both findings", 100, {
          forwardRef: {
            messageId: "r-1",
            asideId: "aside-narrow",
            anchorMessageId: "m1",
            fromAgent: "Aside",
            fromAvatar: "avatars/Perseus.jpg",
            preview:
              "PerseusLongNameAlpha: Prefer HttpOnly cookies | SigrikaLongAdvisorBeta: Add CSRF checks",
            sources: [
              {
                agentName: "PerseusLongNameAlpha",
                agentAvatar: "avatars/Perseus.jpg",
                messageId: "r-1",
                contextMode: "fork",
              },
              {
                agentName: "SigrikaLongAdvisorBeta",
                agentAvatar: "avatars/Ayanami.jpg",
                messageId: "r-2",
                contextMode: "fresh",
              },
            ],
          },
        }),
      ],
    });

    const ref = get("#msg-m2 .forward-ref");
    const kind = get(".forward-ref-kind", ref);
    const names = get(".forward-ref-names", ref);
    const preview = get(".forward-ref-preview", ref);
    expect(kind.textContent).toBe("Aside");
    expect(ref.textContent).not.toContain("·");
    expect(names.textContent).toContain("(fork)");
    expect(names.scrollWidth).toBeGreaterThan(names.clientWidth);
    expect(box(preview).width).toBeGreaterThanOrEqual(60);
    expectNoHorizontalOverflow(0, document.documentElement, ref);
  });

  it.each(
    themes.flatMap((theme) => [
      { width: 1280, height: 800, theme, mobile: false },
      { width: 390, height: 844, theme, mobile: true },
    ]),
  )(
    "renders scoped aside quote bar and forward-ref jumps for main and aside sources ($width $theme)",
    async ({ width, height, theme, mobile }) => {
      await themedViewport(width, height, theme);
      if (mobile) await emulateTouch(true);
      const allen = adv("a1", "Allen", { model: "openai-codex/gpt-5.4" });
      const perseus = adv("adv-p", "Perseus", {
        avatar: "avatars/Perseus.jpg",
        model: "claude-opus-5-5",
      });
      const parent = workspace("w1", { name: "Scoped quote visual", agents: [allen] });
      const aside = workspace("aside-q", {
        agents: [perseus],
        messagesLoaded: true,
        messages: [
          uMsg("u1", "Check main point", 100, {
            forwardRef: {
              messageId: "m2",
              workspaceId: "w1",
              fromAgent: "Allen",
              fromAvatar: "avatars/Allen.jpg",
              preview: "Main follow-up detail to verify",
            },
          }),
          rMsg("r1", "adv-p", "Perseus aside finding", 110, { replyTo: "u1" }),
          uMsg("u2", "Follow up on aside reply", 120, {
            forwardRef: {
              messageId: "r1",
              workspaceId: "aside-q",
              asideId: "aside-q",
              anchorMessageId: "m1",
              fromAgent: "Perseus",
              fromAvatar: "avatars/Perseus.jpg",
              preview: "Perseus aside finding",
            },
          }),
        ],
        aside: asideInfo("w1", "m1", { turnCount: 3, latestPreview: "Perseus aside finding" }),
      });
      await bootBrowserAside({
        parent,
        asides: [aside],
        config: browserAsideConfig(true),
        history: [
          rMsg("m1", "a1", "Anchor message", 50),
          rMsg("m2", "a1", "Main follow-up detail to verify", 80),
        ],
      });

      await expandAside(mobile, aside.id);
      // Rendered ForwardReference rows inside AsideTurnRow jump to main and aside sources cleanly.
      const mainRef = get('[id="aside-msg:u1"] .forward-ref');
      const asideRef = get('[id="aside-msg:u2"] .forward-ref');
      expectLegible(get(".forward-ref-preview", mainRef));
      expectLegible(get(".forward-ref-preview", asideRef));
      expectNoHorizontalOverflow(0, document.documentElement, mainRef, asideRef);

      await pressEl(mainRef, mobile);
      await expect.poll(() => get("#msg-m2").classList.contains("message-highlight")).toBe(true);

      await pressEl(asideRef, mobile);
      await expect
        .poll(() => get('[id="aside-msg:r1"]').classList.contains("message-highlight"))
        .toBe(true);

      // Enter live aside scope, quote a main message, verify quote-bar controls & jump.
      const card = get('.aside-card[data-aside-id="aside-q"]');
      await pressEl(get(".aside-card-body", card), mobile);
      await expect.element(page.elementLocator(get(".aside-scope-strip"))).toBeVisible();

      await pressEl(get("#msg-m2 .btn-quote"), mobile);
      await expect.element(page.elementLocator(get(".aside-scope-strip"))).toBeVisible();
      expect(document.querySelector(".quote-bar-bundle")).toBeNull();
      const mainQuoteBar = get(".quote-bar");
      expectInViewport(mainQuoteBar);
      expectLegible(get(".quote-bar-preview", mainQuoteBar));
      const mainRemove = get(".quote-bar-close", mainQuoteBar);
      expectHittable(mainRemove);
      expectNoHorizontalOverflow(0, document.documentElement, mainQuoteBar);
      await pressEl(get(".quote-bar-content", mainQuoteBar), mobile);
      await expect.poll(() => get("#msg-m2").classList.contains("message-highlight")).toBe(true);
      await pressEl(mainRemove, mobile);
      expect(get(".input-area").querySelector(".quote-bar")).toBeNull();

      // Quote an aside reply while still scoped: stays in aside scope, shows .quote-bar, jumps to reply.
      await pressEl(get('[id="aside-msg:r1"] .btn-quote'), mobile);
      await expect.element(page.elementLocator(get(".aside-scope-strip"))).toBeVisible();
      expect(document.querySelector(".quote-bar-bundle")).toBeNull();
      const asideQuoteBar = get(".quote-bar");
      expectInViewport(asideQuoteBar);
      expectLegible(get(".quote-bar-preview", asideQuoteBar));
      expectHittable(get(".quote-bar-close", asideQuoteBar));
      expectNoHorizontalOverflow(0, document.documentElement, asideQuoteBar);
      await pressEl(get(".quote-bar-content", asideQuoteBar), mobile);
      await expect
        .poll(() => get('[id="aside-msg:r1"]').classList.contains("message-highlight"))
        .toBe(true);
    },
  );
});
