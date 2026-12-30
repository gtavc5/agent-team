import { openAgents } from "./helpers/appTestKit";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { fireEvent, within } from "@testing-library/react";
import type { AgentInfo, ModelOption, Objective, Project, Workspace } from "../src/domain/client";
import { renderAgents } from "./helpers/agentsPanel";
import { AgentsPanel } from "../src/panels/AgentsPanel";
import { agent as makeAgent } from "./helpers/fixtures";
import panelFixture from "./fixtures/agents-panel-sessions.json";
import { receive } from "./helpers/stateTestKit";
import { bootProjectApp, stubAppSocket } from "./helpers/projectApp";
const model = (id: string, label: string, fields: Partial<ModelOption> = {}): ModelOption => ({
  id,
  label,
  backend: "pi",
  ...fields,
});
const NOW = Date.now();
const agent = (id: string, over: Partial<AgentInfo> = {}) =>
  makeAgent(id, { name: id, model: "claude-opus-5-5[1m]", color: "#fff", ...over });
// The fixture stores session times relative to the test clock.
const [lead, w1, w2, other] = (panelFixture.sessions as Workspace[]).map((session) => ({
  ...session,
  createdAt: NOW + session.createdAt,
  lastMessageAt: NOW + session.lastMessageAt!,
  ...(session.archivedAt == null ? {} : { archivedAt: NOW + session.archivedAt }),
}));
const ws = (id: string, fields: Partial<Workspace>) => ({
  ...other,
  id,
  name: id,
  cwd: `/home/me/work/${id}`,
  ...fields,
});
const project: Project = {
  ...panelFixture.project,
  objectives: (panelFixture.project.objectives as Objective[]).map((objective) => ({
    ...objective,
    updatedAt: NOW,
  })),
};

it("shows decisions on folded running workers, separates review and never reports missing checks as passing", () => {
  const pr = {
    number: 42,
    url: "https://example.org/42",
    state: "open" as const,
    title: "Fix",
    draft: false,
    checks: null,
  };
  const working = ws("busy", {
    agents: [agent("a", { state: "working", busy: true })],
    pendingDecision: true,
    pr,
  });
  const idle = ws("reviewer", { agents: [agent("b")], needsReview: true, pr: null });
  const { container, actions } = renderAgents([working, idle], {
    overview: true,
    pendingDialogs: [
      {
        workspaceId: working.id,
        agentId: "a",
        processGeneration: 1,
        requestId: "question",
        method: "questions",
        title: "Choose",
        createdAt: NOW,
        expiresAt: NOW + 60_000,
        timeoutMs: 60_000,
        questions: [{ id: "q", question: "Which mode?", options: [{ label: "Quick" }] }],
      },
    ],
  });
  const busy = within(within(container).getByRole("region", { name: working.name }));
  expect(busy.getByText("decision")).toBeTruthy();
  expect(busy.getByText("Which mode?")).toBeTruthy();
  expect(busy.getByText("Quick")).toBeTruthy();
  expect(busy.getByLabelText("Time remaining").textContent).toMatch(/s left/);
  expect(busy.getByRole("link").textContent).toContain("#42");
  expect(busy.getByText("Checks unavailable")).toBeTruthy();
  fireEvent.click(busy.getByRole("button", { name: "Open & answer" }));
  expect(actions.onOpen).toHaveBeenCalledWith(working.id);
  const review = within(within(container).getByRole("region", { name: idle.name }));
  expect(review.getByText("Your review")).toBeTruthy();
  expect(review.queryByRole("link")).toBeNull();
});

it("offers Set as default only on eligible standby agents in a Chat", () => {
  const primary = agent("Laffey");
  const standby = agent("Ayanami", { isDefault: false });
  const chat = ws("Chat", { agents: [primary, standby] });
  const { container, rerender, actions } = renderAgents([chat]);
  const panel = within(container);
  const show = (session: Workspace, owner?: Project) =>
    rerender(
      <AgentsPanel
        sessions={[session]}
        project={owner}
        activeWsId={session.id}
        connected
        models={[]}
        actions={actions}
      />,
    );
  const selectDefault = () => panel.queryByText("Set as default", { selector: "button" });
  expect(selectDefault()?.closest('[role="group"]')?.getAttribute("aria-label")).toBe(
    "Actions for Ayanami",
  );
  expect(panel.queryByRole("img", { name: /^Primary Lead/ })).toBeNull();
  show({ ...chat, agents: [standby] });
  expect(selectDefault()).toBeNull();
  show({ ...chat, archivedAt: NOW });
  expect(selectDefault()).toBeNull();
  show(chat, { ...project, status: "sealed" });
  expect(selectDefault()).toBeNull();
});

