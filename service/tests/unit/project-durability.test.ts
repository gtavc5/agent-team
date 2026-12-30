import { DatabaseSync } from "node:sqlite";
import * as path from "node:path";
import { expect, it } from "vitest";
import type { ArchivedTarget } from "../../../shared/ws-protocol";
import { ProjectStore } from "../../src/project/store";
import {
  closeHistory,
  historyFile,
  loadWorkspaceMessages,
  readIndexedStates,
  saveIndex,
  saveWorkspace,
} from "../../src/workspace/state";
import { testDirectory } from "./helpers/temp-directory";
import { startSeededServer } from "./helpers/seeded-server";
import { writeFileSync } from "node:fs";

function seed() {
  const base = testDirectory("project-durability-");
  writeFileSync(
    path.join(base, "config.toml"),
    "[pi]\nenabled = false\n[pi.acp.proxy]\nenabled = false\n",
  );
  const store = new ProjectStore(base);
  const project = store.create("Test", null);
  project.lead = { workspaceId: "lead", hostId: "local" };
  store.save(project);
  const ids = ["lead", "one", "two"];
  for (const id of ids)
    saveWorkspace(base, {
      id,
      name: id,
      project: "",
      hostId: "local",
      cwd: path.join(base, "removed-worktree"),
      agents: [],
      createdAt: Date.now(),
      archivedAt: id === "lead" ? null : 1,
      projectLink: { projectId: project.id, role: id === "lead" ? "lead" : "worker" },
      messages: [
        {
          id: "record",
          kind: "user",
          agentId: null,
          timestamp: 1,
          content: "saved",
          status: "done",
        },
      ],
    });
  saveIndex(base, ids);
  closeHistory(base);
  return { base, id: project.id, states: () => [...readIndexedStates(base)] };
}

it("refuses ambiguous membership and unreadable archives before detaching any worker, then restores standalone histories after deletion", async () => {
  const { base, id, states } = seed();
  await using run = await startSeededServer(base);
  const projects = run.server["projects"];
  saveIndex(base, ["lead", "one"]);
  expect(() => projects.delete(id)).toThrow(/index/);
  saveIndex(base, ["lead", "one", "two"]);
  const db = new DatabaseSync(historyFile(base));
  try {
    db.exec(
      "create temp table original as select body from messages where session='two'; update messages set body='null' where session='two'",
    );
    expect(() => projects.setReporting("two", false)).toThrow(/history/);
    expect(() => projects.delete(id)).toThrow(/history/);
    expect(states().map((w) => w.projectLink?.projectId)).toEqual([id, id, id]);
    db.exec("update messages set body=(select body from original) where session='two'");
    await projects.delete(id);
    expect(states().map((w) => [w.id, w.projectLink])).toEqual([
      ["one", undefined],
      ["two", undefined],
    ]);
    expect(db.prepare("select session from messages order by session").all()).toEqual([
      { session: "one" },
      { session: "two" },
    ]);
  } finally {
    db.close();
  }
});

it("rejects a second lead even when both live and indexed memberships agree", async () => {
  const { base, id, states } = seed();
  saveWorkspace(base, { ...states()[1], projectLink: { projectId: id, role: "lead" } });
  await using run = await startSeededServer(base);
  expect(() => run.server["projects"].delete(id)).toThrow(/lead/);
  expect(states()).toHaveLength(3);
});

it("excludes linked archives from unowned purge even if the project record is unreadable", async () => {
  const { base, id, states } = seed();
  writeFileSync(path.join(new ProjectStore(base).projectDir(id), "project.json"), "{");
  await using run = await startSeededServer(base);
  run.send({
    type: "delete_archived_matches",
    targets: [{ workspaceId: "one", projectId: id, archivedAt: 1 }],
  });
  expect((await run.next("error")).message).toMatch(/Nothing was deleted/);
  run.send({ type: "purge_archived", projectId: null });
  run.send({ type: "load_messages", workspaceId: "lead" });
  await run.next("workspace_messages");
  expect(states()).toHaveLength(3);
});

it("validates all confirmed archive matches before deleting only those roots and their Asides", async () => {
  const { base, id, states } = seed();
  const chat = { ...states()[1], id: "chat", projectLink: undefined };
  saveWorkspace(base, chat);
  saveWorkspace(base, {
    ...chat,
    id: "aside",
    aside: {
      parentWorkspaceId: chat.id,
      anchorMessageId: "anchor",
      anchor: { messageId: "anchor", author: "User", content: "note" },
      advisors: {},
    },
  });
  saveIndex(base, ["lead", "one", "two", "chat", "aside"]);
  await using run = await startSeededServer(base);
  expect(run.init.deleteArchivedMatches).toBe(true);
  const one = { workspaceId: "one", projectId: id, archivedAt: 1 };
  const two = { ...one, workspaceId: "two" };
  const standalone = { ...one, workspaceId: "chat", projectId: null };
  const remove = (...targets: ArchivedTarget[]) =>
    run.send({ type: "delete_archived_matches", targets });
  const reject = async (...targets: ArchivedTarget[]) => {
    remove(...targets);
    expect((await run.next("error")).message).toMatch(/Nothing was deleted/);
    expect(run.all("workspace_deleted")).toEqual([]);
    expect(states()).toHaveLength(5);
  };

  await reject(one, { ...two, workspaceId: "missing" });
  await reject(one, { ...two, projectId: null });
  await reject(one, { ...standalone, workspaceId: "aside" });
  run.send({ type: "unarchive_workspace", workspaceId: "two" });
  await run.next("workspace_unarchived");
  await reject(one, two);
  run.send({ type: "archive_workspace", workspaceId: "two" });
  await run.next("workspace_archived");
  await reject(one, two);
  run.send({ type: "archive_project", projectId: id });
  const lead = await run.next("workspace_archived");
  expect(lead.workspaceId).toBe("lead");
  await reject(one, { ...one, workspaceId: "lead", archivedAt: Number(lead.archivedAt) });
  await run.server["projects"].sealProject(id);
  await reject(standalone, one);
  await run.server["projects"].unsealProject(id);

  remove(one, standalone);
  await run.next("workspace_deleted");
  await run.next("workspace_deleted");
  await run.next("workspace_deleted");
  expect(
    run
      .all("workspace_deleted")
      .map((f) => f.workspaceId)
      .sort(),
  ).toEqual(["aside", "chat", "one"]);
  expect(
    states()
      .map((w) => w.id)
      .sort(),
  ).toEqual(["lead", "two"]);
  expect(loadWorkspaceMessages(base, "one")).toEqual([]);
  expect(loadWorkspaceMessages(base, "two").map((m) => m.content)).toContain("saved");
});

it("rejects queued board writes when reporting changes before the commit lock", async () => {
  const { base } = seed();
  await using run = await startSeededServer(base);
  const manager = run.server["projects"];
  const worker = run.server["registry"].root("one")!;
  const note = manager.toolsFor(worker).tools.find((t) => t.name === "write_note")!;
  const write = note.handler({ slug: "stale", content: "pending", expected_version: null });
  manager.setReporting(worker.id, false);
  await expect(write).rejects.toThrow(/report/);
});
