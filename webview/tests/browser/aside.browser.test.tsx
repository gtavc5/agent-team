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
  cleanupSocketApp,
  emulateMotion,
  emulateTouch,
  expectInViewport,
  expectNoHorizontalOverflow,
  get,
  hits,
  mountSocketApp,
  socketReceiver,
  styleOf,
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

const models: ModelOption[] = [
  { id: "claude-opus-5-5", label: "opus 5.5", backend: "pi" },
  { id: "claude-sonnet-5-5", label: "sonnet 5.5", backend: "pi" },
  { id: "antigravity-acp/gemini-3-pro", label: "gemini 3 pro", backend: "pi" },
  { id: "openai-codex/gpt-5.4", label: "gpt 5.4", backend: "codex" },
  {
    id: "gemini-4-carbon",
    label: "gemini 4 carbon",
    backend: "pi",
    effortLevels: ["low", "medium", "high"],
    defaultEffort: "medium",
  },
  { id: "gemini-4-hydrogen", label: "gemini 4 hydrogen", backend: "pi" },
  { id: "gemini-4-oxygen", label: "gemini 4 oxygen", backend: "pi" },
  { id: "gemini-4-nitrogen", label: "gemini 4 nitrogen", backend: "pi" },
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
    collapsed: false,
    advisors: {},
    turnCount: 2,
    latestPreview: "Perseus reply",
    advisoryReadOnly: false,
    lastReplyByAdvisor: {},
    lastReplyByModel: {},
    ...overrides,
  };
}

