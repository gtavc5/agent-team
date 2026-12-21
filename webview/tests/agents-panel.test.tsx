import { openAgents } from "./helpers/appTestKit";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { fireEvent, within, act } from "@testing-library/react";
import { scopeSessions, scopeSummary } from "../src/workspace/agents";
import type { AgentInfo, ModelOption, Objective, Project, Workspace } from "../src/domain/client";
import { renderAgents } from "./helpers/agentsPanel";
import { agent as makeAgent, message, newMessageFrame } from "./helpers/fixtures";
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

describe("panel scope", () => {
  it("covers the project's sessions, lead first, or the open workspace alone", () => {
    const all = [other, w2, w1, lead];
    expect(scopeSessions(w1, all, project).map((w) => w.id)).toEqual(["lead", "w1", "w2"]);
    expect(scopeSessions(other, all, undefined).map((w) => w.id)).toEqual(["other"]);
    expect(scopeSessions(undefined, all, undefined)).toEqual([]);
  });
});

describe("AgentsPanel", () => {
  it("shows the active worker's checkout, task and context", () => {
    const { container } = renderAgents([lead, w1, w2], { project, activeWsId: w1.id });
    const modules = container.querySelector<HTMLElement>('[aria-label="modules"]')!;
    expect(scopeSummary([lead, w1, w2], project)).toBe("clice — 2 sessions, 1 working");
    const checkout = within(modules).getByRole("button", { name: "w1" });
    expect(checkout.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(checkout);
    expect(checkout.getAttribute("aria-expanded")).toBe("true");
    for (const text of [
      "feat/modules",
      "2 changed",
      "running tests",
      "opus 5.5 [1m]",
      "high",
      "85% / 1M",
    ]) {
      expect(within(modules).getByText(text)).toBeTruthy();
    }
    expect(modules.querySelector(".ap-work .ap-work-title")!.textContent).toBe("C++20 modules");
    expect(modules.querySelector(".ap-work .ap-task")!.textContent).toBe("scan imports");
    expect(within(modules).getByRole("meter", { name: "kisara's context" }).title).toContain(
      (850000).toLocaleString(),
    );
    expect(modules.className).toContain("active");
  });
});
describe("the agents panel in the app", () => {
  beforeEach(stubAppSocket);
  afterEach(() => vi.unstubAllGlobals());
  const boot = (active = "lead", workspaces = [lead, w1, w2]) =>
    bootProjectApp(workspaces, [project], active);
  const sessionCard = (name: string) => within(document.body).queryByRole("region", { name })!;
  it("opens from the header and stops the worker, not the open lead", async () => {
    const { sock } = boot("lead", [lead, w1, w2, other]);
    await openAgents();
    expect(sessionCard("other")).toBeNull();
    expect(within(sessionCard("clice · lead")).queryByRole("button", { name: "Stop" })).toBeNull();
    fireEvent.click(within(sessionCard("modules")).getByRole("button", { name: "Stop" }));
    expect(
      sock.frames().filter((frame) => frame.type === "interrupt" || frame.type === "abort"),
    ).toEqual([{ type: "interrupt", workspaceId: "w1" }]);
  });

  const usedContext = { tokens: 96_000, window: 1_000_000 };
  const bootContextCard = async (agent: AgentInfo, active = "w1") => {
    const used = ws("w1", { name: "modules", projectLink: w1.projectLink, agents: [agent] });
    const app = boot(active, [lead, used, w2]);
    await openAgents();
    return app;
  };
  const card = () => sessionCard("modules");
  const foldContextCard = () => {
    fireEvent.click(within(card()).getByRole("button", { name: /^(Fold|Unfold) / }));
    return card().querySelector(".ap-brief")!.textContent;
  };

  it.each([undefined, null])("matches a fresh snapshot after clearing to %s", async (context) => {
    const original = agent("kisara", { context: usedContext });
    const updated = { ...original, context };
    if (context === undefined) delete updated.context;
    const live = await bootContextCard(original);
    expect(sessionCard("clice · lead")).toBeNull();
    expect(within(card()).queryByRole("button", { name: /^(Fold|Unfold) / })).toBeNull();
    expect(card().querySelector(".ap-context")?.textContent).toBe("10% / 1M");
    receive(live.sock, { type: "agent_updated", workspaceId: "w1", agent: updated });
    if (context === undefined) {
      receive(
        live.sock,
        newMessageFrame(
          "w1",
          message("sys-1", {
            kind: "system",
            agentId: "kisara",
            content: "A **kisara** context cleared",
            timestamp: NOW,
          }),
        ),
      );
    }
    const expected = context === null ? "ctx unknown" : undefined;
    const contextLine = () => card().querySelector(".ap-context")?.textContent;
    expect(contextLine()).toBe(expected);
    live.unmount();
    const overviewLive = await bootContextCard(updated, "lead");
    expect(card().querySelector(".ap-brief")!.textContent).toContain("kisara");
    fireEvent.click(within(card()).getByRole("button", { name: /^(Fold|Unfold) / }));
    expect(contextLine()).toBe(expected);
    const brief = foldContextCard();
    overviewLive.unmount();
    await bootContextCard(updated, "lead");
    expect(card().querySelector(".ap-brief")!.textContent).toBe(brief);
  });

  it("shows a Codex goal live via agent_updated and matches a fresh snapshot", async () => {
    const initial = agent("codex", { model: "gpt-6-astra", goal: null });
    const active = { ...initial, goal: "Ship Slice 1" };
    const cleared = { ...initial, goal: null };
    const live = await bootContextCard(initial);
    expect(within(card()).queryByText(/Ship Slice 1/)).toBeNull();
    receive(live.sock, { type: "agent_updated", workspaceId: "w1", agent: active });
    expect(within(card()).getByText(/Ship Slice 1/)).toBeTruthy();
    receive(live.sock, { type: "agent_updated", workspaceId: "w1", agent: cleared });
    expect(within(card()).queryByText(/Ship Slice 1/)).toBeNull();
    live.unmount();

    const fresh = await bootContextCard(active);
    expect(within(card()).getByText(/Ship Slice 1/)).toBeTruthy();
    fresh.unmount();
  });

  it("hides unloaded context on archive and keeps a single archived session directly restorable", async () => {
    const baseAgent = agent("kisara", { context: null });
    const { sock } = await bootContextCard(baseAgent);
    expect(card().querySelector(".ap-context")!.textContent).toBe("ctx unknown");

    receive(sock, { type: "workspace_archived", workspaceId: "w1", archivedAt: NOW + 1000 });
    expect(document.querySelector(".ap-archived")).toBeNull();
    expect(within(card()).getByRole("button", { name: "Restore" })).toBeTruthy();
    expect(card().querySelector(".ap-context")).toBeNull();
    expect(card().textContent).not.toContain("ctx unknown");

    act(() => {
      sock.receive({ type: "workspace_unarchived", workspaceId: "w1" });
      sock.receive({
        type: "agent_updated",
        workspaceId: "w1",
        agent: { ...baseAgent, context: usedContext },
      });
    });
    expect(card().querySelector(".ap-context")!.textContent).toBe("10% / 1M");
  });
});

describe("switching an agent's model and effort", () => {
  const five = ["low", "medium", "high", "xhigh", "max"];
  const models = [
    model("claude-opus-5-5", "Opus 5.5", { effortLevels: five }),
    model("claude-fable-5-1", "Fable 5.1", { effortLevels: five }),
    model("gpt-6-astra", "GPT-6 Astra", {
      backend: "codex",
      effortLevels: ["low", "high"],
      defaultEffort: "high",
    }),
    model("gpt-5.6-sol", "GPT-5.6 Sol", { backend: "codex", effortLevels: ["low"] }),
    model("cursor/composer-2.5", "Composer", { effortLevels: [] }),
    model("agy/gemini-4-carbon", "Gemini 4 Carbon", { effortLevels: ["low", "medium", "high"] }),
    model("agy/gemini-3.8-flash", "Gemini 3.8 Flash", { effortLevels: ["low", "medium", "high"] }),
  ];
  const renderModelAgent = (agent: AgentInfo, connected = true, available = models) =>
    renderAgents([ws("s", { agents: [agent] })], { connected, models: available });
  const modelSelect = (root: ParentNode) =>
    root.querySelector<HTMLSelectElement>(".ap-model:not(.ap-effort)")!;
  const effortSelect = (root: ParentNode) => root.querySelector<HTMLSelectElement>(".ap-effort");
  const options = (el: HTMLSelectElement) => [...el.options].map((o) => o.textContent);

  it("offers both backends when the server says the session is empty", () => {
    const emptyAgent = agent("a", { model: "claude-opus-5-5", canSwitchBackend: true });
    const { container, actions } = renderModelAgent(emptyAgent);
    const select = container.querySelector(".ap-model") as HTMLSelectElement;
    expect([...select.options].map((o) => o.value)).toEqual(models.map((m) => m.id));
    fireEvent.change(select, { target: { value: "gpt-6-astra" } });
    expect(actions.onSetModel).toHaveBeenCalledWith("s", "a", "gpt-6-astra");
  });
  it("moves a Codex thread between Codex models, and offers nothing while offline", () => {
    const { container, actions } = renderModelAgent(agent("c", { model: "gpt-6-astra" }));
    const select = modelSelect(container);
    expect(options(select)).toEqual(["gpt 6 astra", "gpt 5.6 sol"]);
    fireEvent.change(select, { target: { value: "gpt-5.6-sol" } });
    expect(actions.onSetModel).toHaveBeenCalledWith("s", "c", "gpt-5.6-sol");
    expect(
      renderModelAgent(agent("a", { model: "claude-opus-5-5" }), false).container.querySelector(
        ".ap-model",
      ),
    ).toBeNull();
  });

  it("offers the model's effort levels, its default while none is set", () => {
    const { container, actions } = renderModelAgent(
      agent("c", { model: "gpt-6-astra", effortLevels: ["low", "high"] }),
    );
    const select = effortSelect(container)!;
    expect(options(select)).toEqual(["default (high)", "low", "high"]);
    fireEvent.change(select, { target: { value: "low" } });
    expect(actions.onSetEffort).toHaveBeenCalledWith("s", "c", "low");
  });

  it.each([
    ["claude-opus-5-5", "max", five, five],
    ["gpt-6-astra", "xhigh", ["low", "high"], ["xhigh", "low", "high"]],
  ] as const)(
    "keeps %s effort %s selected even if its model lost the level",
    (model, effort, levels, labels) => {
      const { container } = renderModelAgent(
        agent("a", { model, effort, effortLevels: [...levels] }),
      );
      const select = effortSelect(container)!;
      expect(options(select)).toEqual(labels);
      expect(select.value).toBe(effort);
    },
  );

  it.each([[], ["off"]].map((levels) => ({ levels })))(
    "hides effort selection for $levels",
    ({ levels }) => {
      const { container } = renderModelAgent(
        agent("k", { model: "cursor/composer-2.5", effortLevels: levels }),
      );
      expect(effortSelect(container)).toBeNull();
    },
  );
});
