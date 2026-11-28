import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, fireEvent } from "@testing-library/react";
import { groupWorkspaces } from "../src/sidebar/groups";
import { Sidebar, type SidebarProps } from "../src/sidebar/Sidebar";
import { MessageItem } from "../src/chat/messages";
import type { Message, Workspace } from "../src/state/useServer";
import { initFrame, messagePage } from "./fakeSocket";
import { renderCreateDialog } from "./helpers/appTestKit";
import { agent, message, workspace } from "./helpers/fixtures";
import { cliceProject, cliceSessions, stubAppSocket } from "./helpers/projectApp";
import { mountServerHook, receive } from "./helpers/stateTestKit";
import { sidebarProps as makeSidebarProps } from "./helpers/sidebar";

const NOW = 1_800_000_000_000;

const ws = (id: string, over: Partial<Workspace> = {}) =>
  workspace(id, { git: null, pr: null, createdAt: NOW - 5000, lastMessageAt: NOW - 5000, ...over });
const project = cliceProject(NOW);
const { lead, worker: workerSession } = cliceSessions(NOW);
const worker = { ...workerSession, lastMessageAt: NOW - 1000 };

describe("project groups", () => {
  it("fold a project's sessions under it wherever they work, lead first, projects on top", () => {
    const groups = groupWorkspaces([ws("other", { lastMessageAt: NOW }), worker, lead], [project]);
    expect(groups.map((g) => g.label)).toEqual(["clice", "repo"]);
    expect(groups[0].project).toBe(project);
    expect(groups[0].workspaces.map((w) => w.id)).toEqual(["lead", "w1"]);
  });

  const sidebarProps = () =>
    makeSidebarProps(
      {
        workspaces: [lead, worker],
        projects: [project],
        activeWsId: "lead",
        now: NOW,
        onDeleteProject: vi.fn(),
      },
      () => vi.fn(),
    );

  it("starts a new session in the project root without opening the lead", () => {
    const props = sidebarProps();
    const { getByTitle } = render(<Sidebar {...props} />);
    fireEvent.click(getByTitle("New session in clice"));
    expect(props.onCreateIn).toHaveBeenCalledWith("/repo/clice");
    expect(props.onSelect).not.toHaveBeenCalled();
  });

  it("shows an authoritative user wait even when the session is open or a dialog holds an active turn", () => {
    const working = { ...worker, awaitsUser: true, agents: [agent("a", { state: "working" })] };
    const props = { ...sidebarProps(), activeWsId: worker.id };
    const { getByText, queryByText, rerender } = render(
      <Sidebar {...props} workspaces={[lead, working]} />,
    );
    expect(getByText("Your turn")).toBeTruthy();
    rerender(<Sidebar {...props} />);
    expect(queryByText("Your turn")).toBeNull();
  });

  it("summarizes lead and worker attention on a collapsed row without expanding it", () => {
    const active = ws("w3", {
      projectLink: { projectId: "p1", role: "worker" },
      awaitsUser: true,
    });
    const props = {
      ...sidebarProps(),
      activeWsId: active.id,
      groupOverrides: { "project:p1": false },
      workspaces: [
        { ...lead, unread: 2 },
        { ...worker, awaitsUser: true, unread: 8 },
        ws("w2", { projectLink: { projectId: "p1", role: "worker" }, unread: 3 }),
        active,
      ],
    };
    const { container, getByRole } = render(<Sidebar {...props} />);
    const header = container.querySelector(".ws-group-project")!;
    const summary = getByRole("status", { name: "clice: 2 need you · 2 unread" });
    expect(summary.textContent).toBe("2 need you · 2 unread");
    expect(header.querySelector(".ws-group-count")).toBeNull();
    expect(container.querySelector(".ws-group-items")).toBeNull();
    expect(props.onToggleGroup).not.toHaveBeenCalled();
  });

  it("fold from anywhere on the row when the lead is gone", () => {
    const props = { ...sidebarProps(), workspaces: [worker], activeWsId: "w1" };
    const { container } = render(<Sidebar {...props} />);
    fireEvent.click(container.querySelector(".ws-group-project")!);
    expect(props.onToggleGroup).toHaveBeenCalledWith("project:p1", false);
    expect(props.onSelect).not.toHaveBeenCalled();
  });
});

describe("messages from the project", () => {
  const msg = (from: Message["from"]) =>
    message("m", { kind: "user", agentId: null, content: "fix it", timestamp: NOW, from });

  it("name the lead as the sender and open it on click", () => {
    const onOpen = vi.fn();
    const { getByText, queryByText } = render(
      <MessageItem
        msg={msg({ workspaceId: "lead", name: "lead", role: "lead" })}
        agents={[]}
        onOpenWorkspace={onOpen}
      />,
    );
    expect(queryByText("You")).toBeNull();
    fireEvent.click(getByText("Lead"));
    expect(onOpen).toHaveBeenCalledWith("lead");
  });
});

