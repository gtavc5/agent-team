import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { expect, it } from "vitest";
import { dispatchPanelTool, panelToolset } from "../../src/session/panel-dispatch";
import type { PanelToolset } from "../../src/session/panel-tools";
import { ToolSchema } from "@modelcontextprotocol/sdk/types.js";
import { transformToolsList } from "../../src/acp-provider/mcp/gateway";
import { Workspace } from "../../src/workspace/workspace";
import { startSeededProject } from "./helpers/seeded-server";

const objectiveId = "board/read";
const issueId = "read#1";
const reads = [
  ["read_board", {}],
  ["read_board", { objective_id: objectiveId }],
  ["list_issues", { objective_id: objectiveId }],
  ["read_issue", { id: issueId }],
] as const;

function dispatch(set: PanelToolset, name: string, params: object) {
  return dispatchPanelTool(
    set,
    { kind: "call", name, params, callId: "board-read" },
    new AbortController().signal,
  );
}

type Seeded = Awaited<ReturnType<typeof startSeededProject>>;

async function writeBoard(h: Seeded, lead: Workspace, projectName: string) {
  await h.call(lead, "write_objective", {
    objective_id: objectiveId,
    title: `${projectName} objective`,
    goal: "Read the right board",
    status: "active",
    progress: `${projectName} context`,
  });
  await h.call(lead, "write_issue_group", { module: "board", title: "Board" });
  await h.call(lead, "write_issues", {
    issues: [
      {
        id: issueId,
        module: "board",
        text: `${projectName} issue`,
        objective_ids: [objectiveId],
      },
    ],
  });
}

async function withBoards(opts?: { initOtherGit?: boolean }) {
  const h = await startSeededProject("Alpha");
  const own = { project: h.project, lead: h.lead };
  const betaRoot = path.join(h.base, "repo-beta");
  fs.mkdirSync(betaRoot, { recursive: true });
  if (opts?.initOtherGit) {
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", betaRoot, "-c", "user.email=a@b", "-c", "user.name=a", ...args], {
        stdio: "ignore",
      });
    git("init", "-q");
    git("commit", "-q", "--allow-empty", "-m", "before writes");
  }
  const otherProject = h.manager.create("Beta", betaRoot);
  const otherLead = h.registry.root(otherProject.leadWorkspaceId!)!;
  const other = { project: otherProject, lead: otherLead };
  if (!opts?.initOtherGit) await writeBoard(h, own.lead, own.project.name);
  await writeBoard(h, other.lead, other.project.name);
  return { ...h, own, other, set: h.manager.toolsFor(own.lead) };
}

it("gives Chats deferred project reads with an explicit target and folds them on ACP", async () => {
  const h = await withBoards();
  const chat = new Workspace("solo", "Solo", "repo", "local", h.root, h.server["hostRegistry"]);
  h.registry.add(chat);
  const set = h.manager.toolsFor(chat);
  const projects = await dispatch(set, "list_projects", {});
  expect(projects?.text).toContain(h.own.project.id);
  expect(projects?.text).toContain(h.other.project.id);
  for (const [tool, args] of reads) {
    expect(await dispatch(set, tool, args)).toMatchObject({ isError: true });
    expect((await dispatch(set, tool, { ...args, project: "Beta" }))?.text).toContain("Beta");
  }
  const deferred = [
    "search_history",
    "query_history",
    "read_session",
    "read_entry",
    "read_board",
    "list_issues",
    "read_issue",
    "list_projects",
    "message_project",
  ];
  expect(
    set.tools
      .filter((t) => t.tier === "deferred")
      .map((t) => t.name)
      .sort(),
  ).toEqual([...deferred].sort());
  const catalog = panelToolset(1, set).tools.map(({ name, schema }) =>
    ToolSchema.parse({
      name: "pi_" + name,
      inputSchema: schema,
    }),
  );
  const { tools, folded } = transformToolsList(catalog, false);
  expect(tools.map((t) => t.name)).toEqual(["pi_ask_questions", "pi_panel_tool"]);
  expect([...folded.keys()].sort()).toEqual(deferred.map((n) => "pi_" + n).sort());
});

