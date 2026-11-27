// Objective files under adversarial text, hand edits and racing writes.
import { describe, it, expect, vi } from "vitest";
import * as fs from "fs";
import fsModule from "fs";
import * as path from "path";
import { syncBuiltinESMExports } from "module";
import { setupLeadProject, withProjectWatchClock } from "./helpers/project-scenarios";

async function withObjective() {
  const harness = setupLeadProject("p");
  await harness.leadTool("write_objective", { id: "a/x", title: "x", goal: "g" });
  const dir = path.join(harness.projectDir, "objectives", "a");
  return { ...harness, dir, file: path.join(dir, "x.toml") };
}

describe("serializer round-trip", () => {
  it('through the tool: notes ending in """ leave the objective readable', async () => {
    const { leadTool } = await withObjective();
    await leadTool("write_objective", { id: "a/x", notes: 'Example:\n"""' });
    await expect(leadTool("read_objective", { id: "a/x" })).resolves.toContain('Example:\n"""');
  });
});

describe("write_objective guards", () => {
  it('title "" on an existing objective does not make it unreadable', async () => {
    const { leadTool } = await withObjective();
    await leadTool("write_objective", { id: "a/x", title: "" }).catch(() => "refused");
    await expect(leadTool("read_objective", { id: "a/x" })).resolves.toContain("a/x");
  });

  it("a cycle made by hand elsewhere does not block an unrelated write", async () => {
    const { leadTool, dir } = await withObjective();
    for (const name of ["p", "q"])
      await leadTool("write_objective", { id: `a/${name}`, title: name, goal: "g" });
    await leadTool("write_objective", { id: "a/x", depends_on: ["a/p"] });
    // The user makes p and q depend on each other by hand.
    for (const [f, dep] of [
      ["p", "a/q"],
      ["q", "a/p"],
    ]) {
      const file = path.join(dir, `${f}.toml`);
      fs.writeFileSync(
        file,
        fs.readFileSync(file, "utf-8").replace("depends_on = []", `depends_on = ["${dep}"]`),
      );
    }
    // The lead only lowers x's priority.
    await expect(
      leadTool("write_objective", { id: "a/x", priority: "low", reason: "not now" }),
    ).resolves.toContain("Updated a/x");
  });
});

describe("hand edits", () => {
  it("tasks added by hand without an id get ids that do not collide", async () => {
    const { leadTool, file, objectives } = await withObjective();
    await leadTool("add_items", { objective_id: "a/x", tasks: ["one", "two"] });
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
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
    });
    const errors: unknown[] = [];
    const listeners = process.listeners("uncaughtException");
    process.removeAllListeners("uncaughtException");
    process.on("uncaughtException", (e) => errors.push(e));
    try {
      const { dir, manager } = await withObjective();
      await vi.advanceTimersByTimeAsync(250);
      fs.symlinkSync("editor@host.example:456", path.join(dir, ".#x.toml"));
      await vi.advanceTimersByTimeAsync(250);
      expect(() => manager.list()).not.toThrow();
    } finally {
      vi.useRealTimers();
      process.removeAllListeners("uncaughtException");
      for (const l of listeners) process.on("uncaughtException", l);
    }
    expect(errors.map(String)).toEqual([]);
  });

  it("an unknown key added by hand is reported instead of vanishing on the next write", async () => {
    const { leadTool, file } = await withObjective();

    fs.appendFileSync(file, 'depends = ["a/y"]\n');
    await expect(leadTool("write_objective", { id: "a/x", priority: "high" })).rejects.toThrow(
      "unknown key depends",
    );
    expect(fs.readFileSync(file, "utf-8")).toContain("depends = ");
  });

  it("a hand edit reaches the board after the lead has written the file twice", async () => {
    await withProjectWatchClock(async () => {
      const { leadTool, file, frames } = await withObjective();
      await vi.advanceTimersByTimeAsync(250);
      await leadTool("add_items", { objective_id: "a/x", tasks: ["one"] });
      await vi.advanceTimersByTimeAsync(250);
      frames.length = 0;

      fs.writeFileSync(
        file,
        fs.readFileSync(file, "utf-8").replace('title = "x"', 'title = "HAND"'),
      );
      await vi.advanceTimersByTimeAsync(250);
      const seen = frames.some(
        (f) =>
          f.type === "project_updated" &&
          (f.project as { objectives: Array<{ title?: string }> }).objectives.some(
            (o) => o.title === "HAND",
          ),
      );
      expect(seen).toBe(true);
    });
  });
});

// Two writes in the same timestamp tick (coarse-mtime filesystems: older
// kernels at HZ=250, 9p/drvfs, NFS) give the file the mtime list() cached
// after the first. Forced here: every rename lands on the same mtime.
describe("the list cache", () => {
  it("finish_task does not revert an update the lead made just before", async () => {
    const { call, leadTool, workers, objectives } = await withObjective();
    await leadTool("add_items", { objective_id: "a/x", tasks: ["one", "two"] });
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
      await leadTool("update_item", { objective_id: "a/x", item_id: "t2", state: "done" });
      await call(workers()[0], "finish_task", { summary: "done" });
    } finally {
      cjs.renameSync = rename;
      syncBuiltinESMExports();
    }
    expect(objectives()[0].tasks.map((t) => t.state)).toEqual(["review", "done"]);
  });
});
