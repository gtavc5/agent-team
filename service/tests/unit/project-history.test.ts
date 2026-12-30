// Every folder is part of a project; the workspaces from before projects
// are its history, which the lead can search and read.
import { historyKey } from "../../src/session/acp/capabilities";
import { describe, it, expect } from "vitest";
import { execFileSync } from "child_process";
import * as fs from "fs";
import * as path from "path";
import type { ModelOption } from "../../src/config/presets";
import { ProjectStore } from "../../src/project/store";
import { closeHistory, saveIndex, saveWorkspace } from "../../src/workspace/state";
import type { Message, WorkspaceState } from "../../src/workspace/types";
import type { Workspace } from "../../src/workspace/workspace";
import { childTrace, historyMessage, userMessage as msg } from "./helpers/history";
import { savedAgent, seededLeadTool, startSeededServer } from "./helpers/seeded-server";
import { testDirectory } from "./helpers/temp-directory";

const MODELS: ModelOption[] = [{ id: "gpt-6-astra", backend: "codex", label: "GPT-6 Astra" }];

interface SeededWorkspace {
  id: string;
  name: string;
  cwd: string;
  messages: Message[];
  archived?: boolean;
  projectLink?: WorkspaceState["projectLink"];
  agents?: WorkspaceState["agents"];
  aside?: WorkspaceState["aside"];
}

function createFixture() {
  const base = testDirectory("agent-team-project-history-");
  fs.writeFileSync(path.join(base, "config.toml"), "[pi]\nenabled = false\n");
  const root = path.join(base, "repo");
  fs.mkdirSync(path.join(root, "wt"), { recursive: true });
  const store = new ProjectStore(base);
  const ids: string[] = [];

  const addWorkspace = (spec: SeededWorkspace) => {
    const now = Date.now();
    const last = spec.messages.at(-1)?.timestamp;
    saveWorkspace(base, {
      id: spec.id,
      name: spec.name,
      project: path.basename(spec.cwd),
      hostId: "local",
      cwd: spec.cwd,
      agents: spec.agents ?? [savedAgent(`a-${spec.id}`, "A", spec.cwd)],
      createdAt: now,
      lastActivityAt: last ?? now,
      archivedAt: spec.archived ? 1 : null,
      ...(spec.projectLink && { projectLink: spec.projectLink }),
      ...(spec.aside && { aside: spec.aside }),
      messages: spec.messages,
    });
    ids.push(spec.id);
    return spec.id;
  };

  const addProject = (name: string, projectRoot = root, leadId = `lead-${ids.length + 1}`) => {
    fs.mkdirSync(path.join(projectRoot, "wt"), { recursive: true });
    const project = store.create(name, projectRoot);
    project.lead = { workspaceId: leadId, hostId: "local" };
    store.save(project);
    addWorkspace({
      id: leadId,
      name,
      cwd: projectRoot,
      messages: [],
      projectLink: { projectId: project.id, role: "lead" },
    });
    return { project, leadId };
  };

  const boot = async () => {
    saveIndex(base, ids);
    closeHistory(base);
    return startSeededServer(base, base, MODELS);
  };

  return { base, root, store, addWorkspace, addProject, boot };
}