it("reads the target board and linked issues by name and id, including an archived project", async () => {
  const h = await withBoards({ initOtherGit: true });
  const { own, other } = h;
  execFileSync(
    "git",
    [
      "-C",
      other.lead.cwd,
      "-c",
      "user.email=a@b",
      "-c",
      "user.name=a",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      "after writes",
    ],
    { stdio: "ignore" },
  );
  h.manager.setArchived(other.project.id, true);
  expect(h.manager.get(other.project.id)?.archivedAt).toBeGreaterThan(0);

  const set = h.manager.toolsFor(own.lead);
  expect((await dispatch(set, "read_board", {}))?.text).not.toContain("Beta objective");
  for (const project of ["bETA", other.project.id]) {
    const outputs = await Promise.all(
      reads.map(async ([tool, args]) => (await dispatch(set, tool, { ...args, project }))?.text),
    );
    const [board, objective, issues, issue] = outputs;
    expect(board).toContain("Beta objective — tasks 0/0, 1 open issue");
    expect(objective).toContain("Beta context");
    expect(objective).toContain("Beta issue");
    expect(objective).toContain("1 commit since");
    expect(issues).toContain("Beta issue");
    expect(issue).toContain(`objectives: ${objectiveId} (active) Beta objective`);
    expect(issue).toContain("1 commit since");
  }
});

it("lists valid projects for wildcard, unknown, and ambiguous selectors without losing exact id lookup", async () => {
  const { own, other, manager, set } = await withBoards();
  const duplicate = manager.create("BETA", null);
  const star = manager.create("*", null);
  const projects = [own.project, other.project, duplicate, star];
  for (const [tool, args] of reads) {
    for (const [project, error] of [
      ["*", '"*" is not supported'],
      ["missing", 'No project "missing"'],
      ["beta", '"beta" names 2 projects; give the id'],
    ]) {
      const result = await dispatch(set, tool, { ...args, project });
      expect(result?.isError).toBe(true);
      expect(result?.text).toContain(error);
      for (const valid of projects) expect(result?.text).toContain(`${valid.id} "${valid.name}"`);
    }
    expect((await dispatch(set, tool, { ...args, project: other.project.id }))?.text).toContain(
      "Beta",
    );
  }
});

it("keeps Aside board and issue reads on its parent project at declaration, dispatch and handler boundaries", async () => {
  const { base, server, manager, own, other } = await withBoards();
  const aside = server["workspaceHub"]
    .projectHost()
    .createWorkspace("Aside", base, { projectId: own.project.id, role: "worker" });
  const anchor = { messageId: "m1", author: "You", content: "Check the board" };
  aside.aside = {
    parentWorkspaceId: own.lead.id,
    anchorMessageId: anchor.messageId,
    anchor,
    advisors: {},
  };
  const set = manager.toolsFor(aside);
  const wire = panelToolset(1, set);
  for (const [name, args] of reads) {
    expect(wire.tools.find((t) => t.name === name)?.schema.properties).not.toHaveProperty(
      "project",
    );
    expect((await dispatch(set, name, args))?.text).toContain("Alpha");
    const tool = set.tools.find((t) => t.name === name)!;
    for (const project of [other.project.id, "beta"]) {
      expect(await dispatch(set, name, { ...args, project })).toMatchObject({ isError: true });
      await expect(tool.handler({ ...args, project })).rejects.toThrow(
        "restricted to the current project",
      );
    }
  }
});

it("does not let a cross-project selector redirect board, issue or note writes", async () => {
  const { own, other, set } = await withBoards();
  const writes = [
    ["write_objective", { objective_id: objectiveId, title: "Changed objective" }],
    ["write_item", { action: "add", objective_id: objectiveId, tasks: ["Changed task"] }],
    ["delete_objective", { objective_id: objectiveId }],
    ["write_issues", { issues: [{ id: issueId, text: "Changed issue" }] }],
    ["write_issue_group", { module: "board", group: "new", title: "Changed group" }],
    ["close_issues", { ids: [issueId], fixed_by: "No longer applies" }],
    ["write_note", { slug: "new", content: "Changed note", expected_version: null }],
  ] as const;
  for (const [name, args] of writes) {
    expect(await dispatch(set, name, { ...args, project: other.project.id }), name).toMatchObject({
      isError: true,
    });
  }
  const [name, args] = writes[0];
  expect((await dispatch(set, name, args))?.isError).not.toBe(true);
  expect((await dispatch(set, "list_issues", {}))?.text).toContain("Alpha issue");
  expect((await dispatch(set, "read_note", {}))?.text).toBe("[]");
  for (const [project, label] of [
    [own.project.id, "Changed objective"],
    [other.project.id, "Beta objective"],
  ]) {
    const board = (await dispatch(set, "read_board", { project, objective_id: objectiveId }))?.text;
    expect(board).toContain(label);
    expect(board).not.toContain("Changed task");
    expect((await dispatch(set, "read_issue", { project, id: issueId }))?.text).not.toContain(
      "Changed issue",
    );
  }
});
