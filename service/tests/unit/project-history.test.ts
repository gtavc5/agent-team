// Every folder is part of a project; the workspaces from before projects
// are its history, which the lead can search and read.
import { historyKey } from "../../src/session/acp/capabilities";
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

  it("keeps detached archives independent of a new project at the same path", () => {
    const { manager, root, old } = setup();
    const past = old("older", root, [msg("m2", "hi", 2)]);
    const project = manager.ensureFor(root);
    manager.setArchived(project.id, true);
    manager.restored(past);
    expect(past.projectLink).toBeUndefined();
    expect(project.archivedAt).toBeGreaterThan(0);
    manager.ensureFor(root);
    expect(project.archivedAt).toBeNull();
  });
});

describe("the lead's history tools", () => {
  it("filters history by the on-disk folder, including a missing worktree tail", async () => {
    const { root, search, old } = historyProject();
    const alias = path.join(root, "WT");
    old("sub", path.join(root, "wt", "deleted", "sub"), [msg("m1", "needle here", 1000)]);
    old("other", path.join(root, "wt-other"), [msg("m2", "needle elsewhere", 2000)]);
    const hits = await search({ query: "needle", folder: path.join(alias, "deleted") });
    expect(hits.includes("needle here")).toBe(fs.existsSync(alias));
    expect(hits).not.toContain("needle elsewhere");
  });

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
    expect(await search({ query: "resolver.cpp", depth: "subagents" })).toContain(
      "said by subagent, in a subagent",
    );
    expect(await search({ query: "overload", in: ["thinking"] })).toContain("thinking");

    // The whole output, by lines.
    const entry = Number(hit(failed));
    const lines = await leadTool("read_entry", { entry, offset: 249, limit: 3 });
    expect(lines).toContain("lines 249–251 of 300");
    expect(lines.split("\n").slice(1)).toEqual([
      "249: test 249 ok",
      "250: FAILED: TemplateResolver.PartialSpec",
      "251: test 251 ok",
      "(more: offset 252)",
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

describe("standalone Chat history", () => {
  function room() {
    const h = setup();
    const chat = h.old("Chat", h.root, [], false);
    const author = chat.resolveAgent()!.info.id;
    chat.messages.push(historyMessage("anchor", "needle parent", 1, { agentId: author }));
    const aside = h.old("Aside", h.root, [], false);
    const sibling = h.old("Sibling", h.root, [msg("m", "needle sibling", 2)], false);
    const advisor = aside.resolveAgent()!.info.id;
    for (const child of [aside, sibling]) {
      h.workspaces.delete(child.id);
      child.aside = {
        parentWorkspaceId: chat.id,
        anchorMessageId: "anchor",
        anchor: { messageId: "anchor", author: "A", content: "needle parent" },
        advisors: {},
      };
    }
    aside.aside!.advisors[advisor] = {
      agentId: advisor,
      contextMode: "fork",
      forkedFrom: { workspaceId: chat.id, agentId: author, messageId: "anchor" },
    };
    h.host.asidesOf = (id) => [aside, sibling].filter((w) => w.aside?.parentWorkspaceId === id);
    h.store(sibling, sibling.messages);
    const call = (w: Workspace, name: string, args: Record<string, unknown>) =>
      h.manager
        .toolsFor(w)
        .tools.find((t) => t.name === name)!
        .handler(args);
    return { ...h, chat, author, aside, advisor, sibling, call };
  }

  it("searches only this room by default and keeps Aside lookups within the room", async () => {
    const { chat, aside, sibling, call, root, old, create, saveAll } = room();
    const other = old("Other", root, [msg("m", "needle other", 3)], false);
    const { lead } = create("Target");
    lead.messages.push(msg("m", "needle project", 4));
    saveAll();
    const sql = "select name from sessions order by name";
    for (const w of [chat, aside]) {
      expect(await call(w, "query_history", { sql })).toBe("name\nAside\nChat\nSibling\n(3 rows)");
      const hits = await call(w, "search_history", { query: "needle" });
      expect(hits).toContain("needle sibling");
      expect(hits).toContain("needle parent");
      expect(hits).not.toContain("needle other");
      expect(await call(w, "read_session", { session_id: sibling.id })).toContain("needle sibling");
    }
    expect(
      await call(chat, "query_history", { sql: "select id from sessions", project: "Target" }),
    ).toBe(`id\n${lead.id}\n(1 rows)`);
    const all = await call(chat, "search_history", { query: "needle", project: "*" });
    expect(all).toContain("needle project");
    expect(all).toContain("needle other");
    const entry = Number(all.match(new RegExp(`#(\\d+) · ${other.id} `))![1]);
    await expect(call(aside, "read_entry", { entry })).rejects.toThrow("outside Chat");
    await expect(call(aside, "read_session", { session_id: other.id })).rejects.toThrow(
      "outside Chat",
    );
    await expect(call(aside, "search_history", { session_id: other.id })).rejects.toThrow(
      "outside Chat",
    );
    await expect(call(aside, "query_history", { sql, project: "*" })).rejects.toThrow("restricted");
    await expect(call(aside, "search_history", { project: "Target" })).rejects.toThrow(
      "restricted",
    );
  });

  it("reopens a fork's original Chat reference before and after promotion", async () => {
    const { chat, aside, sibling, author, advisor, manager, call } = room();
    const key = historyKey("needle parent");
    const entry = `${chat.id}/anchor/${key}`;
    for (const [w, id] of [
      [chat, author],
      [aside, advisor],
    ] as const) {
      expect(await manager.toolsFor(w).continuity!(id, [key], true)).toEqual({
        activeWork: "",
        references: { [key]: entry },
      });
      expect(await call(w, "read_entry", { entry })).toContain("needle parent");
    }
    const stale = manager.toolsFor(aside).tools.find((t) => t.name === "read_entry")!;
    const project = manager.planAttachment(chat);
    chat.projectLink = { projectId: project.id, role: "lead" };
    manager.publishAttachment(project, chat);
    expect(await call(chat, "search_history", { query: "needle" })).toContain("needle sibling");
    expect(await call(chat, "read_session", { session_id: sibling.id })).toContain(
      "needle sibling",
    );
    await expect(stale.handler({ entry })).rejects.toThrow("no longer available");
    for (const w of [chat, aside])
      expect(await call(w, "read_entry", { entry })).toContain("needle parent");
  });
});