describe("the agents panel in the app", () => {
  beforeEach(stubAppSocket);
  afterEach(() => vi.unstubAllGlobals());
  const sessionCard = (name: string) => within(document.body).queryByRole("region", { name })!;
  const bootGoalCard = async (agent: AgentInfo) => {
    const used = ws("w1", { name: "modules", projectLink: w1.projectLink, agents: [agent] });
    const app = bootProjectApp([lead, used, w2], [project], "w1");
    await openAgents();
    return app;
  };
  const card = () => sessionCard("modules");
  it("moves the primary Lead mark on live default updates without renaming either agent", async () => {
    const primary = agent("Laffey");
    const standby = agent("Ayanami", { isDefault: false });
    const session = { ...lead, agents: [primary, standby] };
    const app = bootProjectApp([session], [project], session.id);
    await openAgents();
    const panel = within(sessionCard(session.name));
    const label = "Primary Lead — receives worker reports and project messages";
    const checkMark = (name: string) => {
      const mark = panel.getByRole("img", { name: label });
      expect(mark.title).toBe(label);
      expect(mark.previousElementSibling?.textContent).toBe(name);
    };
    checkMark(primary.name);
    fireEvent.click(panel.getByRole("button", { name: /^Unfold / }));
    checkMark(primary.name);
    const actions = (name: string) =>
      panel.getByLabelText(`Actions for ${name}`, { selector: "[popover]" });
    const setPrimary = { selector: "button" };
    const actionName = "Set as primary Lead";
    expect(within(actions(primary.name)).queryByText(actionName, setPrimary)).toBeNull();
    const standbyActions = actions(standby.name);
    // jsdom has no native popover API.
    standbyActions.hidePopover = vi.fn();
    fireEvent.click(within(standbyActions).getByText(actionName, setPrimary));
    expect(app.sock.frames("set_default_agent")).toEqual([
      { type: "set_default_agent", workspaceId: session.id, agentId: standby.id },
    ]);
    checkMark(primary.name);
    for (const agent of [
      { ...primary, isDefault: false },
      { ...standby, isDefault: true },
    ]) {
      app.recv({ type: "agent_updated", workspaceId: session.id, agent });
    }
    checkMark(standby.name);
    expect(panel.getByText(primary.name, { exact: true })).toBeTruthy();
    expect(panel.getByText(standby.name, { exact: true })).toBeTruthy();
    expect(within(actions(primary.name)).getByText(actionName, setPrimary)).toBeTruthy();
    expect(within(actions(standby.name)).queryByText(actionName, setPrimary)).toBeNull();
    app.unmount();
  });
  it("shows a Codex goal live via agent_updated and matches a fresh snapshot", async () => {
    const initial = agent("codex", { model: "gpt-6-astra", goal: null });
    const active = { ...initial, goal: "Ship Slice 1" };
    const cleared = { ...initial, goal: null };
    const live = await bootGoalCard(initial);
    expect(within(card()).queryByText(/Ship Slice 1/)).toBeNull();
    receive(live.sock, { type: "agent_updated", workspaceId: "w1", agent: active });
    expect(within(card()).getByText(/Ship Slice 1/)).toBeTruthy();
    receive(live.sock, { type: "agent_updated", workspaceId: "w1", agent: cleared });
    expect(within(card()).queryByText(/Ship Slice 1/)).toBeNull();
    live.unmount();

    const fresh = await bootGoalCard(active);
    expect(within(card()).getByText(/Ship Slice 1/)).toBeTruthy();
    fresh.unmount();
  });
});

