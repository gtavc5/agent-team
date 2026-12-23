import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it } from "vitest";
import { resetLocaleForTests, setLocaleOverride } from "../src/ui/i18n";
import { Sidebar } from "../src/sidebar/Sidebar";
import type { Workspace } from "../src/domain/client";
import { initFrame } from "./fakeSocket";
import { renderAgents } from "./helpers/agentsPanel";
import { agent, workspace } from "./helpers/fixtures";
import {
  bootProjectApp,
  cliceProject,
  cliceSessions,
  resetProjectApp,
  stubAppSocket,
} from "./helpers/projectApp";
import { sidebarProps } from "./helpers/sidebar";
import { mountServerHook, receive } from "./helpers/stateTestKit";

const now = 1_800_000_000_000;
const project = cliceProject(now);
const { lead } = cliceSessions(now);
const prompt = "Confirm API name?";
const worker = (id: string, fields: Partial<Workspace> = {}) =>
  workspace(id, {
    projectLink: { projectId: project.id, role: "worker" },
    awaitsUser: true,
    agents: [agent(id)],
    ...fields,
  });
const waiting = worker("w1", { name: "modules", awaitsUserPrompt: prompt });
beforeEach(stubAppSocket);
afterEach(() => {
  cleanup();
  resetLocaleForTests();
  resetProjectApp();
});

it("localizes the sidebar your-turn badge without inventing a missing prompt", () => {
  render(
    <Sidebar
      {...sidebarProps({
        workspaces: [lead, waiting, worker("blank")],
        projects: [project],
        activeWsId: lead.id,
      })}
    />,
  );
  const badge = (name: string) =>
    within(screen.getByTitle(name).closest<HTMLElement>(".task-item")!)
      .getByText("Your turn")
      .closest<HTMLElement>(".session-attention")!;
  const hasPrompt = badge("modules");
  expect(hasPrompt.title).toBe(`Your turn: ${prompt}`);
  expect(badge("blank").getAttribute("title")).toBeNull();
  act(() => setLocaleOverride("zh-CN"));
  expect(hasPrompt.title).toBe(`轮到你：${prompt}`);
  expect(hasPrompt.textContent).toBe("轮到你");
});
it("places the actionable question after the folded session brief", () => {
  const { actions } = renderAgents([lead, waiting], { project, overview: true });
  const tag = screen.getByText("your turn");
  expect(tag.title).toBe(`Your turn: ${prompt}`);
  const preview = screen.getByRole("button", { name: prompt });
  expect(preview.title).toBe(prompt);
  expect(preview.textContent).toBe(prompt);
  expect(preview.previousElementSibling?.className).toBe("ap-fold");
  fireEvent.click(preview);
  expect(actions.onOpen).toHaveBeenCalledWith("w1");
  act(() => setLocaleOverride("zh-CN"));
  expect(tag.title).toBe(`轮到你：${prompt}`);
  expect(tag.textContent).toBe("待回复");
});
it("does not offer empty, stale, busy or archived questions", () => {
  const sessions = [
    worker("absent"),
    worker("blank", { awaitsUserPrompt: "  " }),
    worker("stale", { awaitsUser: false, awaitsUserPrompt: prompt }),
    worker("busy", { agents: [agent("a", { state: "working" })], awaitsUserPrompt: prompt }),
    worker("archived", { archivedAt: now, awaitsUserPrompt: prompt }),
  ];
  const { container } = renderAgents(sessions, { project });
  expect(container.querySelectorAll(".ap-awaits-prompt")).toHaveLength(0);
  expect(container.querySelector('[aria-label="absent"] .awaits-tag')?.getAttribute("title")).toBe(
    "Waiting for your reply",
  );
});
it("clears the prompt when the authoritative workspace update omits it", () => {
  const { sock, result } = mountServerHook(initFrame([waiting]));
  const session = () => result.current.getState().workspaces[0];
  expect(session().awaitsUserPrompt).toBe(prompt);
  receive(sock, { type: "workspace_updated", workspace: worker("w1", { awaitsUser: false }) });
  expect(session().awaitsUser).toBe(false);
  expect(session().awaitsUserPrompt).toBeUndefined();
});
it("opens the waiting worker from the lead's Agents panel", async () => {
  bootProjectApp([lead, waiting], [project], lead.id);
  fireEvent.click(document.querySelector(".agents-chip")!);
  fireEvent.click(await screen.findByRole("button", { name: prompt }));
  expect(localStorage.getItem("activeWsId")).toBe(waiting.id);
});
