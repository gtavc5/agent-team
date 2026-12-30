// @module-tag mixed-tier
import { act, fireEvent, within } from "@testing-library/react";
import asideEffort from "../../service/tests/corpus/aside-effort.json";
import { flushEffects } from "./helpers/appTestKit";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type AgentInfo,
  type AgentPreset,
  type AsideInfo,
  type Message,
  type ModelOption,
  type Workspace,
} from "../src/domain/client";
import { agent as makeAgent, message, workspace } from "./helpers/fixtures";
import { initFrame } from "./fakeSocket";
import { bootProjectApp, resetProjectApp, setupProjectApp } from "./helpers/projectApp";
import { advanceTime, latestSocket, openSocket, receive } from "./helpers/stateTestKit";

const preset = (name: string, color: string, model?: string): AgentPreset => ({
  name,
  avatar: `avatars/${name}.jpg`,
  color,
  ...(model ? { model } : {}),
});

const presets: AgentPreset[] = [
  preset("Perseus", "#C0C0C0", "claude-opus-5-5"),
  preset("Laffey", "#D8A0D8", "claude-sonnet-5-5"),
  preset("Shorekeeper", "#7DD3FC", "antigravity-acp/gemini-3-pro"),
  preset("Allen", "#8AB4F8", "openai-codex/gpt-5.4"),
  preset("Ayanami", "#A5B4FC"),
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
];

function makeAsideInfo(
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
    turnCount: 0,
    latestPreview: "",
    lastReplyByAdvisor: {},
    lastReplyByModel: {},
    ...overrides,
  };
}

// Shared compact fixture helpers for the aside suites below.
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

function adv(id: string, name: string, extra: Partial<AgentInfo> = {}): AgentInfo {
  return makeAgent(id, { name, ...extra });
}

function presetAgent(
  id: string,
  name: string,
  model: string,
  extra: Partial<AgentInfo> = {},
): AgentInfo {
  return adv(id, name, { avatar: `avatars/${name}.jpg`, model, ...extra });
}

function asideTestConfig(modelList: ModelOption[] = models, withCodexAuth = false) {
  const codexAuth = {
    cliAvailable: true,
    authenticated: true,
    status: "authenticated",
    checkedAt: 1,
  };
  return {
    config: { presets },
    models: modelList,
    ...(withCodexAuth ? { codexAuth } : {}),
  };
}

function asideReplyEl(app: ReturnType<typeof bootProjectApp>, id: string) {
  return app.container.querySelector<HTMLElement>(`[id="aside-msg:${id}"]`);
}

function clickButton(app: ReturnType<typeof bootProjectApp>, name: string | RegExp): void {
  fireEvent.click(app.getByRole("button", { name }));
}

function bootAnchoredAside(
  opts: {
    parentAgents?: AgentInfo[];
    agents?: AgentInfo[];
    messages?: Message[];
    asideOverrides?: Partial<AsideInfo>;
    history?: Message[];
    historyHasMore?: boolean;
    bootFields?: Record<string, unknown>;
    noAside?: boolean;
    messagesLoaded?: boolean;
    hasMore?: boolean;
  } = {},
) {
  const allen = adv("a1", "Allen");
  const parent = workspace("w1", {
    name: "fix-lock",
    agents: opts.parentAgents ?? [allen],
  });
  const aside = workspace("aside-1", {
    agents: opts.agents ?? [],
    messagesLoaded: opts.messagesLoaded ?? true,
    ...(opts.hasMore !== undefined ? { hasMore: opts.hasMore } : {}),
    messages: opts.messages ?? [],
    aside: makeAsideInfo("w1", "m1", opts.asideOverrides ?? {}),
  });
  const app = bootProjectApp([parent], [], "w1", {
    asides: opts.noAside ? [] : [aside],
    ...opts.bootFields,
  });
  if (opts.history) {
    if (opts.historyHasMore !== undefined) {
      app.history("w1", opts.history, { hasMore: opts.historyHasMore });
    } else {
      app.history("w1", opts.history);
    }
  } else {
    app.history("w1", [rMsg("m1", "a1", "Anchor", 50)]);
  }
  return { app, parent, aside, allen };
}

function asideLoads(
  sock: { frames: (...types: string[]) => Array<Record<string, unknown>> },
  asideId = "aside-1",
) {
  return sock.frames("load_messages").filter((f) => f.workspaceId === asideId);
}

type RecvFrame = (frame: unknown) => void;

function asidePageFrame(
  messages: Message[],
  opts: { before?: number | null; hasMore?: boolean; asideId?: string } = {},
) {
  return {
    type: "workspace_messages",
    workspaceId: opts.asideId ?? "aside-1",
    before: opts.before ?? null,
    hasMore: opts.hasMore ?? false,
    messages,
  };
}