function buildScenario(opts: { advisoryReadOnly?: boolean; collapsed?: boolean } = {}) {
  const allen = makeAgent("a1", {
    name: "Allen",
    avatar: "avatars/Allen.jpg",
    model: "openai-codex/gpt-5.4",
    color: "#8AB4F8",
  });
  const perseus = makeAgent("adv1", {
    name: "Perseus",
    avatar: "avatars/Perseus.jpg",
    model: "claude-opus-5-5",
    color: "#C0C0C0",
    context: { tokens: 42_000, window: 1_000_000 },
  });
  const shorekeeper = makeAgent("adv2", {
    name: "Shorekeeper",
    avatar: "avatars/Shorekeeper.jpg",
    model: "antigravity-acp/gemini-3-pro",
    color: "#7DD3FC",
  });
  const parent = workspace("w1", { name: "fix/ws-reconnect-lock", agents: [allen] });
  const aside = workspace("aside-1", {
    agents: [perseus, shorekeeper],
    messagesLoaded: true,
    messages: [
      message("d1", {
        kind: "system",
        agentId: null,
        timestamp: 100,
        asideDivider: {
          kind: "parallel",
          advisorNames: ["Perseus", "Shorekeeper"],
          advisorIds: ["adv1", "adv2"],
        },
      }),
      message("u1", {
        kind: "user",
        agentId: null,
        content: "Check the lock ordering and read safety.",
        timestamp: 110,
      }),
      message("r1", {
        agentId: "adv1",
        replyTo: "u1",
        content: "Lock ordering looks sound; avoid holding across await.",
        timestamp: 120,
        events: [
          streamEvent("tool_use", { toolName: "Read", content: "**Read** `service/src/ws.ts`" }),
          streamEvent("tool_result", { toolName: "Read", toolResult: "ok" }),
        ],
      }),
    ],
    aside: asideInfo("w1", "m1", {
      advisoryReadOnly: Boolean(opts.advisoryReadOnly),
      collapsed: Boolean(opts.collapsed),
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
  const anchor = message("m1", {
    agentId: "a1",
    content: "Let us serialize reconnects on a per-session lock.",
    timestamp: 50,
  });
  return { parent, aside, anchor };
}

afterEach(async () => {
  cleanupSocketApp();
  await emulateTouch(false);
  await emulateMotion();
});

describe("Aside v11 visual & reading-anchor contract", () => {
  it.each(
    themes.flatMap((theme) => [
      { width: 1280, height: 800, theme, mobile: false },
      { width: 390, height: 844, theme, mobile: true },
    ]),
  )(
    "enforces dual-grid alignment, WCAG contrast, nested flatness, upward model list, aligned menu, and hand-off dialog ($width $theme)",
    async ({ width, height, theme, mobile }) => {
      await themedViewport(width, height, theme);
      if (mobile) await emulateTouch(true);

      const { parent, aside, anchor } = buildScenario({ advisoryReadOnly: false });
      const collapsedAside: Workspace = {
        ...aside,
        id: "aside-collapsed",
        aside: asideInfo("w1", "m2", {
          advisoryReadOnly: true,
          collapsed: true,
          turnCount: 4,
          latestPreview: "Collapsed summary line",
        }),
      };
      const m2 = message("m2", {
        agentId: "a1",
        content: "Second anchor message.",
        timestamp: 200,
      });
      const m3 = message("m3", {
        agentId: "a1",
        content: "Third message ready for new aside.",
        timestamp: 250,
      });

      const { sock } = mountSocketApp(
        parent.id,
        initFrame([parent], {
          asides: [aside, collapsedAside],
          config: {
            presets,
            models,
            commands: [],
            hosts: {},
            codexAuth: {
              cliAvailable: true,
              authenticated: true,
              status: "authenticated",
              checkedAt: 1,
            },
          },
        }),
      );
      socketReceiver(sock).historyPage(parent.id, [anchor, m2, m3]);
      await document.fonts.ready;
      await nextPaint();

      const card = get(`.aside-card[data-aside-id="${aside.id}"]`);
      const collapsed = get(`.aside-collapsed[data-aside-id="${collapsedAside.id}"]`);
      const msgGutter = get("#msg-m1 .message-gutter");
      const msgBody = get("#msg-m1 .message-body");

      // 1. Dual-grid outer edges flush with main message padding (20px desktop, 10px mobile).
      expect(Math.abs(box(card).left - box(msgGutter).left)).toBeLessThanOrEqual(1);
      expect(Math.abs(box(card).right - box(msgBody).right)).toBeLessThanOrEqual(1);
      expect(Math.abs(box(collapsed).left - box(msgGutter).left)).toBeLessThanOrEqual(1);
      expect(Math.abs(box(collapsed).right - box(msgBody).right)).toBeLessThanOrEqual(1);

      if (mobile) {
        const expectedWidth = get(".messages-content").clientWidth - 20;
        expect(Math.abs(box(card).width - expectedWidth)).toBeLessThanOrEqual(1);
        expect(Math.abs(box(collapsed).width - expectedWidth)).toBeLessThanOrEqual(1);
      } else {
        // Desktop optical inner prose spine snaps to main .message-body left edge (64px).
        const asideTurnBody = get(".aside-turn-body", card);
        expect(Math.abs(box(asideTurnBody).left - box(msgBody).left)).toBeLessThanOrEqual(1);
      }

      // 2. WCAG >= 4.5 contrast across header, capability note, buttons, body, and collapsed row.
      expectLegible(get(".aside-card-label", card));
      expectLegible(get(".aside-capability", card));
      expectLegible(get(".aside-quote-bundle-btn", card));
      expectLegible(get(".aside-collapse-btn", card));
      expectLegible(get(".aside-turn-content p", card));
      expectLegible(get(".aside-collapsed-summary", collapsed));
      expectLegible(get(".aside-expand-btn", collapsed));

      // Verify advisory amber capability text contrast too (by expanding collapsedAside -> advisoryReadOnly).
      if (mobile) {
        await tapCenter(get(".aside-expand-btn", collapsed), true);
      } else {
        await page.elementLocator(get(".aside-expand-btn", collapsed)).click();
      }
      socketReceiver(sock).receive({
        type: "workspace_updated",
        workspace: {
          ...collapsedAside,
          messagesLoaded: true,
          aside: { ...collapsedAside.aside!, collapsed: false },
        },
      });
      await nextPaint();
      const advisoryCard = get(`.aside-card[data-aside-id="${collapsedAside.id}"]`);
      const advisoryCap = get(".aside-capability.advisory", advisoryCard);
      expectLegible(advisoryCap);

      // 3. Nested flatness: expanded .step-group inside .aside-card has transparent background.
      const stepHeader = get(".step-header", card);
      if (mobile) {
        await tapCenter(stepHeader, true);
      } else {
        await page.elementLocator(stepHeader).click();
      }
      await expect.poll(() => card.querySelector(".step-group.open")).not.toBeNull();
      await expect.poll(() => card.querySelector("[data-folding]")).toBeNull();
      await nextPaint();
      const stepGroup = get(".step-group.open", card);
      const eventsList = get(".events-list", card);
      expect(styleOf(stepGroup).backgroundColor).toBe("rgba(0, 0, 0, 0)");
      expect(styleOf(eventsList).backgroundColor).toBe("rgba(0, 0, 0, 0)");

      // 4. Advisor menu left-axis alignment & symmetrical Hand-off dialog.
      const advisorTrigger = get(".aside-advisor-trigger", card);
      if (mobile) {
        await tapCenter(advisorTrigger, true);
      } else {
        await page.elementLocator(advisorTrigger).click();
      }
      await nextPaint();
      const menu = get(".aside-advisor-menu", card);
      const menuItems = [...menu.querySelectorAll(".aside-advisor-menu-item")];
      expect(menuItems.length).toBe(3);
      const leftPositions = menuItems.map((item) => box(item).left);
      for (const left of leftPositions) {
        expect(Math.abs(left - leftPositions[0])).toBeLessThanOrEqual(1);
      }
      for (const item of menuItems) expectLegible(item);

      const handoffItem = menuItems[2];
      if (mobile) {
        await tapCenter(handoffItem, true);
      } else {
        await page.elementLocator(handoffItem).click();
      }
      await nextPaint();
      const dialog = get(".aside-promote-dialog");
      expectInViewport(dialog);
      expectNoHorizontalOverflow(0, document.documentElement, dialog);
      const avatarBox = box(get(".aside-promote-agent .agent-avatar", dialog));
      const mainBox = box(get(".aside-promote-agent .ap-agent-main", dialog));
      const avatarCenterY = (avatarBox.top + avatarBox.bottom) / 2;
      const mainCenterY = (mainBox.top + mainBox.bottom) / 2;
      expect(Math.abs(avatarCenterY - mainCenterY)).toBeLessThanOrEqual(2);
      expectLegible(get(".aside-promote-cost", dialog));
      await userEvent.keyboard("{Escape}");
      await nextPaint();

      // 5. Zero horizontal overflow & single-composer upward model list + touch keyboard hygiene.
      expectNoHorizontalOverflow(0, document.documentElement, get(".messages"), card, advisoryCard);
      expectHittable(get(".aside-quote-bundle-btn", card));
      expectHittable(get(".aside-collapse-btn", card));

      const msgAsideBtn = get("#msg-m3 .btn-aside");
      if (mobile) {
        const scroller = get(".messages");
        scrollTo(scroller, scroller.scrollHeight);
        await nextPaint();
        await tapCenter(msgAsideBtn, true);
      } else {
        await page.elementLocator(msgAsideBtn).hover();
        await page.elementLocator(msgAsideBtn).click();
      }
      await nextPaint();

      expect(get("#msg-m3").classList.contains("message-aside-anchored")).toBe(true);
      const popup = get(".aside-model-popup");
      const dock = get(".composer-dock.fused");
      expectInViewport(popup);
      expect(box(popup).bottom).toBeLessThanOrEqual(box(dock).top + 2);
      expectNoHorizontalOverflow(0, document.documentElement, popup, dock);

      // Touch keyboard hygiene: mobile coarse pointer must NOT focus textarea while picker is open.
      if (mobile) {
        expect(document.activeElement).not.toBe(get("textarea.chat-input"));
      }

      // Scroll affordance: >6 models triggers bounded scroll container (<= 238px) + bottom fade gradient.
      const scrollBox = get(".aside-model-scroll", popup);
      expect(scrollBox.clientHeight).toBeLessThanOrEqual(238);
      expect(scrollBox.scrollHeight).toBeGreaterThan(scrollBox.clientHeight);
      expect(get(".aside-model-fade", popup)).toBeTruthy();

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
        await tapCenter(carbonBtn, true);
      } else {
        await page.elementLocator(carbonBtn).click();
      }
      await nextPaint();

      expectHittable(get(".aside-scope-jump", dock));
      expectHittable(get(".aside-scope-chip", dock));
      expectHittable(get(".aside-scope-add", dock));
      expectHittable(get(".aside-scope-close", dock));
      expectLegible(get(".aside-scope-chip-name", dock));
      expectLegible(get(".aside-model-continues", popup));
      expectHittable(get(".aside-model-carry-dismiss", popup));

      // First Escape closes upward model list; second Escape exits draft aside scope.
      await userEvent.keyboard("{Escape}");
      await nextPaint();
      expect(document.querySelector(".aside-model-popup")).toBeNull();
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
      const allen = makeAgent("a1", { name: "Allen", model: "openai-codex/gpt-5.4" });
      const perseus = makeAgent("adv1", {
        name: "Perseus",
        model: "claude-opus-5-5",
        busy: true,
        state: "working",
        lastStreamAt: 200,
      });
      const laffey = makeAgent("adv2", {
        name: "Laffey",
        model: "claude-sonnet-5-5",
        busy: true,
        state: "working",
        lastStreamAt: 201,
      });
      const parent = workspace("w1", { name: "Reader aside", agents: [allen] });
      const history: Message[] = Array.from({ length: 16 }, (_, i) =>
        message(`m${i + 1}`, {
          agentId: "a1",
          timestamp: 100 + i,
          content: `Main message ${i + 1}\n\n${"Context detail paragraph for reading continuity. ".repeat(3)}`,
        }),
      );
      const aside = workspace("aside-1", {
        agents: [perseus, laffey],
        messagesLoaded: true,
        messages: [
          message("u1a", {
            kind: "user",
            agentId: null,
            content: "Review concurrently",
            timestamp: 500,
            aside: { fanout: "f1", index: 0, included: [] },
          }),
          message("u1b", {
            kind: "user",
            agentId: null,
            content: "Review concurrently",
            timestamp: 501,
            aside: { fanout: "f1", index: 1, included: [] },
          }),
          message("r1a", {
            agentId: "adv1",
            replyTo: "u1a",
            content: "Initial Perseus stream",
            status: "streaming",
            timestamp: 510,
          }),
          message("r1b", {
            agentId: "adv2",
            replyTo: "u1b",
            content: "Initial Laffey stream",
            status: "streaming",
            timestamp: 511,
          }),
        ],
        aside: asideInfo("w1", "m16", { turnCount: 1 }),
      });

      const { sock } = mountSocketApp(parent.id, initFrame([parent], { asides: [aside] }));
      const recv = socketReceiver(sock, aside.id);
      socketReceiver(sock).historyPage(parent.id, history);
      await document.fonts.ready;
      const scroll = get(".messages");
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
      recv.receive({
        type: "message_done",
        workspaceId: aside.id,
        messageId: "r1b",
        status: "done",
        content: "Initial Laffey stream\n\nLaffey final multi-line answer.",
      });
      recv.receive({
        type: "message_done",
        workspaceId: aside.id,
        messageId: "r1a",
        status: "done",
        content: "Initial Perseus stream\n\nPerseus final multi-line answer.",
      });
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
});
