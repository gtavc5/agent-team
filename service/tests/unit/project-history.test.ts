// Every folder is part of a project; the workspaces from before projects
// are its history, which the lead can search and read.
import { describe, it, expect } from "vitest";
import { execFileSync } from "child_process";
import * as fs from "fs";
import * as path from "path";
import { childTrace, historyMessage, userMessage as msg } from "./helpers/history";
import { setupProjects } from "./projectHarness";
import { Workspace } from "../../src/workspace/workspace";
import { type Message } from "../../src/workspace/types";

function setup() {
  const s = setupProjects();
  let n = 0;
  // A workspace from before projects: no link, archived, history on disk.
  const old = (name: string, cwd: string, messages: Message[], archived = true) => {
    const w = new Workspace(`old-${++n}`, name, path.basename(cwd), "local", cwd, s.registry, {
      onNewMessage: () => {},
      onStreamEvent: () => {},
      onMessageDone: () => {},
    });
    w.addAgent("A", "gpt-6-astra", "a", "#fff", { backend: "codex" });
    w.lastActivityAt = messages.at(-1)?.timestamp ?? 0;
    if (archived) {
      w.archivedAt = 1;
      s.store(w, messages);
    } else w.setMessages(messages);
    s.workspaces.set(w.id, w);
    return w;
  };
  return { ...s, old };
}

function historyProject() {
  const fixture = setup();
  const { lead } = fixture.create("clice");
  const leadTool = (tool: string, args: Record<string, unknown>) => fixture.call(lead, tool, args);
  return {
    ...fixture,
    leadTool,
    search: (args: Record<string, unknown>) => leadTool("search_history", args),
  };
}

describe("a folder's project", () => {
  it("comes into being once, with its lead, and a worktree belongs to its repository", () => {
    const { manager, base, workspaces } = setup();
    const repo = path.join(base, "clice");
    fs.mkdirSync(repo);
    const git = (...a: string[]) => execFileSync("git", a, { cwd: repo, stdio: "pipe" });
    git("init", "-q");
    git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "x");
    git("worktree", "add", "-q", path.join(base, "clice-fix"));

    const project = manager.ensureFor(repo);
    expect(project).toMatchObject({ name: "clice", root: fs.realpathSync(repo) });
    expect(workspaces.get(project.leadWorkspaceId!)!.agents.size).toBe(1);
    expect(manager.ensureFor(repo).id).toBe(project.id);
    expect(manager.ensureFor(path.join(base, "clice-fix")).id).toBe(project.id);
    expect(manager.list()).toHaveLength(1);
    expect(() => manager.create("again", repo)).toThrow(`${repo} is already the project "clice"`);

    // Outside git a folder is its own repository.
    const notes = path.join(base, "notes");
    fs.mkdirSync(notes);
    expect(manager.ensureFor(notes)).toMatchObject({ name: "notes", root: notes });
  });

  it("takes in every workspace from before projects; a folder of archived ones is an archived project", () => {
    const { manager, root, base, old, workspaces } = setup();
    fs.mkdirSync(path.join(base, "clice2"));
    const live = old("parser", root, [msg("m1", "hi", 1)], false);
    const past = old("older", root, [msg("m2", "hi", 2)]);
    const stale = old("stale", path.join(base, "clice2"), [msg("m3", "hi", 3)]);
    manager.adoptAll();
    const [repo, clice2] = [root, path.join(base, "clice2")].map((r) =>
      manager.list().find((p) => p.root === r)!,
    );
    expect(repo.archivedAt ?? null).toBeNull();
    expect(clice2.archivedAt).toBeGreaterThan(0);
    expect(workspaces.get(clice2.leadWorkspaceId!)!.isArchived).toBe(true);
    // The lead started none of them: none reports to it.
    expect([live, past].map((w) => w.projectLink)).toEqual([
      { projectId: repo.id, role: "worker", unreported: true },
      { projectId: repo.id, role: "worker", unreported: true },
    ]);
    expect(stale.projectLink).toEqual({ projectId: clice2.id, role: "worker", unreported: true });
    expect(past.isArchived).toBe(true);
    // Once is enough: nothing is left out the second time.
    const count = workspaces.size;
    manager.adoptAll();
    expect(workspaces.size).toBe(count);
    expect(manager.list()).toHaveLength(2);
    // Work in an archived project's folder brings it back.
    manager.ensureFor(path.join(base, "clice2"));
    expect(manager.list().find((p) => p.id === clice2.id)!.archivedAt).toBeNull();
    expect(workspaces.get(clice2.leadWorkspaceId!)!.isArchived).toBe(false);
  });
});

