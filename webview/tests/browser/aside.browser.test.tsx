import { fireEvent } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { page } from "vitest/browser";
import type {} from "@vitest/browser-playwright";
import type { AsideInfo, Message, Workspace } from "../../src/domain/client";
import { computeAsideSummary } from "../../../shared/aside";
import { initFrame, messagePage } from "../fakeSocket";
import { cleanupSocketApp, get, mountSocketApp, socketReceiver } from "../helpers/appBrowserKit";
import { nextPaint, scrollTo, themedViewport } from "../helpers/browser";
import { agent as makeAgent, message, project, streamEvent, workspace } from "../helpers/fixtures";
import "../../src/styles.css";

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
    }),
  });
  const anchor = rMsg("m1", "a1", "Let us serialize reconnects on a per-session lock.", 50);
  return { parent, aside, anchor };
}

async function bootBrowserAside(opts: {
  parent: Workspace;
  extraWorkspaces?: Workspace[];
  asides?: Workspace[];
  history: Message[];
}) {
  const { sock } = mountSocketApp(
    opts.parent.id,
    initFrame([opts.parent, ...(opts.extraWorkspaces ?? [])], {
      ...(opts.asides ? { asides: opts.asides } : {}),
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
  it("previews an Aside once, quotes the group and jumps to the thread from the time machine", async () => {
    await themedViewport(1512, 900, "light");
    const { parent, aside, anchor } = buildScenario();
    const prompt = uMsg("prompt", "Review the lock", 40);
    aside.messages.push(rMsg("r2", "adv2", "Refresh the snapshot first.", 130, { replyTo: "u1" }));
    const summary = computeAsideSummary(aside.messages, aside.agents);
    const sock = await bootBrowserAside({
      parent,
      asides: [
        { ...aside, aside: { ...aside.aside!, ...summary }, messagesLoaded: false, messages: [] },
      ],
      history: [
        prompt,
        { ...anchor, replyTo: prompt.id },
        ...Array.from({ length: 16 }, (_, i) =>
          uMsg(
            "later-" + i,
            `Follow-up ${i}\n\n${"Longer conversation context. ".repeat(24)}`,
            60 + i,
          ),
        ),
      ],
    });
    const draft = page.getByRole("textbox");
    await draft.fill("Keep this draft");
    const rail = page.getByRole("navigation", { name: "Time machine" });
    const slider = rail.getByRole("slider", { name: "Time machine" });
    await expect.element(slider).toBeVisible();
    const box = slider.element().getBoundingClientRect();
    await slider.hover({ position: { x: box.width / 2, y: 24 } });
    const topic = rail.getByText("Check the lock ordering and read safety.");
    await expect.element(topic).toBeVisible();
    for (const name of ["You", "Perseus", "Shorekeeper"])
      await expect.element(rail.getByRole("img", { name })).toBeVisible();
    expect(rail.getByRole("button", { name: /^Quote aside reply/ }).query()).toBeNull();
    await rail.getByRole("button", { name: "Quote all aside conclusions" }).click();
    const quote = page.getByRole("region", { name: "Quoted aside conclusions" });
    await expect.element(quote.getByText(/Lock ordering looks sound/)).toBeVisible();
    await expect.element(quote.getByText(/Refresh the snapshot first/)).toBeVisible();
    await expect.element(draft).toHaveValue("Keep this draft");
    expect(sock.frames("load_messages").some((f) => f.workspaceId === aside.id)).toBe(false);
    await slider.hover({ position: { x: box.width / 2, y: 24 } });
    await topic.click();
    await expect.element(page.getByRole("button", { name: "Collapse", exact: true })).toBeVisible();
    await expect
      .poll(() => sock.frames("load_messages").some((f) => f.workspaceId === aside.id))
      .toBe(true);
  });

  it("opens an Aside request through its parent and answers the original advisor", async () => {
    await themedViewport(1280, 900, "light");
    const { parent, aside } = buildScenario();
    const other = workspace("other");
    const dialog = {
      requestId: "choose",
      method: "select" as const,
      title: "Permission needed",
      options: ["Allow", "Deny"],
      agentId: aside.agents[0].id,
      workspaceId: aside.id,
      processGeneration: 1,
      timeoutMs: 60000,
      createdAt: Date.now(),
      expiresAt: Date.now() + 60000,
    };
    const { sock } = mountSocketApp(
      other.id,
      initFrame([other, parent], {
        asides: [aside],
        pendingDialogs: [dialog],
      }),
    );
    const needs = page.getByRole("button", { name: "Needs you", exact: true });
    expect(needs.query()).not.toBeNull();
    await needs.click();
    await page.getByRole("region", { name: "Needs you" }).getByText(parent.name).click();
    await page
      .getByRole("dialog", { name: dialog.title })
      .getByRole("button", { name: "Allow" })
      .click();
    expect(sock.frames("ui_dialog_response")).toMatchObject([
      {
        workspaceId: aside.id,
        agentId: dialog.agentId,
        requestId: dialog.requestId,
        value: "Allow",
      },
    ]);
  });

  it("shows active Aside advisors on the parent row and keeps one portrait for a shared agent", async () => {
    await themedViewport(1280, 900, "light");
    const { parent, aside, anchor } = buildScenario();
    const [allen] = parent.agents;
    const [perseus, idle] = aside.agents;
    const sock = await bootBrowserAside({
      parent: {
        ...parent,
        agents: [
          { ...allen, id: "namesake", model: "claude-sonnet-5-5", isDefault: false },
          { ...allen, busy: true },
        ],
      },
      asides: [
        {
          ...aside,
          agents: [{ ...allen, id: "guest", busy: true }, { ...perseus, busy: true }, idle],
        },
      ],
      history: [anchor],
    });
    const trigger = page.getByRole("button", { name: `Agents in ${parent.name}` });
    const portraits = () => Array.from(trigger.element().querySelectorAll("img"), (img) => img.alt);
    expect(portraits()).toEqual(["Allen", "Allen", "Perseus"]);
    await trigger.click();
    const details = page.getByRole("region", { name: `Agents in ${parent.name}` });
    await expect.element(details).toBeVisible();
    expect(details.element().textContent?.match(/\bAside\b/g)).toHaveLength(2);
    expect(details.getByRole("img", { name: "Working" }).all()).toHaveLength(2);
    socketReceiver(sock).receive({
      type: "workspace_updated",
      workspace: { ...aside, queued: true },
    });
    expect(portraits()).toEqual(["Allen", "Allen"]);
    expect(details.element().textContent).not.toContain("Aside");
  });

  it("peeks at an active Aside in another project and returns to the original draft", async () => {
    await themedViewport(1280, 800, "light");
    const { parent, aside, anchor } = buildScenario();
    const home = project("home");
    const other = project("other", { name: "Other team", leadWorkspaceId: parent.id });
    const lead = workspace("lead", {
      projectLink: { projectId: home.id, role: "lead" },
      agents: [adv("home-agent", "Laffey")],
    });
    parent.projectLink = { projectId: other.id, role: "lead" };
    aside.agents[0].busy = true;
    const { sock } = mountSocketApp(
      lead.id,
      initFrame([lead, parent], {
        projects: [home, other],
        asides: [{ ...aside, messages: [], messagesLoaded: false }],
      }),
    );
    const receive = socketReceiver(sock);
    receive.historyPage(lead.id, []);
    const input = page.getByRole("textbox");
    await input.fill("Draft for home");
    const name = `Agents in ${other.name}`;
    await page.getByRole("button", { name }).click();
    await page.getByRole("region", { name }).getByRole("button", { name: /Aside/ }).click();
    const live = rMsg("live", aside.agents[0].id, "Checking the reconnect path.", 200, {
      status: "streaming",
    });
    const history = [
      ...aside.messages,
      ...Array.from({ length: 18 }, (_, i) => uMsg("older-" + i, "Earlier question " + i, 130 + i)),
      live,
    ];
    const root = messagePage(parent.id, [anchor]);
    root.asides = [messagePage(aside.id, history)];
    receive.receive(root);
    await expect.element(page.getByText(live.content)).toBeVisible();
    await expect.poll(() => document.activeElement?.id).toBe("aside-msg:" + live.id);
    await page.getByRole("button", { name: "Back to Project" }).click();
    await expect.element(input).toHaveValue("Draft for home");
  });

  it("remembers an expanded Aside through virtualization and workspace switches without keeping tool folds", async () => {
    await themedViewport(1280, 640, "light");
    const { parent, aside, anchor } = buildScenario();
    const away = workspace("away", { name: "Away room", agents: parent.agents });
    aside.agents[0].busy = true;
    const sock = await bootBrowserAside({
      parent,
      extraWorkspaces: [away],
      asides: [{ ...aside, messages: [], messagesLoaded: false }],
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
    const input = page.getByRole("textbox");
    await input.fill("Keep this in main");
    await expect.poll(asideRow).toBeNull();
    const name = `Agents in ${parent.name}`;
    await page.getByRole("button", { name }).click();
    const detail = page.getByRole("region", { name }).getByRole("button", {
      name: /Aside.*(Anchor message content|Check the lock ordering)/,
    });
    await expect.element(detail).toBeVisible();
    await detail.click();
    await expect
      .poll(() => sock.frames("load_messages").filter((f) => f.workspaceId === aside.id))
      .toHaveLength(1);
    socketReceiver(sock).historyPage(aside.id, aside.messages);
    await expect
      .poll(() => {
        const reply = asideRow()?.querySelector('[id="aside-msg:r1"]')?.getBoundingClientRect();
        const host = scroller.getBoundingClientRect();
        return reply && reply.top < host.bottom && reply.bottom > host.top;
      })
      .toBe(true);
    await expect.element(input).toHaveValue("Keep this in main");
    expect(document.querySelector(".aside-scope-strip")).toBeNull();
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

  it("offers a single forkable author when the active Pi model is listed in two pools", async () => {
    const { parent, anchor } = buildScenario();
    const model = "google-ai-ultra/gemini-4-neon";
    parent.agents[0] = { ...parent.agents[0], backend: "pi", busy: true, model };
    const alternate = "antigravity-acp/gemini-4-neon";
    const { sock } = mountSocketApp(
      parent.id,
      initFrame([parent], {
        config: {
          presets: [
            { name: "Allen", avatar: "avatars/Allen.jpg", color: "#8AB4F8", model: alternate },
          ],
        },
        models: [model, alternate].map((id) => ({
          id,
          label: "gemini 4 neon",
          backend: "pi" as const,
        })),
      }),
    );
    socketReceiver(sock).historyPage(parent.id, [anchor]);
    await nextPaint();
    fireEvent.click(get("#msg-m1 .btn-aside"));
    const choices = page.getByRole("button", { name: /gemini 4 neon/ });
    expect(choices.all()).toHaveLength(1);
    await choices.click();
    await page.getByRole("button", { name: /fork/i }).click();
    await expect.element(page.getByText("fork", { exact: true })).toBeVisible();
  });
});
