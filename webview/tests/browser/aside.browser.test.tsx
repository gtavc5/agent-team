import { fireEvent } from "@testing-library/react";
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
import { cleanupSocketApp, get, mountSocketApp, socketReceiver } from "../helpers/appBrowserKit";
import { nextPaint, scrollGap, scrollTo, themedViewport } from "../helpers/browser";
import { agent as makeAgent, message, streamEvent, workspace } from "../helpers/fixtures";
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

function adv(id: string, name: string, extra: Partial<ReturnType<typeof makeAgent>> = {}) {
  return makeAgent(id, { name, ...extra });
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

function browserAsideConfig(withCodexAuth = false) {
  return {
    presets,
    models,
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

async function expandAside(id = "aside-1"): Promise<void> {
  fireEvent.click(get(`[data-aside-id="${id}"] .aside-expand-btn`));
  await nextPaint();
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
      ...(opts.config
        ? {
            config: { presets: opts.config.presets },
            models: opts.config.models,
            codexAuth: opts.config.codexAuth,
          }
        : {}),
    }),
  );
  socketReceiver(sock).historyPage(opts.parent.id, opts.history);
  await nextPaint();
  return sock;
}

afterEach(() => {
  cleanupSocketApp();
});

describe("Aside in the browser", () => {
  it("keeps following new output after toggling an Aside that fits without scrolling", async () => {
    await themedViewport(1280, 900, "light");
    const { parent, aside, anchor } = buildScenario();
    const tail = rMsg("tail", "a1", "Working", 200, { status: "streaming" });
    const sock = await bootBrowserAside({ parent, asides: [aside], history: [anchor, tail] });
    const host = get(".messages");
    await expandAside();
    expect(host.scrollHeight).toBe(host.clientHeight);
    fireEvent.click(get(".aside-collapse-btn"));
    await expect.poll(() => document.querySelector(".aside-card-body")).toBeNull();
    socketReceiver(sock, parent.id).streamText(tail.id, "\n\nNew paragraph.".repeat(40), parent.id);
    await nextPaint();
    expect(host.scrollHeight).toBeGreaterThan(host.clientHeight);
    expect(scrollGap(host)).toBeLessThanOrEqual(1);
  });

  it("handles collapsed Aside quoting, advisor menu actions, model selection and Escape unwinding", async () => {
    await themedViewport(1280, 800, "light");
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

    await expandAside(aside.id);
    const card = get(`.aside-card[data-aside-id="${aside.id}"]`);
    const collapsed = get(`.aside-collapsed[data-aside-id="${collapsedAside.id}"]`);
    const collapsedQuoteBtn = get(".aside-quote-bundle-btn", collapsed);
    const collapsedExpandBtn = get(".aside-expand-btn", collapsed);
    await expect
      .element(page.elementLocator(get(".aside-quote-bundle-btn", card)))
      .toHaveAccessibleName("Quote aside conclusion");
    await expect
      .element(page.elementLocator(collapsedQuoteBtn))
      .toHaveAccessibleName("Quote all aside conclusions");

    fireEvent.click(collapsedQuoteBtn);
    expect(
      document.querySelector(`.aside-collapsed[data-aside-id="${collapsedAside.id}"]`),
    ).not.toBeNull();
    expect(document.querySelectorAll(".quote-bundle-chip")).toHaveLength(2);
    fireEvent.click(get(".quote-bar-close"));

    fireEvent.click(collapsedExpandBtn);
    expect(
      document.querySelector(`.aside-card[data-aside-id="${collapsedAside.id}"]`),
    ).not.toBeNull();

    fireEvent.click(get(".aside-advisor-trigger", card));
    const menu = get(".aside-advisor-menu", card);
    expect(
      [...menu.querySelectorAll(".aside-advisor-menu-item")].map((i) => i.textContent),
    ).toEqual(["Quote this reply", "Copy"]);

    fireEvent.click(get("#msg-m3 .btn-aside"));
    const popup = get(".aside-model-popup");
    const carbonBtn = [...popup.querySelectorAll(".aside-model-btn")].find((btn) =>
      btn.textContent?.includes("gemini 4 carbon"),
    )!;
    fireEvent.click(carbonBtn);
    expect(get(".aside-scope-chip-name")).not.toBeNull();
    expect(get(".aside-model-continues", popup)).not.toBeNull();
    expect(get(".aside-model-carry-dismiss", popup)).not.toBeNull();

    await userEvent.keyboard("{Escape}");
    await nextPaint();
    expect(page.getByRole("region", { name: "Select aside models" }).query()).toBeNull();
    expect(document.querySelector(".aside-scope-strip")).not.toBeNull();
    await userEvent.keyboard("{Escape}");
    await nextPaint();
    expect(document.querySelector(".aside-scope-strip")).toBeNull();
  });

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
    await expandAside(aside.id);
    fireEvent.click(toolFold());
    expect(toolFold().getAttribute("aria-expanded")).toBe("true");

    get("textarea.chat-input").focus();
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

  it("quote jump highlights and focuses the aside reply past a long anchor message", async () => {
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

    fireEvent.click(get("#msg-m2 .forward-ref"));
    await expect
      .poll(() =>
        document.querySelector('[id="aside-msg:r1"]')?.classList.contains("message-highlight"),
      )
      .toBe(true);

    const reply = get('[id="aside-msg:r1"]');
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
      dMsg("d1", 100, {
        kind: "parallel",
        advisorNames: ["Perseus", "Laffey"],
        advisorIds: ["adv1", "adv2"],
      }),
      uMsg("u1a", "Review?", 110, { aside: { fanout: "f1", index: 0, included: [] } }),
      uMsg("u1b", "Review?", 111, { aside: { fanout: "f1", index: 1, included: [] } }),
      rMsg("r1b", "adv2", "Laffey take", 120, { replyTo: "u1b" }),
      rMsg("r1a", "adv1", "Perseus take", 130, { replyTo: "u1a" }),
    ];
    const summary = asideInfo("w1", "m1", { turnCount: 3, latestPreview: "Perseus take" });
    const capture = async () => {
      const collapsedSummary = get(".aside-collapsed-summary").textContent;
      await expandAside();
      const card = () => get('.aside-card[data-aside-id="aside-1"]');
      await expect
        .poll(() =>
          [...card().querySelectorAll(".aside-advisor-trigger")].map((el) => el.textContent),
        )
        .toEqual(["Perseus", "Laffey"]);
      const personas = [...card().querySelectorAll(".aside-advisor-trigger")].map(
        (el) => el.textContent,
      );
      const transcript = card().textContent;
      expect(transcript).toContain("Perseus & Laffey · blind parallel");
      expect(transcript).toMatch(/Review\?[\s\S]*Perseus take[\s\S]*Laffey take/);
      return { personas, collapsedSummary, transcript };
    };

    const snapWorkspace = () =>
      workspace("aside-1", {
        agents: [perseus, laffey],
        messagesLoaded: true,
        messages: asideMessages,
        aside: summary,
      });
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
    await nextPaint();
    const liveView = await capture();
    cleanupSocketApp();

    const freshAside = snapWorkspace();
    await bootBrowserAside({ parent, asides: [freshAside], history: [anchor] });
    const freshView = await capture();

    expect(liveView.personas).toEqual(["Perseus", "Laffey"]);
    expect(liveView.collapsedSummary).toContain("3 turns");
    expect(freshView).toEqual(liveView);
  });

  it("keeps bundle quote chips, joined effort and advisor cap working", async () => {
    await themedViewport(1280, 800, "dark");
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
    await expandAside();
    const card = get('.aside-card[data-aside-id="aside-1"]');

    fireEvent.click(get(".aside-quote-bundle-btn", card));
    const chips = [...document.querySelectorAll(".quote-bundle-chip")];
    expect(chips).toHaveLength(3);
    const jumpBtn = get<HTMLButtonElement>(".quote-bundle-chip-jump", chips[0]);
    const removeBtn = get<HTMLButtonElement>(".quote-bundle-chip-remove", chips[0]);
    jumpBtn.focus();
    expect(document.activeElement).toBe(jumpBtn);
    await userEvent.tab();
    await expect.poll(() => document.activeElement).toBe(removeBtn);
    fireEvent.click(jumpBtn);
    await expect
      .poll(() => get('[id="aside-msg:r1"]').classList.contains("message-highlight"))
      .toBe(true);
    expect(document.querySelectorAll(".quote-bundle-chip")).toHaveLength(3);
    fireEvent.click(removeBtn);
    expect(document.querySelectorAll(".quote-bundle-chip")).toHaveLength(2);

    fireEvent.click(get(".aside-card-body", card));
    fireEvent.click(get(".aside-scope-add"));
    const popup = get(".aside-model-popup");
    const effort = get<HTMLSelectElement>("select.aside-model-effort", popup);
    expect(effort.disabled).toBe(false);
    expect(get(".aside-model-limit", popup)).not.toBeNull();
    const nitrogenBtn = [...popup.querySelectorAll<HTMLButtonElement>(".aside-model-btn")].find(
      (btn) => btn.textContent?.includes("gemini 4 nitrogen"),
    )!;
    expect(nitrogenBtn.disabled).toBe(true);
    await userEvent.keyboard("{Escape}");
    await nextPaint();
    expect(page.getByRole("region", { name: "Select aside models" }).query()).toBeNull();
  });

  it("toggles draft fork mode, handles cleared context, and stages live invites before sending", async () => {
    await themedViewport(1280, 800, "light");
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
    const draftSocket = await bootBrowserAside({
      parent,
      config,
      history: [anchor],
    });
    const rowWith = (root: Element, text: string) =>
      [...root.querySelectorAll(".aside-model-row")].find((r) => r.textContent?.includes(text))!;

    fireEvent.click(get("#msg-m1 .btn-aside"));
    let popup = get(".aside-model-popup");
    expect(
      [...popup.querySelectorAll(".aside-model-btn")].filter((btn) =>
        btn.textContent?.includes("gemini 4 neon"),
      ),
    ).toHaveLength(1);
    let parentRow = rowWith(popup, "gemini 4 neon");
    expect(parentRow.textContent).toContain("(fresh)");
    fireEvent.click(get(".aside-model-btn", parentRow));
    await expect
      .poll(() => parentRow.querySelector(".aside-model-ctx-label")?.textContent)
      .toBe("fresh");
    const draftToggle = get(".aside-model-ctx-toggle", parentRow);
    fireEvent.click(draftToggle);
    await expect
      .poll(() => parentRow.querySelector(".aside-model-ctx-label")?.textContent)
      .toBe("fork");
    fireEvent.click(draftToggle);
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
    cleanupSocketApp();

    const sock = await bootBrowserAside({
      parent,
      asides: [aside],
      config,
      history: [anchor],
    });
    await expandAside();
    const card = get('.aside-card[data-aside-id="aside-1"]');
    fireEvent.click(get(".aside-card-body", card));
    fireEvent.click(get(".aside-scope-add"));
    popup = get(".aside-model-popup");
    expect(sock.frames("aside_invite")).toEqual([]);
    parentRow = rowWith(popup, "gemini 4 neon");
    fireEvent.click(get(".aside-model-btn", parentRow));
    await expect
      .poll(() => popup.querySelector(".aside-model-confirm-add")?.textContent)
      .toBe("Add Allen");
    expect(sock.frames("aside_invite")).toEqual([]);
    const footer = get(".aside-model-confirm", popup);
    expect(get(".aside-model-confirm-note", footer).textContent).toBe(
      "Can't be removed once added",
    );
    fireEvent.click(get(".aside-model-ctx-toggle", parentRow));
    await expect
      .poll(() => parentRow.querySelector(".aside-model-ctx-label")?.textContent)
      .toBe("fork");

    fireEvent.click(get(".aside-model-confirm-cancel", footer));
    await expect.poll(() => document.querySelector(".aside-model-confirm")).toBeNull();
    expect(sock.frames("aside_invite")).toEqual([]);

    popup = get(".aside-model-popup");
    parentRow = rowWith(popup, "gemini 4 neon");
    fireEvent.click(get(".aside-model-btn", parentRow));
    await expect.poll(() => popup.querySelector(".aside-model-confirm-add")).not.toBeNull();
    fireEvent.click(get(".aside-model-ctx-toggle", parentRow));
    await expect
      .poll(() => parentRow.querySelector(".aside-model-ctx-label")?.textContent)
      .toBe("fork");
    fireEvent.click(get(".aside-model-confirm-add", popup));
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
  });

  it("jumps to main and Aside sources from the scoped quote bar", async () => {
    await themedViewport(1280, 800, "dark");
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

    await expandAside(aside.id);
    fireEvent.click(get('[id="aside-msg:u1"] .forward-ref'));
    await expect.poll(() => get("#msg-m2").classList.contains("message-highlight")).toBe(true);

    fireEvent.click(get('[id="aside-msg:u2"] .forward-ref'));
    await expect
      .poll(() => get('[id="aside-msg:r1"]').classList.contains("message-highlight"))
      .toBe(true);

    const card = get('.aside-card[data-aside-id="aside-q"]');
    fireEvent.click(get(".aside-card-body", card));
    expect(document.querySelector(".aside-scope-strip")).not.toBeNull();

    fireEvent.click(get("#msg-m2 .btn-quote"));
    expect(document.querySelector(".aside-scope-strip")).not.toBeNull();
    expect(document.querySelector(".quote-bar-bundle")).toBeNull();
    const mainQuoteBar = get(".quote-bar");
    fireEvent.click(get(".quote-bar-content", mainQuoteBar));
    await expect.poll(() => get("#msg-m2").classList.contains("message-highlight")).toBe(true);
    fireEvent.click(get(".quote-bar-close", mainQuoteBar));
    expect(get(".input-area").querySelector(".quote-bar")).toBeNull();

    fireEvent.click(get('[id="aside-msg:r1"] .btn-quote'));
    expect(document.querySelector(".aside-scope-strip")).not.toBeNull();
    expect(document.querySelector(".quote-bar-bundle")).toBeNull();
    const asideQuoteBar = get(".quote-bar");
    fireEvent.click(get(".quote-bar-content", asideQuoteBar));
    await expect
      .poll(() => get('[id="aside-msg:r1"]').classList.contains("message-highlight"))
      .toBe(true);
  });
});