describe("a folder's project", () => {
  it("comes into being once, with its lead, and a worktree belongs to its repository", async () => {
    const fx = createFixture();
    const repo = path.join(fx.base, "clice");
    fs.mkdirSync(repo);
    const git = (...a: string[]) => execFileSync("git", a, { cwd: repo, stdio: "pipe" });
    git("init", "-q");
    git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "x");
    git("worktree", "add", "-q", path.join(fx.base, "clice-fix"));

    await using run = await fx.boot();
    const manager = run.server["projects"];
    const project = manager.ensureFor(repo);
    expect(project).toMatchObject({ name: "clice", root: fs.realpathSync(repo) });
    expect(run.server["registry"].root(project.leadWorkspaceId!)!.agents.size).toBe(1);
    expect(manager.ensureFor(repo).id).toBe(project.id);
    expect(manager.ensureFor(path.join(fx.base, "clice-fix")).id).toBe(project.id);
    expect(manager.list()).toHaveLength(1);
    expect(() => manager.create("again", repo)).toThrow(`${repo} is already the project "clice"`);

    // Outside git a folder is its own repository.
    const notes = path.join(fx.base, "notes");
    fs.mkdirSync(notes);
    expect(manager.ensureFor(notes)).toMatchObject({ name: "notes", root: notes });
  });

  it("keeps detached archives independent of a new project at the same path", async () => {
    const fx = createFixture();
    fx.addWorkspace({
      id: "old-1",
      name: "older",
      cwd: fx.root,
      messages: [msg("m2", "hi", 2)],
      archived: true,
    });
    await using run = await fx.boot();
    const manager = run.server["projects"];
    const past = run.server["registry"].root("old-1")!;
    const project = manager.ensureFor(fx.root);
    manager.setArchived(project.id, true);
    manager.restored(past);
    expect(past.projectLink).toBeUndefined();
    expect(project.archivedAt).toBeGreaterThan(0);
    manager.ensureFor(fx.root);
    expect(project.archivedAt).toBeNull();
  });
});