describe("project frames", () => {
  beforeEach(stubAppSocket);
  afterEach(() => vi.unstubAllGlobals());

  it("unlink sessions and drop a deleted project, keeping loaded history", () => {
    const { result, sock } = mountServerHook(initFrame([lead, worker], { projects: [project] }));
    const history = message("m", { kind: "user", agentId: null, content: "hi", timestamp: NOW });
    receive(sock, messagePage("w1", [history]));
    expect(result.current.projects).toEqual([project]);
    receive(sock, { type: "workspace_updated", workspace: { ...worker, projectLink: undefined } });
    receive(sock, { type: "project_deleted", projectId: "p1" });
    const w1 = result.current.workspaces.find((w) => w.id === "w1")!;
    expect(w1.projectLink).toBeUndefined();
    expect(w1.messages).toEqual([history]);
    expect(result.current.projects).toEqual([]);
  });
});

describe("CreateWorkspaceDialog", () => {
  it("makes a workspace: every folder is a project, so there is no project option", () => {
    const { getByPlaceholderText, getByText, queryByRole, onCreate } = renderCreateDialog({
      hosts: [],
    });
    fireEvent.change(getByPlaceholderText("~/workspace/..."), {
      target: { value: "/repo/clice" },
    });
    expect(queryByRole("checkbox")).toBeNull();
    fireEvent.click(getByText("Create session"));
    expect(onCreate).toHaveBeenCalledWith("clice", "/repo/clice", "local", undefined);
  });

  it("closes on Escape, the path's suggestions first", () => {
    const onClose = vi.fn();
    const { getByPlaceholderText, baseElement, suggest } = renderCreateDialog({
      hosts: [],
      onClose,
    });
    fireEvent.change(getByPlaceholderText("~/workspace/..."), { target: { value: "/repo/" } });
    suggest("/repo/", "/repo/clice/", "/repo/other/");
    expect(baseElement.querySelector(".dir-suggest")).not.toBeNull();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(baseElement.querySelector(".dir-suggest")).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe("archives in the sidebar", () => {
  const archived = (id: string, over: Partial<Workspace> = {}) =>
    ws(id, {
      name: id,
      cwd: "/repo/clice",
      projectLink: { projectId: "p1", role: "worker" },
      archivedAt: NOW - 1000,
      lastMessageAt: NOW - 2000,
      ...over,
    });
  const props = (over: Partial<SidebarProps> = {}) =>
    makeSidebarProps(
      {
        workspaces: [lead, worker, archived("old-a", { cwd: "/wt/clice-x" })],
        projects: [project],
        activeWsId: "lead",
        now: NOW,
        onRestoreProject: vi.fn(),
        onDeleteProject: vi.fn(),
        ...over,
      },
      () => vi.fn(),
    );
  const names = (c: HTMLElement) =>
    [...c.querySelectorAll(".task-item .task-name-text")].map((e) => e.textContent);

  it("reveals archived project sessions only when the archive is expanded", () => {
    const { container } = render(<Sidebar {...props()} />);
    expect(names(container)).toEqual(["modules"]);
    fireEvent.click(container.querySelector(".ws-archive-toggle")!);
    expect(names(container)).toEqual(["modules", "old-a"]);
  });

  it("open an archived project's lead from its row, and list it nowhere else", () => {
    const shelved = { ...project, archivedAt: NOW - 10 };
    const p = props({
      workspaces: [{ ...lead, archivedAt: NOW - 10 }, archived("old-a")],
      projects: [shelved],
    });
    const { container } = render(<Sidebar {...p} />);
    fireEvent.click(container.querySelector(".ws-shelf .ws-archived-header")!);
    const row = container.querySelector(".ws-group-project")!;
    expect(row.querySelector(".ws-group-label")!.textContent).toBe("clice");
    fireEvent.click(row);
    expect(p.onSelect).toHaveBeenCalledWith("lead");
    fireEvent.click(container.querySelector(".ws-archive-toggle")!);
    expect(
      [...container.querySelectorAll(".task-item-archived .task-name-text")].map(
        (e) => e.textContent,
      ),
    ).toEqual(["old-a"]);
  });

  it("rename a project from its row on a double click", () => {
    const p = props({ onRenameProject: vi.fn() });
    const { container, getByLabelText, queryByLabelText } = render(<Sidebar {...p} />);
    const label = () => container.querySelector(".ws-group-project .ws-group-label")!;
    fireEvent.doubleClick(label());
    fireEvent.keyDown(getByLabelText("Project name"), { key: "Escape" });
    expect(queryByLabelText("Project name")).toBeNull();
    fireEvent.doubleClick(label());
    const input = getByLabelText("Project name");
    fireEvent.click(input);
    fireEvent.change(input, { target: { value: " clice next " } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(p.onRenameProject).toHaveBeenCalledTimes(1);
    expect(p.onRenameProject).toHaveBeenCalledWith("p1", "clice next");
    // Editing the name opens nothing.
    expect(p.onSelect).toHaveBeenCalledTimes(0);
  });
});