function deliverAsidePage(
  recv: RecvFrame,
  messages: Message[],
  opts: { before?: number | null; hasMore?: boolean; asideId?: string } = {},
): void {
  recv(asidePageFrame(messages, opts));
}

function deliverRootPage(
  recv: RecvFrame,
  messages: Message[],
  opts: {
    before?: number | null;
    hasMore?: boolean;
    asides?: unknown[];
  } = {},
): void {
  recv({
    type: "workspace_messages",
    workspaceId: "w1",
    before: opts.before ?? null,
    hasMore: opts.hasMore ?? false,
    messages,
    ...(opts.asides ? { asides: opts.asides } : {}),
  });
}

function openReconnectSocket(
  app: ReturnType<typeof bootProjectApp>,
  parent: Workspace,
  aside: Workspace,
) {
  advanceTime(2_000);
  const next = latestSocket();
  expect(next).not.toBe(app.sock);
  act(() => openSocket(next, initFrame([parent], { asides: [aside] })));
  return next;
}

function reconnectSocket(
  app: ReturnType<typeof bootProjectApp>,
  parent: Workspace,
  aside: Workspace,
) {
  act(() => app.sock.drop());
  return openReconnectSocket(app, parent, aside);
}

function bootReconnectAside(
  opts: {
    messages?: Message[];
    turnCount?: number;
    latestPreview?: string;
    messagesLoaded?: boolean;
    hasMore?: boolean;
    history?: Message[];
    historyHasMore?: boolean;
  } = {},
) {
  return bootAnchoredAside({
    agents: [adv("adv1", "Perseus")],
    messages: opts.messages ?? [
      uMsg("u1", "Review?", 100),
      rMsg("r1", "adv1", "Perseus take", 110, { replyTo: "u1" }),
    ],
    messagesLoaded: opts.messagesLoaded ?? true,
    hasMore: opts.hasMore,
    asideOverrides: {
      turnCount: opts.turnCount ?? 2,
      latestPreview: opts.latestPreview ?? "Perseus take",
    },
    history: opts.history ?? [rMsg("m1", "a1", "Anchor", 50), rMsg("m2", "a1", "Newer root", 3000)],
    historyHasMore: opts.historyHasMore,
  });
}