describe("the lead's history tools", () => {
  it("filters history by the on-disk folder, including a missing worktree tail", async () => {
    const fx = createFixture();
    const { leadId } = fx.addProject("clice");
    const alias = path.join(fx.root, "WT");
    fx.addWorkspace({
      id: "old-1",
      name: "sub",
      cwd: path.join(fx.root, "wt", "deleted", "sub"),
      messages: [msg("m1", "needle here", 1000)],
      archived: true,
    });
    fx.addWorkspace({
      id: "old-2",
      name: "other",
      cwd: path.join(fx.root, "wt-other"),
      messages: [msg("m2", "needle elsewhere", 2000)],
      archived: true,
    });
    await using run = await fx.boot();
    const leadTool = seededLeadTool(run.server, leadId);
    const hits = await leadTool("search_history", {
      query: "needle",
      folder: path.join(alias, "deleted"),
    });
    expect(hits.includes("needle here")).toBe(fs.existsSync(alias));
    expect(hits).not.toContain("needle elsewhere");
  });

  it("reach the archived sessions of no project in the repository's folders, the others with *", async () => {
    const fx = createFixture();
    const { leadId } = fx.addProject("clice");
    fx.addWorkspace({
      id: "old-1",
      name: "parser work",
      cwd: fx.root,
      messages: [msg("m1", "zebra in the repo", 1000)],
      archived: true,
    });
    fx.addWorkspace({
      id: "old-2",
      name: "sub",
      cwd: path.join(fx.root, "wt"),
      messages: [msg("m2", "zebra in a worktree", 2000)],
      archived: true,
    });
    fx.addWorkspace({
      id: "old-3",
      name: "elsewhere",
      cwd: path.join(fx.base, "other"),
      messages: [msg("m3", "zebra elsewhere", 3000)],
      archived: true,
    });
    await using run = await fx.boot();
    const leadTool = seededLeadTool(run.server, leadId);
    const here = await leadTool("search_history", { query: "zebra" });
    expect(here).toContain("zebra in the repo");
    expect(here).toContain("zebra in a worktree");
    expect(here).not.toContain("zebra elsewhere");
    expect(await leadTool("search_history", { query: "zebra", project: "*" })).toContain(
      "zebra elsewhere",
    );
    // query_history lists them, as far as search_history reaches.
    const sql = "select name from sessions where archived_at is not null order by name";
    expect(await leadTool("query_history", { sql })).toBe("name\nparser work\nsub\n(2 rows)");
    expect(await leadTool("query_history", { sql, project: "*" })).toContain("elsewhere");
  });

  it("search everything recorded: tool calls and output, thinking, subagents; read an entry by lines", async () => {
    const fx = createFixture();
    const { leadId } = fx.addProject("clice");
    const log = Array.from({ length: 300 }, (_, i) =>
      i === 249 ? "FAILED: TemplateResolver.PartialSpec" : `test ${i + 1} ok`,
    ).join("\n");
    fx.addWorkspace({
      id: "old-1",
      name: "crash hunt",
      cwd: fx.root,
      archived: true,
      messages: [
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
      ],
    });
    await using run = await fx.boot();
    const w = run.server["registry"].root("old-1")!;
    expect(w.messagesLoaded).toBe(false);
    const leadTool = seededLeadTool(run.server, leadId);
    const search = (args: Record<string, unknown>) => leadTool("search_history", args);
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
    const fx = createFixture();
    const { leadId } = fx.addProject("clice");
    const wId = fx.addWorkspace({
      id: "old-1",
      name: "crash hunt",
      cwd: fx.root,
      archived: true,
      messages: [msg("u1", "one", 1), msg("u2", "two", 2)],
    });
    await using run = await fx.boot();
    const leadTool = seededLeadTool(run.server, leadId);
    const rows = await leadTool("query_history", {
      sql: `select s.name, e.kind, count(*) as n from entries e join sessions s on s.id = e.session
            where e.session = '${wId}' group by s.name, e.kind`,
    });
    expect(rows.split("\n")).toEqual(["name\tkind\tn", "crash hunt\tsaid\t2", "(1 rows)"]);
    expect(
      await leadTool("query_history", {
        sql: `select json_extract(body, '$.content') as c from messages where session = '${wId}' order by seq`,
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
    const fx = createFixture();
    const a = fx.addProject("a", fx.root, "lead-a");
    const bRoot = path.join(fx.base, "repo-b");
    const b = fx.addProject("b", bRoot, "lead-b");
    const theirsId = fx.addWorkspace({
      id: "w-theirs",
      name: "theirs",
      cwd: path.join(bRoot, "wt"),
      archived: true,
      projectLink: { projectId: b.project.id, role: "worker" },
      messages: [msg("u1", "zebra", 1000)],
    });
    await using run = await fx.boot();
    const callA = seededLeadTool(run.server, a.leadId);
    expect(await callA("read_session", { session_id: theirsId })).toContain(
      `Session ${theirsId} "theirs"`,
    );
    const search = (project?: string) =>
      callA("search_history", {
        query: "zebra",
        ...(project === undefined ? {} : { project }),
      });
    expect(await search()).toContain("nothing matches");
    for (const project of ["B", b.project.id, "*"])
      expect(await search(project)).toContain(`${theirsId} "theirs"`);
    const found = await search("b");
    const entry = Number(/^- #(\d+) /m.exec(found)![1]);
    expect(await callA("read_entry", { entry })).toContain("zebra");
    const sql = `select count(*) as n from entries where session = '${theirsId}'`;
    expect(await callA("query_history", { sql })).toBe("n\n0\n(1 rows)");
    expect(await callA("query_history", { sql, project: "b" })).not.toBe("n\n0\n(1 rows)");

    await expect(search("c")).rejects.toThrow('No project "c"');
    const b2 = path.join(fx.base, "b2");
    fs.mkdirSync(b2);
    run.server["projects"].create("b", b2);
    await expect(search("b")).rejects.toThrow('"b" names 2 projects; give the id');
  });
});

describe("standalone Chat history", () => {
  function seedRoom(extra?: (fx: ReturnType<typeof createFixture>) => void) {
    const fx = createFixture();
    const author = "a-author";
    const advisor = "a-advisor";
    fx.addWorkspace({
      id: "chat",
      name: "Chat",
      cwd: fx.root,
      agents: [savedAgent(author, "A", fx.root)],
      messages: [historyMessage("anchor", "needle parent", 1, { agentId: author })],
    });
    const anchor = { messageId: "anchor", author: "A", content: "needle parent" };
    fx.addWorkspace({
      id: "aside",
      name: "Aside",
      cwd: fx.root,
      agents: [savedAgent(advisor, "A", fx.root)],
      aside: {
        parentWorkspaceId: "chat",
        anchorMessageId: "anchor",
        anchor,
        advisors: {
          [advisor]: {
            agentId: advisor,
            contextMode: "fork",
            forkedFrom: { workspaceId: "chat", agentId: author, messageId: "anchor" },
          },
        },
      },
      messages: [],
    });
    fx.addWorkspace({
      id: "sibling",
      name: "Sibling",
      cwd: fx.root,
      archived: true,
      aside: {
        parentWorkspaceId: "chat",
        anchorMessageId: "anchor",
        anchor,
        advisors: {},
      },
      messages: [msg("m", "needle sibling", 2)],
    });
    extra?.(fx);
    return { fx, author, advisor };
  }

  it("searches only this room by default and keeps Aside lookups within the room", async () => {
    let targetLeadId = "";
    const { fx } = seedRoom((f) => {
      f.addWorkspace({
        id: "other",
        name: "Other",
        cwd: f.root,
        messages: [msg("m", "needle other", 3)],
      });
      const targetRoot = path.join(f.base, "repo-target");
      fs.mkdirSync(targetRoot, { recursive: true });
      const target = f.store.create("Target", targetRoot);
      targetLeadId = "lead-target";
      target.lead = { workspaceId: targetLeadId, hostId: "local" };
      f.store.save(target);
      f.addWorkspace({
        id: targetLeadId,
        name: "Target",
        cwd: targetRoot,
        projectLink: { projectId: target.id, role: "lead" },
        messages: [msg("m", "needle project", 4)],
      });
    });
    await using run = await fx.boot();
    const manager = run.server["projects"];
    const chat = run.server["registry"].root("chat")!;
    const aside = [...run.server["registry"].asides()].find((w) => w.id === "aside")!;
    const call = (w: Workspace, name: string, args: Record<string, unknown>) =>
      manager
        .toolsFor(w)
        .tools.find((t) => t.name === name)!
        .handler(args);

    const sql = "select name from sessions order by name";
    for (const w of [chat, aside]) {
      expect(await call(w, "query_history", { sql })).toBe("name\nAside\nChat\nSibling\n(3 rows)");
      const hits = await call(w, "search_history", { query: "needle" });
      expect(hits).toContain("needle sibling");
      expect(hits).toContain("needle parent");
      expect(hits).not.toContain("needle other");
      expect(await call(w, "read_session", { session_id: "sibling" })).toContain("needle sibling");
    }
    expect(
      await call(chat, "query_history", { sql: "select id from sessions", project: "Target" }),
    ).toBe(`id\n${targetLeadId}\n(1 rows)`);
    const all = await call(chat, "search_history", { query: "needle", project: "*" });
    expect(all).toContain("needle project");
    expect(all).toContain("needle other");
    const entry = Number(all.match(/#(\d+) · other /)?.[1]);
    await expect(call(aside, "read_entry", { entry })).rejects.toThrow("outside Chat");
    await expect(call(aside, "read_session", { session_id: "other" })).rejects.toThrow(
      "outside Chat",
    );
    await expect(call(aside, "search_history", { session_id: "other" })).rejects.toThrow(
      "outside Chat",
    );
    await expect(call(aside, "query_history", { sql, project: "*" })).rejects.toThrow("restricted");
    await expect(call(aside, "search_history", { project: "Target" })).rejects.toThrow(
      "restricted",
    );
  });

  it("reopens a fork's original Chat reference before and after promotion", async () => {
    const { fx, author, advisor } = seedRoom();
    await using run = await fx.boot();
    const manager = run.server["projects"];
    const chat = run.server["registry"].root("chat")!;
    const aside = [...run.server["registry"].asides()].find((w) => w.id === "aside")!;
    const call = (w: Workspace, name: string, args: Record<string, unknown>) =>
      manager
        .toolsFor(w)
        .tools.find((t) => t.name === name)!
        .handler(args);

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
    expect(await call(chat, "read_session", { session_id: "sibling" })).toContain("needle sibling");
    await expect(stale.handler({ entry })).rejects.toThrow("no longer available");
    for (const w of [chat, aside])
      expect(await call(w, "read_entry", { entry })).toContain("needle parent");
  });
});