describe("switching an agent's model", () => {
  const models = [
    model("claude-opus-5-5", "Claude Opus 5.5"),
    model("gpt-6-astra", "GPT-6 Astra", { backend: "codex" }),
  ];
  it("opens Codex setup from the inline switcher when Codex CLI is available but signed out", () => {
    const onOpenCodexSetup = vi.fn();
    const emptyAgent = agent("a", { model: "claude-opus-5-5", canSwitchBackend: true });
    const { container, actions } = renderAgents([ws("s", { agents: [emptyAgent] })], {
      models,
      codexAuth: {
        cliAvailable: true,
        authenticated: false,
        status: "unauthenticated",
        checkedAt: 1,
      },
      onOpenCodexSetup,
    });
    fireEvent.click(within(container).getByRole("combobox", { name: "a's model" }));
    const listbox = within(container).getByRole("listbox");
    const codexGroup = within(listbox).getByRole("group", { name: "Codex" });
    expect(within(codexGroup).queryByRole("option", { name: "GPT-6 Astra" })).toBeNull();
    fireEvent.click(within(codexGroup).getByRole("option", { name: "Codex (not signed in)" }));
    expect(onOpenCodexSetup).toHaveBeenCalledOnce();
    expect(actions.onSetModel).not.toHaveBeenCalled();
  });
});

describe("worker and lead role tags in AgentsPanel", () => {
  const ISOLATED_LABEL =
    "Isolated — sees only its own task: none of the board, notes, issues or other sessions";
  const UNREPORTED_LABEL = "Not reporting to lead";
  const COMBINED_LABEL = "Isolated and not reporting to lead — sees only its own task";

  it("keeps lead text unchanged, normal worker blank, and renders monochrome SVG icons for isolated/unreported states", () => {
    const sessions = [
      ws("lead-plain", {
        name: "Coordinator",
        projectLink: { projectId: project.id, role: "lead" },
        agents: [agent("a-lead")],
      }),
      ws("lead-named", {
        name: "clice · lead",
        projectLink: { projectId: project.id, role: "lead" },
        agents: [agent("a-lead2")],
      }),
      ws("normal-worker", {
        name: "Normal worker",
        projectLink: { projectId: project.id, role: "worker" },
        agents: [agent("a-norm")],
      }),
      ws("isolated-worker", {
        name: "Sandbox worker",
        projectLink: { projectId: project.id, role: "worker", isolated: true },
        agents: [agent("a-iso")],
      }),
      ws("unreported-worker", {
        name: "Private worker",
        projectLink: { projectId: project.id, role: "worker", unreported: true },
        agents: [agent("a-unrep")],
      }),
      ws("both-worker", {
        name: "Private sandbox",
        projectLink: { projectId: project.id, role: "worker", isolated: true, unreported: true },
        agents: [agent("a-both")],
      }),
    ];
    const { container } = renderAgents(sessions, { overview: true, project });
    const card = (name: string) => within(container).getByRole("region", { name });

    const leadPlain = card("Coordinator");
    const leadTag = leadPlain.querySelector(".ap-session-name .task-role-tag");
    expect(leadTag?.textContent).toBe("lead");
    expect(leadTag?.querySelector("svg")).toBeNull();

    const leadNamed = card("clice · lead");
    expect(leadNamed.querySelector(".ap-session-name .task-role-tag")).toBeNull();

    const normal = card("Normal worker");
    expect(normal.querySelector(".ap-session-name .task-role-tag")).toBeNull();

    const cases = [
      ["Sandbox worker", ISOLATED_LABEL, "task-role-isolated"],
      ["Private worker", UNREPORTED_LABEL, "task-role-unreported"],
      ["Private sandbox", COMBINED_LABEL, "task-role-isolated-unreported"],
    ] as const;

    for (const [name, label, kindClass] of cases) {
      const region = card(name);
      const icon = within(region).getByRole("img", { name: label });
      expect(icon.classList.contains("task-role-icon")).toBe(true);
      expect(icon.classList.contains(kindClass)).toBe(true);
      expect(icon.getAttribute("title")).toBe(label);
      expect(icon.textContent).toBe("");
      const svg = icon.querySelector("svg");
      expect(svg).not.toBeNull();
      expect(svg?.getAttribute("aria-hidden")).toBe("true");
      expect(svg?.getAttribute("viewBox")).toBe("0 0 64 64");
      expect(svg?.getAttribute("fill")).toBe("currentColor");
      expect(svg?.querySelector("mask")).toBeNull();
      expect(svg?.innerHTML).not.toMatch(/#[0-9a-f]{3,8}|rgb\(/i);
    }
  });
});
