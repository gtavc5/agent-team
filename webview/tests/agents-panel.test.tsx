import { openAgents } from "./helpers/appTestKit";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { fireEvent, within } from "@testing-library/react";
import type { AgentInfo, ModelOption, Objective, Project, Workspace } from "../src/domain/client";
import { renderAgents } from "./helpers/agentsPanel";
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
