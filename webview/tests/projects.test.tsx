import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, fireEvent } from "@testing-library/react";
import { groupWorkspaces } from "../src/sidebar/groups";
import { Sidebar, type SidebarProps } from "../src/sidebar/Sidebar";
import { MessageItem } from "../src/chat/messages";
import type { Message } from "../src/state/useServer";
import { initFrame, messagePage } from "./fakeSocket";
import { renderCreateDialog } from "./helpers/appTestKit";
import { agent, message, workspace } from "./helpers/fixtures";
import { cliceProject, cliceSessions, stubAppSocket } from "./helpers/projectApp";
import { mountServerHook, receive } from "./helpers/stateTestKit";
import { sidebarProps as makeSidebarProps } from "./helpers/sidebar";

const NOW = 1_800_000_000_000;

const project = cliceProject(NOW);
const { lead, worker: workerSession } = cliceSessions(NOW);
const worker = { ...workerSession, lastMessageAt: NOW - 1000 };

const sidebarProps = (fields: Partial<SidebarProps> = {}) =>
  makeSidebarProps(
    { workspaces: [lead, worker], projects: [project], activeWsId: lead.id, now: NOW, ...fields },
    vi.fn,
  );

describe("project groups", () => {
  it("fold a project's sessions under it wherever they work, lead first, projects on top", () => {
    const groups = groupWorkspaces(
      [workspace("other", { lastMessageAt: NOW }), worker, lead],
      [project],
    );
    expect(groups.map((g) => g.label)).toEqual(["clice", "repo"]);
    expect(groups[0].project).toBe(project);
    expect(groups[0].workspaces.map((w) => w.id)).toEqual(["lead", "w1"]);
  });

  it("creates sessions in their project or folder without selecting or toggling either row", () => {
    const props = sidebarProps({ workspaces: [lead, worker, workspace("loose")] });
    const { getByTitle } = render(<Sidebar {...props} />);
    fireEvent.click(getByTitle("New session in clice"));
    expect(props.onCreateIn).toHaveBeenCalledWith("/repo/clice");
    fireEvent.click(getByTitle("New workspace in /repo"));
    expect(props.onCreateIn).toHaveBeenLastCalledWith("/repo");
    expect(props.onToggleGroup).not.toHaveBeenCalled();
    expect(props.onSelect).not.toHaveBeenCalled();
  });

  it.each([lead, worker])("shows the active $id's own attention exactly once", (selected) => {
    const working = { ...selected, awaitsUser: true, agents: [agent("a", { state: "working" })] };
    const props = sidebarProps({ activeWsId: selected.id });
    const sessions = props.workspaces.map((ws) => (ws.id === selected.id ? working : ws));
    const { getByText, queryByText, rerender } = render(
      <Sidebar {...props} workspaces={sessions} />,
    );
    const owner = selected === lead ? ".ws-group-header.active" : ".task-item.active";
    expect(getByText("Your turn").closest(owner)).toBeTruthy();
    rerender(<Sidebar {...props} />);
    expect(queryByText("Your turn")).toBeNull();
  });

  it("summarizes lead and worker attention on a collapsed row without expanding it", () => {
    const active = { ...worker, id: "w3", awaitsUser: true };
    const props = sidebarProps({
      activeWsId: active.id,
      groupOverrides: { "project:p1": false },
      workspaces: [
        { ...lead, unread: 2 },
        { ...worker, awaitsUser: true, unread: 8 },
        { ...worker, id: "w2", unread: 3 },
        active,
      ],
    });
    const { container, getByRole } = render(<Sidebar {...props} />);
    const header = container.querySelector(".ws-group-project")!;
    const summary = getByRole("status", { name: "clice: 2 need you, 2 unread" });
    expect(summary.textContent).toBe("2 need you");
    expect(summary.title).toBe("2 need you, 2 unread");
    expect(header.querySelector(".ws-group-count")).toBeNull();
    expect(container.querySelector(".ws-group-items")).toBeNull();
    expect(props.onToggleGroup).not.toHaveBeenCalled();
  });

  it("fold from anywhere on the row when the lead is gone", () => {
    const props = sidebarProps({ workspaces: [worker], activeWsId: worker.id });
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
    const view = renderCreateDialog({ hosts: [] });
    fireEvent.change(view.getByPlaceholderText("~/workspace/..."), {
      target: { value: "/repo/clice" },
    });
    expect(view.queryByRole("checkbox")).toBeNull();
    fireEvent.click(view.getByText("Create session"));
    expect(view.onCreate).toHaveBeenCalledWith("clice", "/repo/clice", "local", undefined);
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
  const archived = { ...worker, id: "old-a", name: "old-a", archivedAt: NOW - 1000 };
  const props = (over: Partial<SidebarProps> = {}) =>
    sidebarProps({
      workspaces: [lead, worker, { ...archived, cwd: "/wt/clice-x" }],
      onRestoreProject: vi.fn(),
      onDeleteProject: vi.fn(),
      ...over,
    });
  const names = (c: HTMLElement, row = ".task-item") =>
    [...c.querySelectorAll(`${row} .task-name-text`)].map((e) => e.textContent);

  it("selects and clears loose archived sessions only from their expanded section", () => {
    const p = props({ workspaces: [lead, workspace("dusty", { archivedAt: NOW - 1 })] });
    const view = render(<Sidebar {...p} />);
    const clear = "Delete the archived workspaces that belong to no project";
    expect(view.queryByTitle(clear)).toBeNull();
    fireEvent.click(view.container.querySelector(".ws-archived-header")!);
    fireEvent.click(view.getByText("dusty"));
    expect(p.onSelect).toHaveBeenCalledExactlyOnceWith("dusty");
    fireEvent.click(view.getByTitle(clear));
    expect(p.onPurgeArchived).toHaveBeenCalledExactlyOnceWith(null);
    expect(view.getByText("dusty")).toBeTruthy();
  });

  it("reveals archived project sessions only when the archive is expanded", () => {
    const { container } = render(<Sidebar {...props()} />);
    expect(names(container)).toEqual(["modules"]);
    fireEvent.click(container.querySelector(".ws-archive-toggle")!);
    expect(names(container)).toEqual(["modules", "old-a"]);
  });

  it("open an archived project's lead from its row, and list it nowhere else", () => {
    const shelved = { ...project, archivedAt: NOW - 10 };
    const p = props({
      workspaces: [
        { ...lead, archivedAt: NOW - 10 },
        { ...archived, cwd: lead.cwd },
      ],
      projects: [shelved],
    });
    const { container } = render(<Sidebar {...p} />);
    fireEvent.click(container.querySelector(".ws-shelf .ws-archived-header")!);
    const row = container.querySelector(".ws-group-project")!;
    expect(row.querySelector(".ws-group-label")!.textContent).toBe("clice");
    fireEvent.click(row);
    expect(p.onSelect).toHaveBeenCalledWith("lead");
    fireEvent.click(container.querySelector(".ws-archive-toggle")!);
    expect(names(container, ".task-item-archived")).toEqual(["old-a"]);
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
