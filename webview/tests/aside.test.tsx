import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { act, fireEvent, render } from "@testing-library/react";
import { resolvePersonaForModel } from "../src/composer/AsideModelList";
import type { AgentPreset, AsideInfo, ModelOption } from "../src/domain/client";
import { AgentsPanel } from "../src/panels/AgentsPanel";
import { agentsActions } from "./helpers/agentsPanel";
import { agent as makeAgent, message, workspace } from "./helpers/fixtures";
import { bootProjectApp, resetProjectApp, setupProjectApp } from "./helpers/projectApp";
import { receive } from "./helpers/stateTestKit";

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
    collapsed: false,
    advisors: {},
    turnCount: 0,
    latestPreview: "",
    advisoryReadOnly: false,
    lastReplyByAdvisor: {},
    lastReplyByModel: {},
    ...overrides,
  };
}

describe("Message-Anchored Aside v11", () => {
  beforeEach(() => setupProjectApp());
  afterEach(() => resetProjectApp());

  it("resolves personas deterministically for mapped presets, prior hints, and unused presets", () => {
    const used = new Set(["perseus", "laffey", "shorekeeper", "allen"]);
    expect(resolvePersonaForModel("claude-opus-5-5", presets, new Set())).toEqual({
      name: "Perseus",
      avatar: "avatars/Perseus.jpg",
      color: "#C0C0C0",
      isPresetMapped: true,
    });
    expect(
      resolvePersonaForModel("gemini-4-carbon", presets, used, {
        messageId: "r-prior",
        agentId: "adv-prev",
        agentName: "Ayanami",
        model: "gemini-4-carbon",
        agentAvatar: "avatars/Ayanami.jpg",
        agentColor: "#A5B4FC",
        timestamp: 1000,
        preview: "Earlier carbon reply",
      }),
    ).toEqual({
      name: "Ayanami",
      avatar: "avatars/Ayanami.jpg",
      color: "#A5B4FC",
      isPresetMapped: false,
    });
    // Without priorHint, picks an unused preset with a real photo avatar (never monogram).
    const picked = resolvePersonaForModel("gemini-4-hydrogen", presets, used);
    expect(picked.name).toBe("Ayanami");
    expect(picked.avatar).toBe("avatars/Ayanami.jpg");
    expect(picked.isPresetMapped).toBe(false);
  });

  it("supports model-first draft aside scope, inline effort, modelId-keyed carry-forward dismissal, and draft-to-live transition", async () => {
    const allen = makeAgent("a1", {
      name: "Allen",
      avatar: "avatars/Allen.jpg",
      model: "openai-codex/gpt-5.4",
    });
    const perseus = makeAgent("adv-p0", {
      name: "Perseus",
      avatar: "avatars/Perseus.jpg",
      model: "claude-opus-5-5",
    });
    const laffey = makeAgent("adv-l0", {
      name: "Laffey",
      avatar: "avatars/Laffey.jpg",
      model: "claude-sonnet-5-5",
    });
    const ayanami = makeAgent("adv-ay0", {
      name: "Ayanami",
      avatar: "avatars/Ayanami.jpg",
      color: "#A5B4FC",
      model: "gemini-4-carbon",
    });
    const parent = workspace("w1", { name: "fix-lock", agents: [allen] });

    const priorAside = workspace("aside-prior", {
      agents: [perseus, laffey, ayanami],
      messagesLoaded: true,
      messages: [
        message("pr1", {
          agentId: "adv-p0",
          content: "Prior Perseus conclusion",
          timestamp: 1_700_000_000_000,
        }),
        message("pr2", {
          agentId: "adv-l0",
          content: "Prior Laffey conclusion",
          timestamp: 1_700_000_300_000,
        }),
        message("pr3", {
          agentId: "adv-ay0",
          content: "Prior Carbon conclusion",
          timestamp: 1_700_000_600_000,
        }),
      ],
      aside: makeAsideInfo("w1", "m0", {
        collapsed: true,
        turnCount: 3,
        latestPreview: "Prior Carbon conclusion",
        lastReplyByModel: {
          "claude-opus-5-5": {
            messageId: "pr1",
            agentId: "adv-p0",
            agentName: "Perseus",
            model: "claude-opus-5-5",
            agentAvatar: "avatars/Perseus.jpg",
            agentColor: "#C0C0C0",
            timestamp: 1_700_000_000_000,
            preview: "Prior Perseus conclusion",
          },
          "claude-sonnet-5-5": {
            messageId: "pr2",
            agentId: "adv-l0",
            agentName: "Laffey",
            model: "claude-sonnet-5-5",
            agentAvatar: "avatars/Laffey.jpg",
            agentColor: "#D8A0D8",
            timestamp: 1_700_000_300_000,
            preview: "Prior Laffey conclusion",
          },
          "gemini-4-carbon": {
            messageId: "pr3",
            agentId: "adv-ay0",
            agentName: "Ayanami",
            model: "gemini-4-carbon",
            agentAvatar: "avatars/Ayanami.jpg",
            agentColor: "#A5B4FC",
            timestamp: 1_700_000_600_000,
            preview: "Prior Carbon conclusion",
          },
        },
      }),
    });

    const app = bootProjectApp([parent], [], "w1", {
      asides: [priorAside],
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
    });

    const m0 = message("m0", { agentId: "a1", content: "Earlier message", timestamp: 100 });
    const m1 = message("m1", { agentId: "a1", content: "Suggest global mutex", timestamp: 200 });
    const m2 = message("m2", {
      agentId: "a1",
      content: "Still streaming",
      status: "streaming",
      timestamp: 300,
    });
    app.history("w1", [m0, m1, m2]);

    // Streaming message hides .btn-aside; settled message renders .btn-aside with English label.
    expect(app.container.querySelector("#msg-m2 .btn-aside")).toBeNull();
    const trigger = app.container.querySelector<HTMLButtonElement>("#msg-m1 .btn-aside")!;
    expect(trigger).not.toBeNull();
    expect(trigger.getAttribute("aria-label")).toBe("Ask aside");

    fireEvent.click(trigger);

    // No modal picker; anchored message gets subtle left accent; fused composer opens upward model list.
    expect(app.container.querySelector(".aside-picker")).toBeNull();
    expect(
      app.container.querySelector("#msg-m1")?.classList.contains("message-aside-anchored"),
    ).toBe(true);
    expect(app.container.querySelector(".aside-scope-strip")).not.toBeNull();
    expect(app.container.querySelector(".aside-scope-ro")).toBeNull();

    const popup = app.container.querySelector(".aside-model-popup")!;
    expect(popup).not.toBeNull();
    expect(popup.querySelector(".aside-model-sep")).not.toBeNull();

    // Preset-mapped models come first, then separator, then prior-hinted unmapped models before others.
    const modelNames = [...popup.querySelectorAll(".aside-model-name")].map((el) => el.textContent);
    expect(modelNames).toEqual([
      "opus 5.5",
      "sonnet 5.5",
      "gemini 3 pro",
      "gpt 5.4",
      "gemini 4 carbon",
      "gemini 4 hydrogen",
    ]);

    // Parent agent preset row shows "· fresh"; unmapped unselected row shows empty circle and no fresh tag.
    const rows = [...popup.querySelectorAll(".aside-model-row")];
    expect(rows[3].textContent).toContain("· fresh");
    expect(rows[4].querySelector(".aside-model-empty-circle")).not.toBeNull();
    expect(rows[4].textContent).not.toContain("fresh");

    // Send disabled while picks.length === 0.
    const sendBtn = app.getByRole("button", { name: "Send" }) as HTMLButtonElement;
    expect(sendBtn.disabled).toBe(true);

    // Select opus 5.5 (Perseus), sonnet 5.5 (Laffey), gemini 4 carbon (Ayanami), and gemini 3 pro (no prior history).
    fireEvent.click(app.getByRole("button", { name: /opus 5\.5/i }));
    fireEvent.click(app.getByRole("button", { name: /sonnet 5\.5/i }));
    fireEvent.click(app.getByRole("button", { name: /gemini 4 carbon/i }));
    fireEvent.click(app.getByRole("button", { name: /gemini 3 pro/i }));

    // Assigned unmapped model now renders a real preset photo avatar (never monogram) & inline effort select.
    const carbonRow = [...popup.querySelectorAll(".aside-model-row")].find((r) =>
      r.textContent?.includes("gemini 4 carbon"),
    )!;
    expect(carbonRow.querySelector("img")).not.toBeNull();
    const effortSelect = app.getByLabelText(
      "Reasoning effort for gemini 4 carbon",
    ) as HTMLSelectElement;
    fireEvent.change(effortSelect, { target: { value: "high" } });
    // Changing effort must NOT toggle the model off.
    expect(carbonRow.classList.contains("selected")).toBe(true);

    // 2nd sub-line ("↳ continues ...") appears ONLY for models with priorHintsByModel (3 of 4 selected).
    expect(popup.querySelectorAll(".aside-model-continues")).toHaveLength(3);
    const gemini3Row = [...popup.querySelectorAll(".aside-model-row")].find((r) =>
      r.textContent?.includes("gemini 3 pro"),
    )!;
    expect(gemini3Row.querySelector(".aside-model-sub")).toBeNull();

    // Dismiss carryForward strictly for opus 5.5 (first dismiss button).
    const dismissBtns = app.getAllByRole("button", { name: "Start fresh instead of continuing" });
    expect(dismissBtns).toHaveLength(3);
    fireEvent.click(dismissBtns[0]);
    expect(popup.querySelectorAll(".aside-model-continues")).toHaveLength(2);

    // Type question into main bottom composer and send.
    const textarea = app.container.querySelector<HTMLTextAreaElement>("textarea.chat-input")!;
    expect(textarea.placeholder).toBe("Ask aside about this message...");
    fireEvent.change(textarea, { target: { value: "Check deadlock risk?" } });
    expect(sendBtn.disabled).toBe(false);

    fireEvent.click(sendBtn);

    const sentReq = app.sock.frames("aside_send").at(-1)!;
    expect(sentReq).toMatchObject({
      type: "aside_send",
      parentWorkspaceId: "w1",
      anchorMessageId: "m1",
      content: "Check deadlock risk?",
    });
    expect(sentReq.advisors).toEqual([
      expect.objectContaining({
        name: "Perseus",
        model: "claude-opus-5-5",
        carryForward: false,
      }),
      expect.objectContaining({
        name: "Laffey",
        model: "claude-sonnet-5-5",
        carryForward: true,
      }),
      expect.objectContaining({
        name: "Ayanami",
        model: "gemini-4-carbon",
        avatar: "avatars/Ayanami.jpg",
        effort: "high",
        carryForward: true,
      }),
      expect.objectContaining({
        name: "Shorekeeper",
        model: "antigravity-acp/gemini-3-pro",
        carryForward: true,
      }),
    ]);

    const createdAside = workspace("aside-1", {
      agents: [
        makeAgent("adv1", {
          name: "Perseus",
          avatar: "avatars/Perseus.jpg",
          model: "claude-opus-5-5",
        }),
        makeAgent("adv2", {
          name: "Laffey",
          avatar: "avatars/Laffey.jpg",
          model: "claude-sonnet-5-5",
        }),
        makeAgent("adv3", {
          name: "Ayanami",
          avatar: "avatars/Ayanami.jpg",
          model: "gemini-4-carbon",
        }),
        makeAgent("adv4", {
          name: "Shorekeeper",
          avatar: "avatars/Shorekeeper.jpg",
          model: "antigravity-acp/gemini-3-pro",
        }),
      ],
      aside: makeAsideInfo("w1", "m1", { advisoryReadOnly: true }),
    });
    await act(async () => {
      app.recv({ type: "aside_created", aside: createdAside });
      app.recv({
        type: "aside_result",
        requestId: sentReq.requestId,
        ok: true,
        asideId: "aside-1",
      });
      await Promise.resolve();
    });

    // Draft transitions seamlessly to live scope; model list closes; message accent clears; AsideCard mounts.
    expect(app.container.querySelector(".aside-model-popup")).toBeNull();
    expect(
      app.container.querySelector("#msg-m1")?.classList.contains("message-aside-anchored"),
    ).toBe(false);
    expect(app.container.querySelector(".aside-scope-strip")).not.toBeNull();
    expect(app.container.querySelector(".aside-card")).not.toBeNull();
  });

  it("renders unified stream with start-order pinning, English dividers, >4 turn fold, quiet capability note, and collapsed row", () => {
    const allen = makeAgent("a1", { name: "Allen" });
    const perseus = makeAgent("adv1", {
      name: "Perseus",
      model: "claude-opus-5-5",
      color: "#C0C0C0",
    });
    const laffey = makeAgent("adv2", {
      name: "Laffey",
      model: "claude-sonnet-5-5",
      color: "#D8A0D8",
    });
    const shorekeeper = makeAgent("adv3", {
      name: "Shorekeeper",
      model: "antigravity-acp/gemini-3-pro",
      color: "#7DD3FC",
    });

    const parent = workspace("w1", { name: "fix-lock", agents: [allen] });
    const aside = workspace("aside-1", {
      agents: [perseus, laffey, shorekeeper],
      messagesLoaded: true,
      messages: [
        message("d-parallel", {
          kind: "system",
          agentId: null,
          timestamp: 100,
          asideDivider: {
            kind: "parallel",
            advisorNames: ["Perseus", "Laffey"],
            advisorIds: ["adv1", "adv2"],
          },
        }),
        // Fanout group 1: B replies before A in raw array, must pin A then B.
        message("u1-a", {
          kind: "user",
          agentId: null,
          content: "Review mutex?",
          timestamp: 110,
          aside: { fanout: "f1", index: 0, included: [] },
        }),
        message("u1-b", {
          kind: "user",
          agentId: null,
          content: "Review mutex?",
          timestamp: 111,
          aside: { fanout: "f1", index: 1, included: [] },
        }),
        message("r1-b", {
          kind: "agent",
          agentId: "adv2",
          replyTo: "u1-b",
          content: "Laffey reply first in time",
          timestamp: 115,
        }),
        message("r1-a", {
          kind: "agent",
          agentId: "adv1",
          replyTo: "u1-a",
          content: "Perseus reply second in time",
          timestamp: 120,
        }),
        message("d-joined", {
          kind: "system",
          agentId: null,
          timestamp: 130,
          asideDivider: {
            kind: "joined",
            advisorNames: ["Shorekeeper"],
            advisorIds: ["adv3"],
            priorCount: 3,
          },
        }),
        // 3 more turns -> total 6 non-divider turns -> 2 folded behind "▸ 2 earlier turns".
        message("u2", { kind: "user", agentId: null, content: "Follow up 1", timestamp: 140 }),
        message("r2", {
          kind: "agent",
          agentId: "adv3",
          replyTo: "u2",
          content: "Shorekeeper 1",
          timestamp: 150,
        }),
        message("u3", { kind: "user", agentId: null, content: "Follow up 2", timestamp: 160 }),
      ],
      aside: makeAsideInfo("w1", "m1", {
        advisoryReadOnly: true,
        turnCount: 6,
        latestPreview: "Follow up 2",
      }),
    });

    const app = bootProjectApp([parent], [], "w1", { asides: [aside] });
    app.history("w1", [message("m1", { agentId: "a1", content: "Anchor", timestamp: 50 })]);

    const card = app.container.querySelector(".aside-card")!;
    expect(card).not.toBeNull();
    expect(card.querySelector(".aside-card-label")?.textContent).toBe("Aside");

    // Quiet capability text with amber advisory class and descriptive English tooltip.
    const cap = card.querySelector(".aside-capability.advisory")!;
    expect(cap).not.toBeNull();
    expect(cap.textContent).toBe("· no file edits");
    expect(cap.getAttribute("title")).toContain("Advisory read-only");
    expect(card.querySelector(".aside-ro-badge")).toBeNull();
    expect(card.querySelector(".aside-invite-btn")).toBeNull();

    // >4 turns folded quietly behind "▸ 2 earlier turns".
    const foldToggle = app.getByRole("button", { name: "▸ 2 earlier turns" });
    expect(foldToggle).not.toBeNull();
    fireEvent.click(foldToggle);

    expect(card.textContent).toContain("Perseus · Laffey · blind parallel");
    expect(card.textContent).toContain("Shorekeeper joined · read 3 above");

    const turnAuthors = [
      ...card.querySelectorAll(".aside-turn-author, .aside-advisor-trigger"),
    ].map((el) => el.textContent);
    expect(turnAuthors).toEqual(["You", "Perseus", "Laffey", "You", "Shorekeeper", "You"]);

    // Collapse into single rounded row and expand again.
    fireEvent.click(app.getByRole("button", { name: "Collapse" }));
    const collapseReq = app.sock.frames("aside_set_collapsed").at(-1)!;
    expect(collapseReq).toMatchObject({ asideId: "aside-1", collapsed: true });
    app.recv({
      type: "workspace_updated",
      workspace: { ...aside, aside: { ...aside.aside!, collapsed: true } },
    });

    const collapsedRow = app.container.querySelector(".aside-collapsed")!;
    expect(collapsedRow).not.toBeNull();
    expect(collapsedRow.textContent).toContain("Aside · 6 turns · Shorekeeper 1");

    fireEvent.click(app.getByRole("button", { name: "Expand" }));
    expect(app.sock.frames("aside_set_collapsed").at(-1)).toMatchObject({
      asideId: "aside-1",
      collapsed: false,
    });
  });

  it("manages fused composer scope, draft stashing, explicit exits, and bundled quote chips", () => {
    const allen = makeAgent("a1", { name: "Allen" });
    const perseus = makeAgent("adv1", {
      name: "Perseus",
      model: "claude-opus-5-5",
      color: "#C0C0C0",
    });
    const laffey = makeAgent("adv2", {
      name: "Laffey",
      model: "claude-sonnet-5-5",
      color: "#D8A0D8",
    });
    const parent = workspace("w1", { name: "fix-lock", agents: [allen] });
    const aside = workspace("aside-1", {
      agents: [perseus, laffey],
      messagesLoaded: true,
      messages: [
        message("u1", { kind: "user", agentId: null, content: "Check?", timestamp: 100 }),
        message("r1", {
          agentId: "adv1",
          replyTo: "u1",
          content: "Perseus full answer",
          timestamp: 110,
        }),
        message("r2", {
          agentId: "adv2",
          replyTo: "u1",
          content: "Laffey full answer",
          timestamp: 120,
        }),
      ],
      aside: makeAsideInfo("w1", "m1", { turnCount: 3, latestPreview: "Laffey full answer" }),
    });

    const app = bootProjectApp([parent], [], "w1", { asides: [aside] });
    app.history("w1", [message("m1", { agentId: "a1", content: "Anchor", timestamp: 50 })]);

    const textarea = app.container.querySelector<HTMLTextAreaElement>("textarea.chat-input")!;
    fireEvent.change(textarea, { target: { value: "Main draft text" } });

    // Click non-interactive surface of AsideCard -> enters aside scope, stashes main draft.
    fireEvent.click(app.container.querySelector(".aside-card-body")!);
    expect(app.container.querySelector(".aside-scope-strip")).not.toBeNull();
    expect(textarea.value).toBe("");
    // Chips show shortModel labels.
    expect(
      [...app.container.querySelectorAll(".aside-scope-chip-name")].map((el) => el.textContent),
    ).toEqual(["opus 5.5", "sonnet 5.5"]);

    // Clicking ↳ jumps to anchored message and highlights it.
    fireEvent.click(app.getByRole("button", { name: "Jump to anchored message" }));
    expect(app.container.querySelector("#msg-m1")?.classList.contains("message-highlight")).toBe(
      true,
    );

    fireEvent.change(textarea, { target: { value: "Aside draft text" } });

    // Escape exits scope and restores main draft.
    fireEvent.keyDown(textarea, { key: "Escape" });
    expect(app.container.querySelector(".aside-scope-strip")).toBeNull();
    expect(textarea.value).toBe("Main draft text");

    // Re-enter scope -> aside draft is restored.
    fireEvent.click(app.container.querySelector(".aside-card-body")!);
    expect(textarea.value).toBe("Aside draft text");

    // ✕ exits scope and restores main draft.
    fireEvent.click(app.getByRole("button", { name: "Exit aside" }));
    expect(app.container.querySelector(".aside-scope-strip")).toBeNull();
    expect(textarea.value).toBe("Main draft text");

    // Re-enter scope, then click Collapse -> exits scope and collapses.
    fireEvent.click(app.container.querySelector(".aside-card-body")!);
    expect(app.container.querySelector(".aside-scope-strip")).not.toBeNull();
    fireEvent.click(app.getByRole("button", { name: "Collapse" }));
    expect(app.container.querySelector(".aside-scope-strip")).toBeNull();
    expect(textarea.value).toBe("Main draft text");

    // Click Quote all -> populates bundled quote strip with removable advisor chips and exits scope.
    fireEvent.click(app.container.querySelector(".aside-card-body")!);
    fireEvent.click(app.getByRole("button", { name: "Quote all" }));
    expect(app.container.querySelector(".aside-scope-strip")).toBeNull();
    expect(app.container.querySelector(".quote-bar-bundle")).not.toBeNull();
    expect(app.container.querySelector(".quote-bundle-label")?.textContent).toBe(
      "↩ Quoted from aside",
    );
    expect(app.container.querySelectorAll(".quote-bundle-chip")).toHaveLength(2);
    expect(textarea.value).toBe("Main draft text");

    // Remove Perseus chip, then send -> quote carries remaining Laffey source + asideId + anchorMessageId.
    fireEvent.click(app.getByRole("button", { name: "Remove Perseus from quote" }));
    expect(app.container.querySelectorAll(".quote-bundle-chip")).toHaveLength(1);
    fireEvent.click(app.getByRole("button", { name: "Send" }));

    const sendFrame = app.sock.frames("send_message").at(-1)!;
    expect(sendFrame).toMatchObject({
      workspaceId: "w1",
      content: "Main draft text",
      quote: {
        asideId: "aside-1",
        anchorMessageId: "m1",
        sources: [expect.objectContaining({ agentName: "Laffey", messageId: "r2" })],
      },
    });
  });

  it("guards promote while streaming, opens symmetrical hand-off dialog with unboxed warning, freezes aside, and shows AgentsPanel handoff chip", async () => {
    const allen = makeAgent("a1", { name: "Allen", state: "working", busy: true });
    const perseus = makeAgent("adv1", {
      name: "Perseus",
      model: "claude-opus-5-5",
      color: "#C0C0C0",
      context: { tokens: 42_000, window: 1_000_000 },
    });
    const parent = workspace("w1", { name: "fix/ws-reconnect-lock", agents: [allen] });
    const asideStreaming = workspace("aside-1", {
      agents: [{ ...perseus, busy: true, state: "working", lastStreamAt: 200 }],
      messagesLoaded: true,
      messages: [
        message("u1", { kind: "user", agentId: null, content: "Inspect lock", timestamp: 100 }),
        message("r1", {
          agentId: "adv1",
          replyTo: "u1",
          content: "Partial...",
          status: "streaming",
          timestamp: 110,
        }),
      ],
      aside: makeAsideInfo("w1", "m1", { turnCount: 1, latestPreview: "Partial..." }),
    });

    const app = bootProjectApp([parent], [], "w1", { asides: [asideStreaming] });
    app.history("w1", [message("m1", { agentId: "a1", content: "Anchor", timestamp: 50 })]);

    // While Perseus is streaming, advisor menu disables "Hand off to Perseus…".
    fireEvent.click(app.getByRole("button", { name: "Perseus" }));
    const promoteDisabled = app.getByRole("menuitem", {
      name: "Hand off to Perseus…",
    }) as HTMLButtonElement;
    expect(promoteDisabled.disabled).toBe(true);
    fireEvent.keyDown(document, { key: "Escape" });

    // Finish Perseus reply via message_done + agent_idle.
    app.recv({
      type: "message_done",
      workspaceId: "aside-1",
      messageId: "r1",
      status: "done",
      content: "Final recommendation",
    });
    app.recv({ type: "agent_idle", workspaceId: "aside-1", agentId: "adv1" });
    app.recv({ type: "agent_state", workspaceId: "aside-1", agentId: "adv1", state: "idle" });

    fireEvent.click(app.getByRole("button", { name: "More actions for Perseus" }));
    const menuItems = [...app.container.querySelectorAll(".aside-advisor-menu-item")].map(
      (el) => el.textContent,
    );
    expect(menuItems).toEqual(["Quote this reply", "Copy", "Hand off to Perseus…"]);
    const promoteEnabled = app.getByRole("menuitem", {
      name: "Hand off to Perseus…",
    }) as HTMLButtonElement;
    expect(promoteEnabled.disabled).toBe(false);
    fireEvent.click(promoteEnabled);

    const dialog = app.getByRole("dialog");
    expect(dialog.textContent).toContain("Hand off to Perseus");
    expect(dialog.querySelector(".ap-agent.aside-promote-agent")).not.toBeNull();
    expect(dialog.querySelector(".aside-promote-preview")).toBeNull();
    expect(dialog.querySelector(".aside-promote-tag")).toBeNull();
    expect(dialog.querySelector(".ap-context-bar")).not.toBeNull();
    expect(dialog.textContent).toContain(
      "Joins fix/ws-reconnect-lock with write access in the same worktree, carrying this aside's 2 turns. The aside stays read-only.",
    );
    expect(dialog.textContent).toContain("Allen is editing — this adds a second writer.");

    fireEvent.click(app.getByRole("button", { name: "Hand off" }));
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
        workspace: {
          ...asideStreaming,
          agents: [perseus],
          messages: [
            asideStreaming.messages[0],
            message("r1", {
              agentId: "adv1",
              replyTo: "u1",
              content: "Final recommendation",
              status: "done",
              timestamp: 110,
            }),
          ],
          aside: makeAsideInfo("w1", "m1", {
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
        },
      });
      await Promise.resolve();
    });

    expect(app.container.querySelector(".aside-card")?.textContent).toContain(
      "· Handed off to Perseus",
    );

    // AgentsPanel shows quiet handoff chip on promoted agent.
    const promotedAgent = makeAgent("a2", {
      name: "Perseus",
      isDefault: false,
      handoff: { asideId: "aside-1", text: "...", turnCount: 2 },
    });
    const panelView = render(
      <AgentsPanel
        sessions={[
          workspace("w1", { name: "fix/ws-reconnect-lock", agents: [allen, promotedAgent] }),
        ]}
        project={undefined}
        activeWsId="w1"
        connected
        models={[]}
        actions={agentsActions({}, () => () => {})}
      />,
    );
    const chip = panelView.container.querySelector(".ap-handoff-chip")!;
    expect(chip.textContent).toBe("Aside seed · 2 turns");
    expect(chip.getAttribute("title")).toBe("Seeded from aside hand-off");
  });

  it("jumps to anchor message M and expands collapsed aside on ForwardReference click", () => {
    const allen = makeAgent("a1", { name: "Allen" });
    const perseus = makeAgent("adv1", { name: "Perseus" });
    const ayanami = makeAgent("adv2", { name: "Ayanami" });
    const parent = workspace("w1", { name: "fix-lock", agents: [allen] });
    const collapsedAside = workspace("aside-1", {
      agents: [perseus, ayanami],
      messagesLoaded: false,
      aside: makeAsideInfo("w1", "m1", {
        collapsed: true,
        turnCount: 2,
        latestPreview: "Perseus advice",
      }),
    });

    const app = bootProjectApp([parent], [], "w1", { asides: [collapsedAside] });
    app.history("w1", [
      message("m1", { agentId: "a1", content: "Anchor message", timestamp: 50 }),
      message("m2", {
        kind: "user",
        agentId: null,
        content: "Apply Perseus advice",
        timestamp: 200,
        forwardRef: {
          messageId: "r1",
          workspaceId: "aside-1",
          asideId: "aside-1",
          anchorMessageId: "m1",
          sources: [
            { agentName: "Perseus", agentAvatar: "avatars/Perseus.jpg", messageId: "r1" },
            { agentName: "Ayanami", agentAvatar: "avatars/Ayanami.jpg", messageId: "r2" },
          ],
          fromAgent: "Perseus",
          fromAvatar: "avatars/Perseus.jpg",
          preview: "Perseus: Perseus advice",
        },
      }),
    ]);

    expect(app.container.querySelector(".aside-collapsed")).not.toBeNull();
    const forwardBtn = app.container.querySelector<HTMLButtonElement>("#msg-m2 .forward-ref")!;
    expect(forwardBtn.textContent).toContain("Aside · Perseus · Ayanami");
    expect(forwardBtn.getAttribute("title")).toBe("Jump to anchored message and expand aside");
    fireEvent.click(forwardBtn);

    expect(app.sock.frames("aside_set_collapsed").at(-1)).toMatchObject({
      asideId: "aside-1",
      collapsed: false,
    });
    expect(app.sock.frames("load_messages").some((f) => f.workspaceId === "aside-1")).toBe(true);
    expect(app.container.querySelector("#msg-m1")?.classList.contains("message-highlight")).toBe(
      true,
    );
  });

  it("renders identical aside card and dividers across live frames vs fresh init + workspace_messages snapshot", () => {
    const allen = makeAgent("a1", { name: "Allen" });
    const perseus = makeAgent("adv1", { name: "Perseus" });
    const laffey = makeAgent("adv2", { name: "Laffey" });
    const parent = workspace("w1", { name: "fix-lock", agents: [allen] });
    const anchor = message("m1", { agentId: "a1", content: "Anchor", timestamp: 50 });

    // Live session A
    const liveApp = bootProjectApp([parent], [], "w1");
    liveApp.history("w1", [anchor]);
    const initialAside = workspace("aside-1", {
      agents: [perseus, laffey],
      aside: makeAsideInfo("w1", "m1"),
    });
    const dividerMsg = message("d1", {
      kind: "system",
      agentId: null,
      timestamp: 100,
      asideDivider: {
        kind: "parallel",
        advisorNames: ["Perseus", "Laffey"],
        advisorIds: ["adv1", "adv2"],
      },
    });
    const u1a = message("u1a", {
      kind: "user",
      agentId: null,
      content: "Review",
      timestamp: 110,
      aside: { fanout: "f1", index: 0, included: [] },
    });
    const u1b = message("u1b", {
      kind: "user",
      agentId: null,
      content: "Review",
      timestamp: 111,
      aside: { fanout: "f1", index: 1, included: [] },
    });
    const r1a = message("r1a", {
      agentId: "adv1",
      replyTo: "u1a",
      content: "",
      status: "streaming",
      timestamp: 120,
    });
    const r1b = message("r1b", {
      agentId: "adv2",
      replyTo: "u1b",
      content: "",
      status: "streaming",
      timestamp: 121,
    });
    liveApp.recv({ type: "aside_created", aside: initialAside });
    liveApp.recv({ type: "new_message", workspaceId: "aside-1", message: dividerMsg });
    liveApp.recv({ type: "new_message", workspaceId: "aside-1", message: u1a });
    liveApp.recv({ type: "new_message", workspaceId: "aside-1", message: u1b });
    liveApp.recv({ type: "new_message", workspaceId: "aside-1", message: r1b });
    liveApp.recv({ type: "new_message", workspaceId: "aside-1", message: r1a });
    liveApp.recv({
      type: "stream_event",
      workspaceId: "aside-1",
      messageId: "r1a",
      event: { kind: "text_delta", content: "Perseus answer" },
    });
    liveApp.recv({
      type: "stream_event",
      workspaceId: "aside-1",
      messageId: "r1b",
      event: { kind: "text_delta", content: "Laffey answer" },
    });
    liveApp.recv({
      type: "message_done",
      workspaceId: "aside-1",
      messageId: "r1b",
      status: "done",
      content: "Laffey answer",
    });
    liveApp.recv({
      type: "message_done",
      workspaceId: "aside-1",
      messageId: "r1a",
      status: "done",
      content: "Perseus answer",
    });

    const liveCardText = liveApp.container.querySelector(".aside-card")?.textContent;
    const liveAuthors = [
      ...liveApp.container.querySelectorAll(
        ".aside-card .aside-turn-author, .aside-card .aside-advisor-trigger",
      ),
    ].map((el) => el.textContent);

    resetProjectApp();
    setupProjectApp();

    // Fresh reconnect session B via init + workspace_messages.asides
    const snapshotAside = workspace("aside-1", {
      agents: [perseus, laffey],
      aside: makeAsideInfo("w1", "m1", { turnCount: 3, latestPreview: "Perseus answer" }),
    });
    const snapApp = bootProjectApp([parent], [], "w1", { asides: [snapshotAside] });
    snapApp.recv({
      type: "workspace_messages",
      workspaceId: "w1",
      messages: [anchor],
      hasMore: false,
      asides: [
        {
          type: "workspace_messages",
          workspaceId: "aside-1",
          messages: [
            dividerMsg,
            u1a,
            u1b,
            { ...r1b, status: "done", content: "Laffey answer" },
            { ...r1a, status: "done", content: "Perseus answer" },
          ],
          hasMore: false,
        },
      ],
    });

    const snapCardText = snapApp.container.querySelector(".aside-card")?.textContent;
    const snapAuthors = [
      ...snapApp.container.querySelectorAll(
        ".aside-card .aside-turn-author, .aside-card .aside-advisor-trigger",
      ),
    ].map((el) => el.textContent);

    expect(snapAuthors).toEqual(["You", "Perseus", "Laffey"]);
    expect(snapAuthors).toEqual(liveAuthors);
    expect(snapCardText).toBe(liveCardText);
  });

  it("paginates older aside messages when hasMore is true and bundles both on-page and off-page advisors", () => {
    const allen = makeAgent("a1", { name: "Allen" });
    const perseus = makeAgent("adv1", { name: "Perseus", color: "#C0C0C0" });
    const laffey = makeAgent("adv2", { name: "Laffey", color: "#D8A0D8" });
    const parent = workspace("w1", { name: "fix-lock", agents: [allen] });

    // Perseus's latest reply (r-old) fell outside the newest loaded page and exists only in lastReplyByAdvisor.
    const aside = workspace("aside-1", {
      agents: [perseus, laffey],
      messagesLoaded: true,
      hasMore: true,
      messages: [
        message("u1", { kind: "user", agentId: null, content: "Turn 1", timestamp: 200 }),
        message("r1", { agentId: "adv2", replyTo: "u1", content: "Laffey turn 1", timestamp: 210 }),
        message("u2", { kind: "user", agentId: null, content: "Turn 2", timestamp: 220 }),
        message("r2", { agentId: "adv2", replyTo: "u2", content: "Laffey turn 2", timestamp: 230 }),
        message("u3", { kind: "user", agentId: null, content: "Turn 3", timestamp: 240 }),
        message("r3", {
          agentId: "adv2",
          replyTo: "u3",
          content: "Laffey latest on-page",
          timestamp: 250,
        }),
      ],
      aside: makeAsideInfo("w1", "m1", {
        turnCount: 10,
        latestPreview: "Laffey latest on-page",
        lastReplyByAdvisor: {
          Perseus: {
            messageId: "r-old",
            agentId: "adv1",
            agentName: "Perseus",
            model: "claude-opus-5-5",
            timestamp: 100,
            preview: "Perseus off-page conclusion",
          },
          Laffey: {
            messageId: "r3",
            agentId: "adv2",
            agentName: "Laffey",
            model: "claude-sonnet-5-5",
            timestamp: 250,
            preview: "Laffey latest on-page",
          },
        },
      }),
    });

    const app = bootProjectApp([parent], [], "w1", { asides: [aside] });
    app.history("w1", [message("m1", { agentId: "a1", content: "Anchor", timestamp: 50 })]);

    // Fold label reflects total older turns (10 - 4 visible = 6) rather than just 2 loaded older turns.
    const foldToggle = app.getByRole("button", { name: "▸ 6 earlier turns" });
    fireEvent.click(foldToggle);

    const loadOlderBtn = app.getByRole("button", {
      name: "Load earlier turns",
    }) as HTMLButtonElement;
    expect(loadOlderBtn.disabled).toBe(false);
    fireEvent.click(loadOlderBtn);

    expect(app.sock.frames("load_messages").at(-1)).toMatchObject({
      type: "load_messages",
      workspaceId: "aside-1",
      before: 200,
      limit: 200,
    });
    // ClientStore sets loadingOlder: true while request is in flight.
    expect((app.getByRole("button", { name: "Loading…" }) as HTMLButtonElement).disabled).toBe(
      true,
    );

    // Clicking Quote all includes BOTH Perseus (from lastReplyByAdvisor) and Laffey (from messages).
    fireEvent.click(app.getByRole("button", { name: "Quote all" }));
    const chips = [...app.container.querySelectorAll(".quote-bundle-chip")].map(
      (el) => el.textContent,
    );
    expect(chips).toHaveLength(2);
    expect(chips.some((t) => t?.includes("Perseus"))).toBe(true);
    expect(chips.some((t) => t?.includes("Laffey"))).toBe(true);

    const textarea = app.container.querySelector<HTMLTextAreaElement>("textarea.chat-input")!;
    fireEvent.change(textarea, { target: { value: "Apply both conclusions" } });
    fireEvent.click(app.getByRole("button", { name: "Send" }));
    const sendFrame = app.sock.frames("send_message").at(-1)!;
    expect(sendFrame.quote).toMatchObject({
      asideId: "aside-1",
      sources: [
        expect.objectContaining({
          agentId: "adv1",
          agentName: "Perseus",
          messageId: "r-old",
          content: "Perseus off-page conclusion",
        }),
        expect.objectContaining({
          agentId: "adv2",
          agentName: "Laffey",
          messageId: "r3",
          content: "Laffey latest on-page",
        }),
      ],
    });
  });
});
