import { DatabaseSync } from "node:sqlite";
import * as path from "node:path";
import { expect, it } from "vitest";
import { ProjectStore } from "../../src/project/store";
import {
  closeHistory,
  historyFile,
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
    projects.delete(id);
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

it("retains project memory if SQLite refuses lead deletion", async () => {
  const { base, id } = seed();
  await using run = await startSeededServer(base);
  using db = new DatabaseSync(historyFile(base));
  db.exec(
    "create trigger refuse before delete on messages when old.session='lead' begin select raise(abort,'retained'); end",
  );
  expect(() => run.server["projects"].delete(id)).toThrow("retained");
  expect(new ProjectStore(base).get(id)?.leadWorkspaceId).toBe("lead");
});
it("excludes linked archives from unowned purge even if the project record is unreadable", async () => {
  const { base, id, states } = seed();
  writeFileSync(path.join(new ProjectStore(base).projectDir(id), "project.json"), "{");
  await using run = await startSeededServer(base);
  run.send({ type: "purge_archived", projectId: null });
  run.send({ type: "load_messages", workspaceId: "lead" });
  await run.next("workspace_messages");
  expect(states()).toHaveLength(3);
});
it("keeps sealed projects sealed when archived history is unreadable", async () => {
  const { base, id } = seed();
  const store = new ProjectStore(base);
  store.save({ ...store.require(id), status: "sealed" });
  using db = new DatabaseSync(historyFile(base));
  db.exec("update messages set body='null' where session='two'");
  await using run = await startSeededServer(base);
  expect(run.server["projects"].get(id)?.status).toBe("sealed");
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
