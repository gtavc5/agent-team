// @module-tag mixed-tier
import { act, fireEvent, within } from "@testing-library/react";
import asideEffort from "../../service/tests/corpus/aside-effort.json";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TelemetryBatch } from "../../shared/telemetry";
import {
  type AgentInfo,
  type AgentPreset,
  type AsideInfo,
  type Message,
  type ModelOption,
  type Project,
  type Workspace,
} from "../src/domain/client";
import { agent as makeAgent, message, project, workspace } from "./helpers/fixtures";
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
    presets,
    models: modelList,
    commands: [],
    hosts: {},
    ...(withCodexAuth ? { codexAuth } : {}),
  };
}

function dMsg(id: string, timestamp: number, asideDivider: NonNullable<Message["asideDivider"]>) {
  return message(id, { kind: "system", agentId: null, timestamp, asideDivider });
}

function cardAuthors(root: ParentNode) {
  return [
    ...root.querySelectorAll(".aside-card .aside-turn-author, .aside-card .aside-advisor-trigger"),
  ].map((el) => el.textContent);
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
    parentFields?: Partial<Workspace>;
    agents?: AgentInfo[];
    messages?: Message[];
    asideOverrides?: Partial<AsideInfo>;
    history?: Message[];
    historyHasMore?: boolean;
    projects?: Project[];
    bootFields?: Record<string, unknown>;
    extraWorkspaces?: Workspace[];
    noAside?: boolean;
    extraAsides?: Workspace[];
    asideId?: string;
    anchorId?: string;
    messagesLoaded?: boolean;
    hasMore?: boolean;
    archivedAt?: number;
  } = {},
) {
  const allen = adv("a1", "Allen");
  const parent = workspace("w1", {
    name: "fix-lock",
    agents: opts.parentAgents ?? [allen],
    ...opts.parentFields,
  });
  const aside = workspace(opts.asideId ?? "aside-1", {
    agents: opts.agents ?? [],
    messagesLoaded: opts.messagesLoaded ?? true,
    ...(opts.hasMore !== undefined ? { hasMore: opts.hasMore } : {}),
    ...(opts.archivedAt !== undefined ? { archivedAt: opts.archivedAt } : {}),
    messages: opts.messages ?? [],
    aside: makeAsideInfo("w1", opts.anchorId ?? "m1", opts.asideOverrides ?? {}),
  });
  const app = bootProjectApp([parent, ...(opts.extraWorkspaces ?? [])], opts.projects ?? [], "w1", {
    asides: opts.noAside ? [] : [aside, ...(opts.extraAsides ?? [])],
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

  it("allows handoff after the advisor settles and warns about a second writer", async () => {
    const allen = adv("a1", "Allen", { state: "working", busy: true });
    const perseus = adv("adv1", "Perseus", {
      model: "claude-opus-5-5",
      color: "#C0C0C0",
      context: { tokens: 42_000, window: 1_000_000 },
    });
    const { app, aside: asideStreaming } = bootAnchoredAside({
      parentAgents: [allen],
      parentFields: { name: "fix/ws-reconnect-lock" },
      agents: [{ ...perseus, busy: true, state: "working", lastStreamAt: 200 }],
      messages: [
        uMsg("u1", "Inspect lock", 100),
        rMsg("r1", "adv1", "Partial...", 110, { replyTo: "u1", status: "streaming" }),
      ],
      asideOverrides: { turnCount: 1, latestPreview: "Partial..." },
    });

    clickButton(app, "Expand");
    // While Perseus is streaming, advisor menu disables "Hand off to Perseus…".
    clickButton(app, "Perseus");
    const promoteDisabled = app.getByRole("menuitem", {
      name: "Hand off to Perseus…",
    }) as HTMLButtonElement;
    expect(promoteDisabled.disabled).toBe(true);
    fireEvent.keyDown(document, { key: "Escape" });

    clickButton(app, "Stop Perseus");
    expect(app.sock.frames("interrupt")).toMatchObject([
      { workspaceId: "aside-1", agentId: "adv1" },
    ]);

    app.recv({
      type: "message_done",
      workspaceId: "aside-1",
      messageId: "r1",
      status: "done",
      content: "Final recommendation",
    });
    app.recv({ type: "agent_idle", workspaceId: "aside-1", agentId: "adv1" });
    app.recv({ type: "agent_state", workspaceId: "aside-1", agentId: "adv1", state: "idle" });
    const finalAside = (agents: typeof asideStreaming.agents, aside: AsideInfo) => ({
      ...asideStreaming,
      agents,
      messages: [
        asideStreaming.messages[0],
        rMsg("r1", "adv1", "Final recommendation", 110, { replyTo: "u1" }),
      ],
      aside,
    });
    // The server broadcasts the authoritative summary on aside idle.
    app.recv({
      type: "workspace_updated",
      workspace: finalAside(
        asideStreaming.agents.map((a) => ({
          ...a,
          busy: false,
          state: "idle" as const,
          lastStreamAt: undefined,
        })),
        makeAsideInfo("w1", "m1", { turnCount: 2, latestPreview: "Final recommendation" }),
      ),
    });

    clickButton(app, "More actions for Perseus");
    const promoteEnabled = app.getByRole("menuitem", {
      name: "Hand off to Perseus…",
    }) as HTMLButtonElement;
    expect(promoteEnabled.disabled).toBe(false);
    fireEvent.click(promoteEnabled);

    const dialog = app.getByRole("dialog");
    expect(dialog.textContent).toContain("Hand off to Perseus");
    expect(dialog.textContent).toContain(
      "Joins fix/ws-reconnect-lock with write access in the same worktree, carrying this aside's 2 turns. The aside stays read-only.",
    );
    expect(dialog.textContent).toContain("Allen is editing — this adds a second writer.");

    clickButton(app, "Hand off");
    const promoteReq = app.sock.frames("aside_promote").at(-1)!;
    expect(promoteReq).toEqual({
      type: "aside_promote",
      asideId: "aside-1",
      agentId: "adv1",
      requestId: promoteReq.requestId,
    });

    await act(async () => {
      receive(app.sock, {
        type: "aside_result",
        requestId: promoteReq.requestId,
        ok: true,
        asideId: "aside-1",
        newAgentId: "a2",
        newAgentName: "Perseus",
      });
      receive(app.sock, {
        type: "workspace_updated",
        workspace: finalAside(
          [perseus],
          makeAsideInfo("w1", "m1", {
            turnCount: 2,
            latestPreview: "Final recommendation",
            promoted: {
              agentId: "a2",
              agentName: "Perseus",
              agentAvatar: "avatars/Perseus.jpg",
              agentColor: "#C0C0C0",
              promotedAt: 300,
            },
          }),
        ),
      });
      await Promise.resolve();
    });

    expect(app.getByRole("button", { name: "Collapse" })).not.toBeNull();
    expect(app.getByText("· Handed off to Perseus")).not.toBeNull();
  });
  it("renders identical aside card and dividers across live frames vs fresh init + workspace_messages snapshot", () => {
    const allen = adv("a1", "Allen");
    const perseus = adv("adv1", "Perseus");
    const laffey = adv("adv2", "Laffey");
    const parent = workspace("w1", { name: "fix-lock", agents: [allen] });
    const anchor = rMsg("m1", "a1", "Anchor", 50);

    // Live session A
    const liveApp = bootProjectApp([parent], [], "w1");
    liveApp.history("w1", [anchor]);
    const initialAside = workspace("aside-1", {
      agents: [perseus, laffey],
      aside: makeAsideInfo("w1", "m1"),
    });
    const dividerMsg = dMsg("d1", 100, {
      kind: "parallel",
      advisorNames: ["Perseus", "Laffey"],
      advisorIds: ["adv1", "adv2"],
    });
    const u1a = uMsg("u1a", "Review", 110, { aside: { fanout: "f1", index: 0, included: [] } });
    const u1b = uMsg("u1b", "Review", 111, { aside: { fanout: "f1", index: 1, included: [] } });
    const r1a = rMsg("r1a", "adv1", "", 120, { replyTo: "u1a", status: "streaming" });
    const r1b = rMsg("r1b", "adv2", "", 121, { replyTo: "u1b", status: "streaming" });
    liveApp.recv({ type: "aside_created", aside: initialAside });
    liveApp.recv({ type: "new_message", workspaceId: "aside-1", message: dividerMsg });
    liveApp.recv({ type: "new_message", workspaceId: "aside-1", message: u1a });
    liveApp.recv({ type: "new_message", workspaceId: "aside-1", message: u1b });
    liveApp.recv({ type: "new_message", workspaceId: "aside-1", message: r1b });
    liveApp.recv({ type: "new_message", workspaceId: "aside-1", message: r1a });
    const streamTurn = (messageId: string, content: string) =>
      liveApp.recv({
        type: "stream_event",
        workspaceId: "aside-1",
        messageId,
        event: { kind: "text_delta", content },
      });
    const doneTurn = (messageId: string, content: string) =>
      liveApp.recv({
        type: "message_done",
        workspaceId: "aside-1",
        messageId,
        status: "done",
        content,
      });
    streamTurn("r1a", "Perseus answer");
    streamTurn("r1b", "Laffey answer");
    doneTurn("r1b", "Laffey answer");
    doneTurn("r1a", "Perseus answer");

    clickButton(liveApp, "Expand");
    const liveCardText = liveApp.container.querySelector(".aside-card")?.textContent;
    const liveAuthors = cardAuthors(liveApp.container);

    resetProjectApp();
    setupProjectApp();

    // Fresh reconnect session B via init + workspace_messages.asides
    const snapshotAside = {
      ...initialAside,
      aside: makeAsideInfo("w1", "m1", { turnCount: 3, latestPreview: "Perseus answer" }),
    };
    const snapApp = bootProjectApp([parent], [], "w1", { asides: [snapshotAside] });
    deliverRootPage(snapApp.recv, [anchor], {
      asides: [
        asidePageFrame([
          dividerMsg,
          u1a,
          u1b,
          { ...r1b, status: "done", content: "Laffey answer" },
          { ...r1a, status: "done", content: "Perseus answer" },
        ]),
      ],
    });

    expect(asideReplyEl(snapApp, "r1a")).toBeNull();
    clickButton(snapApp, "Expand");
    const snapCardText = snapApp.container.querySelector(".aside-card")?.textContent;
    const snapAuthors = cardAuthors(snapApp.container);

    expect(snapAuthors).toEqual(["You", "Perseus", "Laffey"]);
    expect(snapAuthors).toEqual(liveAuthors);
    expect(snapCardText).toBe(liveCardText);
  });

  it(
    "joined picker rows edit effort via set_effort, invite selects the new chip, and turn headers show model effort",
    { tags: ["fast"] },
    async () => {
      // Cache projections preserve model, effort and join order, not dropdown clicks.
      const actions: string[] = [];
      vi.spyOn(globalThis, "fetch").mockImplementation((url, init) => {
        if (url === "api/telemetry") {
          const batch = JSON.parse(init!.body as string) as TelemetryBatch;
          actions.push(...batch.events.map(({ action }) => action));
        }
        return Promise.resolve(new Response(null, { status: 204 }));
      });
      const { parent, firstReply, joined, replyEffort } = asideEffort.live;
      const first = presetAgent("adv", "Perseus", firstReply.model, firstReply);
      const catalog = models.map((m) =>
        m.id === "gemini-4-carbon" ? { ...m, id: joined.model } : m,
      );
      const { app, aside } = bootAnchoredAside({
        parentAgents: [presetAgent("a1", "Allen", parent.model, parent)],
        agents: [first],
        messages: [
          uMsg("u1", "Review?", 100),
          rMsg("r1", first.id, "GPT take", 110, { replyTo: "u1" }),
        ],
        asideOverrides: { turnCount: 2, latestPreview: "GPT take" },
        bootFields: { config: { ...asideTestConfig(catalog), telemetryEnabled: true } },
      });

      clickButton(app, "Expand");
      // Subtle model · effort next to the advisor name in the turn header.
      expect(app.container.querySelector(".aside-card")?.textContent).toContain(
        `· ${firstReply.effort}`,
      );

      fireEvent.click(app.container.querySelector(".aside-card-body")!);
      clickButton(app, "Add or remove models");
      const popup = app.container.querySelector(".aside-model-popup")!;
      expect(popup).not.toBeNull();

      vi.stubGlobal("matchMedia", () => ({ matches: false }));
      // Carbon originally replied at medium without an explicit level. Now
      // it inherits high, but the user can still select medium before joining.
      clickButton(app, /gemini 4 carbon/i);
      const carbonEffort = () => app.getByLabelText("Reasoning effort for gemini 4 carbon");
      expect(carbonEffort()).toHaveProperty("value", parent.effort);
      advanceTime(5000);
      expect(actions).not.toContain("aside.effort_override");
      fireEvent.change(carbonEffort(), { target: { value: replyEffort } });
      expect(app.sock.frames("aside_invite")).toEqual([]);
      const confirmAdd = popup.querySelector<HTMLButtonElement>(".aside-model-confirm-add")!;
      expect(confirmAdd.textContent).toMatch(/^Add \S+$/);
      fireEvent.click(confirmAdd);
      const inviteFrame = app.sock.frames("aside_invite").at(-1)!;
      expect(inviteFrame).toMatchObject({
        asideId: "aside-1",
        advisor: { model: joined.model, effort: replyEffort },
      });
      // After routing to the other pool, the same joined row stays editable.
      const invited = presetAgent("adv-new", "Allen", parent.model, { effort: replyEffort });
      await act(async () => {
        receive(app.sock, {
          type: "aside_result",
          requestId: inviteFrame.requestId,
          ok: true,
          asideId: "aside-1",
          newAgentId: "adv-new",
          newAgentName: invited.name,
        });
        app.recv({
          type: "workspace_updated",
          workspace: { ...aside, agents: [first, invited] },
        });
        await Promise.resolve();
      });
      const pressed = app.container.querySelector('.aside-scope-chip[aria-pressed="true"]');
      expect(pressed?.textContent).toContain("gemini 4 carbon");
      fireEvent.change(carbonEffort(), { target: { value: parent.effort } });
      expect(app.sock.frames("set_effort").at(-1)).toMatchObject({
        workspaceId: aside.id,
        agentId: invited.id,
        effort: parent.effort,
      });
      advanceTime(5000);
      expect(
        actions.filter((action) => action.startsWith("aside.") || action === "agent.effort"),
      ).toEqual(["aside.effort_override", "aside.invite", "agent.effort"]);
    },
  );
  type App = ReturnType<typeof bootProjectApp>;
  type AsideBootOpts = Parameters<typeof bootAnchoredAside>[0];
  const q = (app: App, sel: string) => app.container.querySelector(sel);
  const modelRow = (app: App, t: string) =>
    [...app.container.querySelectorAll(".aside-model-row")].find((r) => r.textContent?.includes(t));
  const ctxToggle = (app: App, t: string) =>
    modelRow(app, t)?.querySelector<HTMLButtonElement>(".aside-model-ctx-toggle") ?? null;
  const ctxLabel = (app: App, t: string) =>
    modelRow(app, t)?.querySelector(".aside-model-ctx-label")?.textContent;
  const bootDraftPicker = (opts: AsideBootOpts = {}) => {
    const { app } = bootAnchoredAside({
      history: [rMsg("m1", "a1", "Anchor", 100)],
      bootFields: { config: asideTestConfig(models, true) },
      ...opts,
      noAside: opts.noAside ?? (opts.asideId === undefined && !opts.extraAsides),
    });
    fireEvent.click(app.container.querySelector<HTMLButtonElement>("#msg-m1 .btn-aside")!);
    return app;
  };

  it("sends the displayed default when the available Gemini pool lacks the parent level", () => {
    const model = "antigravity-acp/gemini-4-neon";
    const app = bootDraftPicker({
      parentAgents: [
        presetAgent("a1", "Allen", "google-ai-ultra/gemini-4-neon", { effort: "xhigh" }),
      ],
      bootFields: {
        config: asideTestConfig([
          modelOpt(model, "gemini 4 neon", "pi", {
            effortLevels: ["low", "medium", "high"],
            defaultEffort: "medium",
          }),
        ]),
      },
    });
    clickButton(app, /gemini 4 neon/i);
    expect(app.getByLabelText("Reasoning effort for gemini 4 neon")).toHaveProperty(
      "value",
      "medium",
    );
    fireEvent.change(app.getByPlaceholderText("Ask aside about this message..."), {
      target: { value: "Review" },
    });
    clickButton(app, "Send");
    expect(app.sock.frames("aside_send").at(-1)).toMatchObject({
      advisors: [{ model, effort: "medium" }],
    });
  });

  it("keeps one Lead row, selection and fork across a Gemini pool change despite a Laffey preset", () => {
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
        config: {
          ...asideTestConfig([
            modelOpt(presetModel, "gemini 4 neon (antigravity-acp)"),
            modelOpt(parentModel, "gemini 4 neon (google-ai-ultra)"),
          ]),
          presets: [preset("Laffey", lead.color, presetModel)],
        },
      },
    });

    clickButton(app, "Ask aside");
    clickButton(app, /gemini 4 neon.*Lead/);
    app.recv({ type: "agent_updated", workspaceId: "w1", agent: { ...lead, model: parentModel } });
    const picker = within(app.getByRole("region", { name: "Select aside models" }));
    expect(picker.getAllByRole("button", { name: /gemini 4 neon/ })).toHaveLength(1);
    clickButton(app, "Fresh context. Switch to fork context");
    expect(ctxLabel(app, "Lead")).toBe("fork");
    fireEvent.click(picker.getByRole("button", { name: /gemini 4 neon/, pressed: true }));

    const parentRow = picker.getByRole("button", { name: /gemini 4 neon/ });
    expect(parentRow.textContent).toContain("Lead");
    fireEvent.click(parentRow);
    clickButton(app, "Fresh context. Switch to fork context");
    expect(
      app.getByRole("button", { name: "Fork context active. Switch to fresh context" }),
    ).toBeTruthy();
  });

  it("keeps the prior alias and edits inherited effort", { tags: ["fast"] }, () => {
    const { parent, advisor } = asideEffort.draft;
    const alias = "google-ai-ultra/gemini-4-carbon";
    const peer = "antigravity-acp/gemini-4-carbon";
    const app = bootDraftPicker({
      noAside: false,
      anchorId: "prior",
      parentAgents: [presetAgent("a1", "Allen", parent.model, parent)],
      archivedAt: 123,
      agents: [presetAgent("adv", "Denia", alias)],
      asideOverrides: {
        turnCount: 1,
        lastReplyByModel: {
          [alias]: {
            messageId: "reply",
            agentId: "adv",
            agentName: "Denia",
            model: alias,
            timestamp: 100,
            preview: "Earlier conclusion",
            agentAvatar: "avatars/Denia.jpg",
          },
        },
      },
      bootFields: {
        config: asideTestConfig([
          ...[peer, alias].map((id) =>
            modelOpt(id, "gemini 4 carbon (" + id.split("/")[0] + ")", "pi", {
              effortLevels: ["low", "high"],
            }),
          ),
          modelOpt(advisor.model, "gemini 4 hydrogen", "pi", {
            effortLevels: ["low", "medium", "high", "xhigh"],
          }),
        ]),
      },
    });
    clickButton(app, /gemini 4 carbon/i);
    fireEvent.change(app.getByLabelText("Reasoning effort for gemini 4 carbon"), {
      target: { value: "high" },
    });
    clickButton(app, /gemini 4 hydrogen/i);
    const effort = app.getByLabelText("Reasoning effort for gemini 4 hydrogen");
    expect(effort).toHaveProperty("value", parent.effort);
    fireEvent.change(effort, { target: { value: advisor.effort } });
    fireEvent.change(app.getByPlaceholderText("Ask aside about this message..."), {
      target: { value: "Continue review" },
    });
    clickButton(app, "Send");
    expect(app.sock.frames("aside_send").at(-1)).toMatchObject({
      advisors: [
        {
          model: alias,
          name: "Denia",
          avatar: "avatars/Denia.jpg",
          effort: "high",
          carryForward: true,
        },
        advisor,
      ],
    });
  });

  it("keeps the historical fork toggle enabled while busy and explains why it becomes disabled after clear", () => {
    const app = bootDraftPicker({
      parentAgents: [
        presetAgent("a1", "Allen", "openai-codex/gpt-5.4", { backend: "pi", busy: true }),
      ],
      history: [rMsg("m1", "a1", "Anchor", 100)],
    });
    clickButton(app, /gpt 5\.4/i);
    expect(ctxToggle(app, "gpt 5.4")?.disabled).toBe(false);
    fireEvent.click(ctxToggle(app, "gpt 5.4")!);
    expect(ctxLabel(app, "gpt 5.4")).toBe("fork");
    fireEvent.click(ctxToggle(app, "gpt 5.4")!);
    const ctxMsg = { ...rMsg("c1", "a1", "Ctx", 200), localCommand: true };
    app.recv({ type: "new_message", workspaceId: "w1", message: ctxMsg });
    expect(ctxToggle(app, "gpt 5.4")).not.toBeNull();
    // Subsequent normal replies do not revoke forkability of earlier messages.
    app.recv({ type: "new_message", workspaceId: "w1", message: rMsg("r2", "a1", "Reply", 300) });
    expect(ctxToggle(app, "gpt 5.4")).not.toBeNull();
    // Context clear invalidates pre-clear messages.
    app.recv({
      type: "new_message",
      workspaceId: "w1",
      message: {
        id: "sys-clear",
        kind: "system",
        agentId: "a1",
        content: "A **Allen** context cleared",
        timestamp: 400,
        status: "done",
      },
    });
    const toggle = ctxToggle(app, "gpt 5.4")!;
    const reason = "The author's context was cleared after this reply";
    expect(toggle).toMatchObject({ disabled: true, title: reason });
    expect(toggle.getAttribute("aria-label")).toBe(reason);
  });

  it("sealed projects still expand asides locally but hide invite and Hand off", () => {
    const perseus = adv("adv1", "Perseus", { model: "claude-opus-5-5" });
    const archivedAside = workspace("aside-2", {
      archivedAt: 123,
      agents: [perseus],
      messagesLoaded: true,
      messages: [
        uMsg("u2", "Old?", 100),
        rMsg("r2", "adv1", "Archived take", 110, { replyTo: "u2" }),
      ],
      aside: makeAsideInfo("w1", "m2", { turnCount: 2, latestPreview: "Archived take" }),
    });
    const { app } = bootAnchoredAside({
      parentFields: { projectLink: { projectId: "p1", role: "worker" } },
      agents: [perseus],
      messages: [
        uMsg("u1", "Review?", 100),
        rMsg("r1", "adv1", "Perseus take", 110, { replyTo: "u1" }),
      ],
      asideOverrides: { turnCount: 2, latestPreview: "Perseus take" },
      projects: [project("p1", { status: "sealed" })],
      extraAsides: [archivedAside],
      history: [rMsg("m1", "a1", "Anchor", 50), rMsg("m2", "a1", "Second anchor", 60)],
    });

    // Both asides start collapsed; open the archived aside by its own control.
    const collapsed = within(app.container.querySelector<HTMLElement>("#msg-m2")!.parentElement!);
    fireEvent.click(collapsed.getByRole("button", { name: "Expand" }));
    expect(app.container.querySelector('.aside-card[data-aside-id="aside-2"]')).not.toBeNull();

    // Entering the live scope shows no + invite button while sealed.
    clickButton(app, "Expand");
    fireEvent.click(
      app.container.querySelector('.aside-card[data-aside-id="aside-1"] .aside-card-body')!,
    );
    expect(app.container.querySelector(".aside-scope-strip")).not.toBeNull();
    expect(app.queryByRole("button", { name: "Add or remove models" })).toBeNull();
    fireEvent.keyDown(document.querySelector("textarea.chat-input")!, { key: "Escape" });

    // Hand off is absent from the advisor menu while sealed.
    fireEvent.click(
      app.container.querySelector('.aside-card[data-aside-id="aside-1"] .aside-advisor-trigger')!,
    );
    const items = [...app.container.querySelectorAll(".aside-advisor-menu-item")].map(
      (el) => el.textContent,
    );
    expect(items).not.toContain("Hand off to Perseus…");
  });

  it("a carried aside quote jumps home to its parent workspace, never the active one", async () => {
    const allen = adv("a1", "Allen");
    const perseus = adv("adv1", "Perseus");
    const { app } = bootAnchoredAside({
      parentFields: { name: "home-room" },
      extraWorkspaces: [workspace("w2", { name: "away-room", agents: [allen] })],
      agents: [perseus],
      messages: [
        uMsg("u1", "Review?", 100),
        rMsg("r1", "adv1", "Perseus take", 110, { replyTo: "u1" }),
      ],
      asideOverrides: { turnCount: 2, latestPreview: "Perseus take" },
    });
    app.history("w2", [rMsg("mw2", "a1", "Away message", 60)]);

    clickButton(app, "Expand");
    fireEvent.click(
      app.container.querySelector<HTMLButtonElement>('[id="aside-msg:r1"] .btn-quote')!,
    );
    expect(app.container.querySelector(".quote-bar-bundle")).not.toBeNull();
    expect(app.container.querySelector(".quote-bundle-chip-jump")?.tagName).toBe("BUTTON");
    clickButton(app, "Collapse");

    const awayRow = [...app.container.querySelectorAll(".task-item")].find(
      (el) => el.querySelector(".task-name-text")?.firstChild?.textContent === "away-room",
    )!;
    fireEvent.click(awayRow);
    expect(app.container.querySelector("#msg-mw2")).not.toBeNull();
    expect(app.container.querySelector("#msg-m1")).toBeNull();
    // The carried quote is still jumpable from the wrong room...
    const carried = app.container.querySelector<HTMLButtonElement>(".quote-bundle-chip-jump")!;
    expect(carried.tagName).toBe("BUTTON");
    fireEvent.click(carried);
    await act(async () => {});

    // ...and lands home, on the reply itself.
    expect(app.container.querySelector("#msg-m1")).not.toBeNull();
    expect(app.container.querySelector("#msg-mw2")).toBeNull();
    const reply = asideReplyEl(app, "r1")!;
    expect(reply).not.toBeNull();
    expect(reply.classList.contains("message-highlight")).toBe(true);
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

  it("rolls queued, steering, and error inputs up into the fanout user row and cancels in the aside workspace", () => {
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
        uMsg("u2a", "Follow up?", 200, { aside: { fanout: "f2", index: 0, included: [] } }),
        uMsg("u2b", "Follow up?", 201, {
          status: "queued",
          steering: true,
          queuedFor: "adv2",
          aside: { fanout: "f2", index: 1, included: [] },
        }),
        uMsg("u3a", "Risk?", 300, { aside: { fanout: "f3", index: 0, included: [] } }),
        uMsg("u3b", "Risk?", 301, {
          status: "error",
          queuedFor: "adv2",
          aside: { fanout: "f3", index: 1, included: [] },
        }),
      ],
      asideOverrides: { turnCount: 3, latestPreview: "Perseus take" },
    });

    clickButton(app, "Expand");
    const rows = [...app.container.querySelectorAll<HTMLElement>(".aside-turn-user")];
    expect(rows).toHaveLength(3);
    // Primary (u1a) is done, yet the queued sibling surfaces with a cancel.
    expect(rows[0].textContent).toMatch(/queued/i);
    expect(rows[1].textContent).toMatch(/steering/i);
    expect(rows[2].classList.contains("message-error")).toBe(true);
    expect(rows[2].textContent).toContain("Error");

    const textarea = app.container.querySelector<HTMLTextAreaElement>("textarea.chat-input")!;
    fireEvent.change(textarea, { target: { value: "Parent draft" } });
    clickButton(app, "Remove from queue");
    expect(app.sock.frames("cancel_queued").at(-1)).toMatchObject({
      type: "cancel_queued",
      workspaceId: "aside-1",
      messageId: "u1b",
    });
    // The aside cancel never touches the parent composer draft.
    expect(textarea.value).toBe("Parent draft");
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

  it("preserves unsent draft text when a failed draft send reconciles into a concurrently created aside", async () => {
    const laffey = presetAgent("a1", "Laffey", "openai-codex/gpt-5.4");
    const parent = workspace("w1", { name: "aside-race", agents: [laffey] });
    const app = bootProjectApp([parent], [], "w1", {
      config: asideTestConfig(models, true),
    });
    app.history("w1", [rMsg("m1", "a1", "Anchor reply", 100)]);

    fireEvent.click(app.container.querySelector("#msg-m1 .btn-aside")!);
    const perseusRow = Array.from(
      app.container.querySelectorAll<HTMLButtonElement>(".aside-model-btn"),
    ).find((el) => el.textContent?.includes("Perseus"))!;
    fireEvent.click(perseusRow);

    const textarea = app.container.querySelector<HTMLTextAreaElement>(".chat-input")!;
    fireEvent.change(textarea, { target: { value: "Unsent draft" } });
    fireEvent.keyDown(textarea, { key: "Enter" });

    const sentReq = app.sock.frames("aside_send").at(-1)!;
    const createdAside = workspace("aside-1", {
      agents: [adv("adv1", "Perseus", { avatar: "avatars/Perseus.jpg", model: "claude-opus-5-5" })],
      aside: makeAsideInfo("w1", "m1"),
    });

    act(() => {
      app.recv({ type: "aside_created", aside: createdAside });
    });
    await act(async () => {
      app.recv({
        type: "aside_result",
        requestId: sentReq.requestId,
        ok: false,
        error: "Rejected",
      });
      await Promise.resolve();
    });

    // Transitions to the expanded live aside and retains the unconfirmed draft.
    expect(app.container.querySelector(".aside-scope-strip")).not.toBeNull();
    expect(app.getByRole("button", { name: "Collapse" })).not.toBeNull();
    expect(app.container.querySelector(".aside-model-popup")).toBeNull();
    expect(textarea.value).toBe("Unsent draft");
  });

  const recvApp = (a: App, ...fs: unknown[]) =>
    act(async () => {
      for (const f of fs) a.recv(f);
      await Promise.resolve();
    });
  const partialFrame = (requestId: unknown, failedAgentIds: string[], error: string) => ({
    type: "aside_result",
    requestId,
    ok: false,
    asideId: "aside-1",
    failedAgentIds,
    error,
  });
  const okFrame = (requestId: unknown) => ({
    type: "aside_result",
    requestId,
    ok: true,
    asideId: "aside-1",
  });
  type DraftRetryOpts = AsideBootOpts & {
    prompt?: string;
    picks?: RegExp[];
    forkModel?: string;
    createdAgents?: AgentInfo[];
  };
  const bootDraftRetry = (opts: DraftRetryOpts = {}) => {
    const { prompt = "Old prompt", picks, forkModel, createdAgents, ...bootOpts } = opts;
    const parentAgents = bootOpts.parentAgents ?? [adv("a1", "Allen")];
    const { app } = bootAnchoredAside({
      ...bootOpts,
      parentAgents,
      noAside: true,
      bootFields: bootOpts.bootFields ?? { config: asideTestConfig(models, true) },
      history: bootOpts.history ?? [rMsg("m1", parentAgents[0]?.id ?? "a1", "Anchor", 50)],
    });
    fireEvent.click(app.container.querySelector<HTMLButtonElement>("#msg-m1 .btn-aside")!);
    for (const pick of picks ?? [/opus 5\.5/i, /sonnet 5\.5/i]) clickButton(app, pick);
    if (forkModel) fireEvent.click(ctxToggle(app, forkModel)!);
    const textarea = app.container.querySelector<HTMLTextAreaElement>("textarea.chat-input")!;
    fireEvent.change(textarea, { target: { value: prompt } });
    clickButton(app, "Send");
    const sent = app.sock.frames("aside_send").at(-1)!;
    const agents = createdAgents ?? [
      presetAgent("1", "Perseus", "claude-opus-5-5"),
      presetAgent("2", "Laffey", "claude-sonnet-5-5"),
    ];
    const createdAside = workspace("aside-1", {
      agents,
      messagesLoaded: true,
      messages: [rMsg("pr1", agents[0].id, "Take", 310)],
      aside: makeAsideInfo("w1", "m1", { turnCount: 2, latestPreview: "Take" }),
    });
    return {
      app,
      textarea,
      sent,
      createdAside,
      recv: (...f: unknown[]) => recvApp(app, ...f),
      lastSend: () => app.sock.frames("aside_send").at(-1)!,
    };
  };

  it("draft partial failure toasts, drops fork picks, moves text live, and retries only missed targets ignoring @mentions until ok", async () => {
    const prompt = "@Laffey Check all?";
    const { app, textarea, sent, createdAside, recv, lastSend } = bootDraftRetry({
      prompt,
      parentAgents: [presetAgent("al", "Laffey", "claude-sonnet-5-5", { backend: "pi" })],
      history: [rMsg("m1", "al", "Anchor", 50)],
      picks: [/sonnet 5\.5/i, /opus 5\.5/i, /gemini 4 carbon/i],
      forkModel: "sonnet 5.5",
      createdAgents: [
        presetAgent("adv-l", "Laffey", "claude-sonnet-5-5"),
        presetAgent("adv-p", "Perseus", "claude-opus-5-5"),
        adv("adv-c", "Denia", { avatar: "avatars/Denia.jpg", model: "gemini-4-carbon" }),
      ],
    });
    const advisors = sent.advisors as Array<Record<string, unknown>>;
    expect(advisors[0]).toMatchObject({ contextMode: "fork" });
    await recv(
      { type: "aside_created", aside: createdAside },
      partialFrame(sent.requestId, ["adv-p", "adv-c"], "deliver failed"),
    );
    expect(q(app, ".error-toast")?.textContent).toContain("deliver failed");
    expect(textarea.value).toBe(prompt);
    expect(q(app, ".aside-model-popup")).toBeNull();
    expect(q(app, ".aside-scope-chip.active")).toBeNull();
    clickButton(app, "Send");
    const retry = lastSend();
    expect(retry).toMatchObject({
      content: prompt,
      targetAgentIds: ["adv-p", "adv-c"],
      retryTargetsOnly: true,
    });
    expect(retry.advisors).toBeUndefined();
    await recv(okFrame(retry.requestId));
    expect(textarea.value).toBe("");
    fireEvent.change(textarea, { target: { value: "Follow up?" } });
    clickButton(app, "Send");
    expect([lastSend().targetAgentIds, lastSend().retryTargetsOnly]).toEqual([
      undefined,
      undefined,
    ]);
  });
});