describe("the lead's history tools", () => {
  it("reach the archived sessions of no project in the repository's folders, the others with *", async () => {
    const { leadTool, search, root, base, old } = historyProject();
    old("parser work", root, [msg("m1", "zebra in the repo", 1000)]);
    old("sub", path.join(root, "wt"), [msg("m2", "zebra in a worktree", 2000)]);
    old("elsewhere", path.join(base, "other"), [msg("m3", "zebra elsewhere", 3000)]);
    const here = await search({ query: "zebra" });
    expect(here).toContain("zebra in the repo");
    expect(here).toContain("zebra in a worktree");
    expect(here).not.toContain("zebra elsewhere");
    expect(await search({ query: "zebra", project: "*" })).toContain("zebra elsewhere");
    // query_history lists them, as far as search_history reaches.
    const sql = "select name from sessions where archived_at is not null order by name";
    expect(await leadTool("query_history", { sql })).toBe("name\nparser work\nsub\n(2 rows)");
    expect(await leadTool("query_history", { sql, project: "*" })).toContain("elsewhere");
  });

  it("search everything recorded: tool calls and output, thinking, subagents; read an entry by lines", async () => {
    const { leadTool, search, root, old } = historyProject();
    const log = Array.from({ length: 300 }, (_, i) =>
      i === 249 ? "FAILED: TemplateResolver.PartialSpec" : `test ${i + 1} ok`,
    ).join("\n");
    const w = old("crash hunt", root, [
      historyMessage("a1", "Found it.", 2000, {
        events: [
          { kind: "thinking", content: "maybe the overload set is empty" },
          {
            kind: "tool_use",
            content: "**Bash** `ctest -R Parser`",
            toolName: "Bash",
            toolUseId: "t1",
            toolResult: log,
          },
          childTrace(
            "k1",
            "Look at the resolver",
            [{ kind: "text", content: "The bug is in resolver.cpp, line 88." }],
            { agentType: "Explore" },
          ),
        ],
      }),
    ]);
    expect(w.messagesLoaded).toBe(false);
    const hit = (out: string) => /^- #(\d+) /m.exec(out)?.[1];

    // What was said, unless asked for more.
    expect(await search({ query: "PartialSpec" })).toContain("nothing matches");
    const failed = await search({
      query: "PartialSpec",
      in: ["tool_output"],
    });
    expect(failed).toContain(`${w.id} "crash hunt"`);
    expect(failed).toContain("tool_output Bash · message a1");
    expect(failed).toContain("250: FAILED: TemplateResolver.PartialSpec");
    expect(await search({ query: "resolver.cpp", level: "subagents" })).toContain(
      "said by subagent, in a subagent",
    );
    expect(await search({ query: "overload", in: ["thinking"] })).toContain("thinking");

    // The whole output, by lines.
    const entry = Number(hit(failed));
    const lines = await leadTool("read_entry", { entry, from_line: 249, lines: 3 });
    expect(lines).toContain("lines 249–251 of 300");
    expect(lines.split("\n").slice(1)).toEqual([
      "249: test 249 ok",
      "250: FAILED: TemplateResolver.PartialSpec",
      "251: test 251 ok",
      "(more: from_line 252)",
    ]);
    // The session with its tool calls by entry.
    const read = await leadTool("read_session", { session_id: w.id, tools: true });
    expect(read).toContain(`#${entry} tool_output Bash · 300 lines`);
    expect(read).toContain("subagent Explore · 1 lines · Look at the resolver");
  });

  it("answer read-only SQL over the histories the lead may read", async () => {
    const { leadTool, root, old } = historyProject();
    const w = old("crash hunt", root, [msg("u1", "one", 1), msg("u2", "two", 2)]);
    const rows = await leadTool("query_history", {
      sql: `select s.name, e.kind, count(*) as n from entries e join sessions s on s.id = e.session
            where e.session = '${w.id}' group by s.name, e.kind`,
    });
    expect(rows.split("\n")).toEqual(["name\tkind\tn", "crash hunt\tsaid\t2", "(1 rows)"]);
    expect(
      await leadTool("query_history", {
        sql: `select json_extract(body, '$.content') as c from messages where session = '${w.id}' order by seq`,
      }),
    ).toBe("c\none\ntwo\n(2 rows)");
    for (const sql of ["delete from main.entries", "delete from history.messages"]) {
      await expect(leadTool("query_history", { sql })).rejects.toThrow("readonly");
    }
    await expect(leadTool("query_history", { sql: "delete from entries" })).rejects.toThrow(
      "cannot modify entries",
    );
  });

  it("reach another project's sessions when asked, and read any by its id", async () => {
    const { create, call, workers, saveAll, manager, base } = setup();
    const a = create("a");
    const b = create("b");
    await call(b.lead, "start_session", { title: "theirs", cwd: "wt", task: "zebra" });
    const [theirs] = workers();
    theirs.archivedAt = 1;
    saveAll();
    expect(await call(a.lead, "read_session", { session_id: theirs.id })).toContain(
      `Session ${theirs.id} "theirs"`,
    );
    const search = (project?: string) =>
      call(a.lead, "search_history", {
        query: "zebra",
        ...(project === undefined ? {} : { project }),
      });
    expect(await search()).toContain("nothing matches");
    for (const project of ["B", b.project.id, "*"])
      expect(await search(project)).toContain(`${theirs.id} "theirs"`);
    const found = await search("b");
    const entry = Number(/^- #(\d+) /m.exec(found)![1]);
    expect(await call(a.lead, "read_entry", { entry })).toContain("zebra");
    const sql = `select count(*) as n from entries where session = '${theirs.id}'`;
    expect(await call(a.lead, "query_history", { sql })).toBe("n\n0\n(1 rows)");
    expect(await call(a.lead, "query_history", { sql, project: "b" })).not.toBe("n\n0\n(1 rows)");

    await expect(search("c")).rejects.toThrow('No project "c"');
    fs.mkdirSync(path.join(base, "b2"));
    manager.create("b", path.join(base, "b2"));
    await expect(search("b")).rejects.toThrow('"b" names 2 projects; give the id');
  });
});