describe("Message-anchored Aside", () => {
  beforeEach(() => setupProjectApp());
  afterEach(() => resetProjectApp());

  type AsideBootOpts = Parameters<typeof bootAnchoredAside>[0];
  const modelRow = (app: ReturnType<typeof bootProjectApp>, t: string) =>
    [...app.container.querySelectorAll(".aside-model-row")].find((r) => r.textContent?.includes(t));
  const ctxToggle = (app: ReturnType<typeof bootProjectApp>, t: string) =>
    modelRow(app, t)?.querySelector<HTMLButtonElement>(".aside-model-ctx-toggle") ?? null;
  const ctxLabel = (app: ReturnType<typeof bootProjectApp>, t: string) =>
    modelRow(app, t)?.querySelector(".aside-model-ctx-label")?.textContent;
  const bootDraftPicker = async (opts: AsideBootOpts = {}) => {
    const { app } = bootAnchoredAside({
      history: [rMsg("m1", "a1", "Anchor", 100)],
      bootFields: { ...asideTestConfig(models, true) },
      ...opts,
      noAside: opts.noAside ?? true,
    });
    fireEvent.click(app.container.querySelector<HTMLButtonElement>("#msg-m1 .btn-aside")!);
    await act(() => vi.dynamicImportSettled());
    return app;
  };

  it("keeps one Lead row across a Gemini pool change", async () => {
    const presetModel = "antigravity-acp/gemini-4-neon";
    const parentModel = "google-ai-ultra/gemini-4-neon";
    const lead = presetAgent("a1", "Lead", presetModel, {
      backend: "pi",
      avatar: "avatars/Laffey.jpg",
    });
    const { app } = bootAnchoredAside({
      parentAgents: [lead],
      history: [rMsg("m1", "a1", "Anchor", 100)],
      noAside: true,
      bootFields: {
        ...asideTestConfig([
          modelOpt(presetModel, "gemini 4 neon (antigravity-acp)"),
          modelOpt(parentModel, "gemini 4 neon (google-ai-ultra)"),
        ]),
        config: { presets: [preset("Laffey", lead.color, presetModel)] },
      },
    });

    clickButton(app, "Ask aside");
    await act(() => vi.dynamicImportSettled());
    clickButton(app, /gemini 4 neon.*Lead/);
    app.recv({ type: "agent_updated", workspaceId: "w1", agent: { ...lead, model: parentModel } });
    const picker = within(app.getByRole("region", { name: "Select aside models" }));
    expect(picker.getAllByRole("button", { name: /gemini 4 neon/ })).toHaveLength(1);
  });

  it(
    "inherits the parent's effort when inviting an advisor to a live Aside",
    { tags: ["fast"] },
    async () => {
      const { parent, firstReply, joined } = asideEffort.live;
      const first = presetAgent("adv", "Perseus", firstReply.model, firstReply);
      const { app } = bootAnchoredAside({
        parentAgents: [presetAgent("a1", "Allen", parent.model, parent)],
        agents: [first],
        messages: [
          uMsg("u1", "Review?", 100),
          rMsg("r1", first.id, "GPT take", 110, { replyTo: "u1", effort: firstReply.effort }),
        ],
        asideOverrides: { turnCount: 2, latestPreview: "GPT take" },
        bootFields: asideTestConfig(
          models.map((model) =>
            model.id === "gemini-4-carbon" ? { ...model, id: joined.model } : model,
          ),
        ),
      });
      clickButton(app, "Expand");
      fireEvent.click(app.container.querySelector(".aside-card-body")!);
      clickButton(app, "Add advisors");
      await act(() => vi.dynamicImportSettled());
      clickButton(app, /gemini 4 carbon/i);
      expect(app.getByLabelText("Reasoning effort for gemini 4 carbon")).toHaveProperty(
        "value",
        parent.effort,
      );
      const add = app.getByRole("button", { name: /^Add (?!advisors$)/ });
      fireEvent.click(add);
      expect(add.textContent).toBe("Adding…");
      expect(add).toHaveProperty("disabled", true);
    },
  );

  it("keeps clipboard failure on the Aside copy action while the menu is open", async () => {
    const { app } = bootReconnectAside();
    clickButton(app, "Expand");
    clickButton(app, "More actions for Perseus");
    const item = app.getByRole("menuitem", { name: "Copy" });
    // jsdom exposes neither Clipboard.writeText nor the browser fallback.
    await flushEffects(() => fireEvent.click(item));
    expect(app.getByRole("menuitem", { name: "Copy failed" })).toBe(item);
  });

  it("inherits the parent's effort in the Aside draft", { tags: ["fast"] }, async () => {
    const { parent, advisor } = asideEffort.draft;
    const app = await bootDraftPicker({
      parentAgents: [presetAgent("a1", "Allen", parent.model, parent)],
      bootFields: asideTestConfig([
        modelOpt(advisor.model, "gemini 4 hydrogen", "pi", {
          effortLevels: ["low", "medium", "high", "xhigh"],
        }),
      ]),
    });
    clickButton(app, /gemini 4 hydrogen/i);
    expect(app.getByLabelText("Reasoning effort for gemini 4 hydrogen")).toHaveProperty(
      "value",
      parent.effort,
    );
  });

  it("keeps the historical fork toggle enabled while the author is busy", async () => {
    const app = await bootDraftPicker({
      parentAgents: [
        presetAgent("a1", "Allen", "openai-codex/gpt-5.4", { backend: "pi", busy: true }),
      ],
      history: [rMsg("m1", "a1", "Anchor", 100)],
    });
    clickButton(app, /gpt 5\.4/i);
    expect(ctxToggle(app, "gpt 5.4")?.disabled).toBe(false);
    fireEvent.click(ctxToggle(app, "gpt 5.4")!);
    expect(ctxLabel(app, "gpt 5.4")).toBe("fork");
  });
  it("a forward reference to a missing aside fails visibly instead of jumping in the active workspace", () => {
    const allen = adv("a1", "Allen");
    const w1 = workspace("w1", { name: "home-room", agents: [allen] });
    const w2 = workspace("w2", { name: "away-room", agents: [allen] });
    const app = bootProjectApp([w1, w2], [], "w2");
    app.history("w1", [rMsg("m-home", "a1", "Home anchor", 50)]);
    app.history("w2", [
      rMsg("m-away", "a1", "Away message", 60),
      uMsg("m2", "Apply ghost advice", 200, {
        forwardRef: {
          messageId: "r-ghost",
          workspaceId: "aside-missing",
          asideId: "aside-missing",
          anchorMessageId: "m-home",
          fromAgent: "Ghost",
          fromAvatar: "G",
          preview: "Ghost advice",
        },
      }),
    ]);

    fireEvent.click(app.container.querySelector<HTMLButtonElement>("#msg-m2 .forward-ref")!);

    expect(document.body.textContent).toContain("That aside is no longer available.");
    expect(app.container.querySelector("#msg-m-away")).not.toBeNull();
    expect(app.container.querySelector("#msg-m-home")).toBeNull();
    expect(app.container.querySelector(".message-highlight")).toBeNull();
    expect(asideReplyEl(app, "r-ghost")).toBeNull();
  });

  it("shows and cancels a queued Aside fanout input from its shared user row", () => {
    const perseus = adv("adv1", "Perseus");
    const ayanami = adv("adv2", "Ayanami");
    const { app } = bootAnchoredAside({
      agents: [perseus, ayanami],
      messages: [
        uMsg("u1a", "Review?", 100, { aside: { fanout: "f1", index: 0, included: [] } }),
        uMsg("u1b", "Review?", 101, {
          status: "queued",
          queuedFor: "adv2",
          aside: { fanout: "f1", index: 1, included: [] },
        }),
        rMsg("r1a", "adv1", "Perseus take", 110, { replyTo: "u1a" }),
      ],
      asideOverrides: { turnCount: 2, latestPreview: "Perseus take" },
    });

    clickButton(app, "Expand");
    const rows = [...app.container.querySelectorAll<HTMLElement>(".aside-turn-user")];
    expect(rows).toHaveLength(1);
    expect(rows[0].textContent).toMatch(/queued/i);
    clickButton(app, "Remove from queue");
    expect(app.sock.frames("cancel_queued").at(-1)).toMatchObject({
      type: "cancel_queued",
      workspaceId: "aside-1",
      messageId: "u1b",
    });
  });
  it(
    "opens a collapsed anchor in live scope and keeps that expansion on reconnect",
    { tags: ["fast"] },
    () => {
      const { app, parent, aside } = bootReconnectAside({ messagesLoaded: false });
      expect(asideLoads(app.sock)).toHaveLength(0);
      clickButton(app, "Expand");
      expect(asideLoads(app.sock)).toHaveLength(1);
      clickButton(app, "Collapse");
      fireEvent.click(app.container.querySelector("#msg-m1 .btn-aside")!);
      expect(app.container.querySelector(".aside-scope-strip")).not.toBeNull();
      expect(app.getByRole("button", { name: "Collapse" })).not.toBeNull();

      const next = reconnectSocket(app, parent, aside);
      const reply = rMsg("reconnected", "adv1", "Reconnected reply", 110);
      deliverRootPage((frame) => receive(next, frame), [rMsg("m1", "a1", "Anchor", 50)], {
        asides: [asidePageFrame([reply])],
      });
      expect(app.getByText("Reconnected reply")).not.toBeNull();
      clickButton(app, "Collapse");
      expect(app.container.querySelector(".aside-scope-strip")).toBeNull();
      expect(asideReplyEl(app, reply.id)).toBeNull();
    },
  );

  it("quote jump reissues its aside load after a socket drop mid-request and lands on reconnect", () => {
    // The anchor m1 is outside the loaded root page: no AsideCard is mounted
    // to fetch the aside, so only the pending jump can re-request it.
    const { app, parent, aside } = bootReconnectAside({
      messages: [],
      messagesLoaded: false,
      hasMore: true,
      turnCount: 2,
      latestPreview: "Old take",
      historyHasMore: true,
      history: [
        uMsg("m2", "Apply the old take", 3000, {
          forwardRef: {
            messageId: "r-old",
            workspaceId: "aside-1",
            asideId: "aside-1",
            anchorMessageId: "m1",
            sources: [{ agentName: "Perseus", messageId: "r-old" }],
            fromAgent: "Perseus",
            fromAvatar: "P",
            preview: "Old take",
          },
        }),
      ],
    });
    expect(app.container.querySelector('.aside-card[data-aside-id="aside-1"]')).toBeNull();
    fireEvent.click(app.container.querySelector<HTMLButtonElement>("#msg-m2 .forward-ref")!);
    expect(asideLoads(app.sock)).toHaveLength(1);
    expect(asideReplyEl(app, "r-old")).toBeNull();

    // The socket drops after the first aside request is sent but before its
    // workspace_messages reply arrives.
    const next = reconnectSocket(app, parent, aside);
    // The jump's aside load is reissued in the new connection epoch.
    expect(asideLoads(next)).toHaveLength(1);
    expect(asideLoads(next).at(-1)).toMatchObject({
      type: "load_messages",
      workspaceId: "aside-1",
    });

    deliverAsidePage(
      (f) => receive(next, f),
      [
        uMsg("u-old", "Old question", 100),
        rMsg("r-old", "adv1", "Old take", 110, { replyTo: "u-old" }),
      ],
    );
    // The anchor is still outside the root page, so the jump pages root
    // history until the anchor row (and its card) mounts.
    expect(
      next.frames("load_messages").some((f) => f.workspaceId === "w1" && f.before === 3000),
    ).toBe(true);
    deliverRootPage((f) => receive(next, f), [rMsg("m1", "a1", "Anchor", 50)], { before: 3000 });
    const reply = asideReplyEl(app, "r-old")!;
    expect(reply).not.toBeNull();
    expect(reply.classList.contains("message-highlight")).toBe(true);
    expect(document.activeElement).toBe(reply);
    expect(asideLoads(next)).toHaveLength(1);
  });
});
