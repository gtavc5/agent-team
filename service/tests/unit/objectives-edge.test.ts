// Objective files under adversarial text, hand edits and racing writes.
import { describe, it, expect, vi } from "vitest";
import * as fs from "fs";
import fsModule from "fs";
import * as path from "path";
import { syncBuiltinESMExports } from "module";
import { dispatchPanelTool } from "../../src/session/panel-dispatch";
import { ObjectiveStore } from "../../src/project/objectives";
import { startSeededProject } from "./helpers/seeded-server";

async function withObjective() {
  const harness = await startSeededProject("p");
  await harness.leadTool("write_objective", { objective_id: "a/x", title: "x", goal: "g" });
  const dir = path.join(harness.projectDir, "objectives", "a");
  return { ...harness, dir, file: path.join(dir, "x.toml") };
}

describe("serializer round-trip", () => {
  it('through the tool: notes ending in """ leave the objective readable', async () => {
    const { leadTool } = await withObjective();
    await leadTool("write_objective", { objective_id: "a/x", notes: 'Example:\n"""' });
    await expect(leadTool("read_board", { objective_id: "a/x" })).resolves.toContain(
      'Example:\n"""',
    );
  });
});

describe("hand edits", () => {
  it("accepts unchanged oversized hand-edited fields through panel dispatch and rejects new oversized values", async () => {
    const { lead, leadTool, manager, workers, projectDir } = await withObjective();
    await leadTool("write_item", {
      objective_id: "a/x",
      action: "add",
      tasks: ["work"],
      decisions: ["question"],
    });
    await leadTool("start_session", {
      title: "w",
      cwd: "wt",
      task: "work",
      objective_id: "a/x",
      task_id: "t1",
    });
    const store = new ObjectiveStore(path.join(projectDir, "objectives"));
    const previous = store.get("a/x")!;
    const progress = "p".repeat(1001),
      notes = "n".repeat(501),
      outcome = "o".repeat(301);
    store.write({
      ...previous,
      context: progress,
      notes,
      decisions: previous.decisions.map((d) => ({ ...d, outcome })),
    });
    const call = (name: string, params: object, w = lead) =>
      dispatchPanelTool(
        manager.toolsFor(w),
        { kind: "call", name, params, callId: "one" },
        new AbortController().signal,
      );
    expect(
      (await call("write_objective", { objective_id: "a/x", title: "renamed", progress, notes }))
        ?.isError,
    ).toBe(false);
    expect(
      (
        await call("write_item", {
          action: "update",
          objective_id: "a/x",
          item_id: "d1",
          text: "clarified",
          outcome,
        })
      )?.isError,
    ).toBe(false);
    expect(
      (await call("write_objective", { objective_id: "a/x", notes: notes + "x" }))?.isError,
    ).toBe(true);
    const worker = workers()[0];
    worker.messages.find((m) => m.assignment)!.status = "done";
    lead.pauseAgent(lead.resolveAgent()!.info.id, Date.now() + 60_000);
    expect((await call("finish_task", { summary: "done", progress }, worker))?.isError).toBe(false);
    expect(store.get("a/x")).toMatchObject({
      context: progress,
      notes,
      title: "renamed",
      tasks: [{ id: "t1", state: "review" }],
      decisions: [{ question: "clarified", outcome }],
    });
  });

  it("tasks added by hand without an id get ids that do not collide", async () => {
    const { leadTool, file, objectives } = await withObjective();
    await leadTool("write_item", { action: "add", objective_id: "a/x", tasks: ["one", "two"] });
    // The user deletes t1 and appends a task without an id.
    const text = fs.readFileSync(file, "utf-8");
    fs.writeFileSync(
      file,
      text.replace(/\n\[\[tasks\]\]\nid = "t1"[^[]*/, "\n") + '\n[[tasks]]\ntext = "by hand"\n',
    );
    const ids = objectives()[0].tasks.map((t) => t.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("an Emacs lock file (dangling .#x.toml symlink) does not break the board or throw from the watcher", async () => {
    const errors: unknown[] = [];
    const listeners = process.listeners("uncaughtException");
    process.removeAllListeners("uncaughtException");
    process.on("uncaughtException", (e) => errors.push(e));
    try {
      const { dir, manager, frames } = await withObjective();
      const before = frames.length;
      fs.symlinkSync("editor@host.example:456", path.join(dir, ".#x.toml"));
      // Trigger the live watcher after creating the dangling symlink so a poll tick runs cleanly.
      fs.writeFileSync(path.join(dir, "y.toml"), 'title = "y"\ngoal = "g"\n');
      await vi.waitFor(
        () => {
          expect(
            frames
              .slice(before)
              .some(
                (f) =>
                  f.type === "project_updated" &&
                  (f.project as { objectives: Array<{ id: string }> }).objectives.some(
                    (o) => o.id === "a/y",
                  ),
              ),
          ).toBe(true);
        },
        { timeout: 3000 },
      );
      expect(() => manager.list()).not.toThrow();
    } finally {
      process.removeAllListeners("uncaughtException");
      for (const l of listeners) process.on("uncaughtException", l);
    }
    expect(errors.map(String)).toEqual([]);
  });

  it("an unknown key added by hand is reported instead of vanishing on the next write", async () => {
    const { leadTool, file } = await withObjective();

    fs.appendFileSync(file, 'depends = ["a/y"]\n');
    await expect(
      leadTool("write_objective", { objective_id: "a/x", priority: "high" }),
    ).rejects.toThrow("unknown key depends");
    expect(fs.readFileSync(file, "utf-8")).toContain("depends = ");
  });
});

// Two writes in the same timestamp tick (coarse-mtime filesystems: older
// kernels at HZ=250, 9p/drvfs, NFS) give the file the mtime list() cached
// after the first. Forced here: every rename lands on the same mtime.
describe("the list cache", () => {
  it("finish_task does not revert an update the lead made just before", async () => {
    const { call, lead, leadTool, workers, objectives } = await withObjective();
    await leadTool("write_item", { action: "add", objective_id: "a/x", tasks: ["one", "two"] });
    const cjs = fsModule;
    const rename = cjs.renameSync;
    const tick0 = new Date("2026-01-01T00:00:00Z");
    cjs.renameSync = (from, to) => {
      rename(from, to);
      if (String(to).endsWith(".toml")) cjs.utimesSync(to, tick0, tick0);
    };
    syncBuiltinESMExports();
    try {
      await leadTool("start_session", {
        title: "w",
        cwd: "wt",
        task: "t",
        objective_id: "a/x",
        task_id: "t1",
      });
      await leadTool("write_item", {
        action: "update",
        objective_id: "a/x",
        item_id: "t2",
        task_state: "done",
      });
      const worker = workers()[0];
      worker.messages.find((m) => m.assignment)!.status = "done";
      lead.pauseAgent(lead.resolveAgent()!.info.id, Date.now() + 60_000);
      await call(worker, "finish_task", { summary: "done" });
    } finally {
      cjs.renameSync = rename;
      syncBuiltinESMExports();
    }
    expect(objectives()[0].tasks.map((t) => t.state)).toEqual(["review", "done"]);
  });
});
