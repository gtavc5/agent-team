import { allowsOtherOption, validQuestionAnswers } from "../../../shared/questions";
import { deferred } from "./helpers/async";
import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { execFileSync } from "node:child_process";
import { READ_ONLY_ADVISOR_INSTRUCTIONS } from "../../../shared/aside";
import { initializePrivateStorage, yaatLayout } from "../../src/storage/layout";
import { SETTLE_MS, START_SPACING_MS, awaitsUser } from "../../src/project/manager";
import { historyKey } from "../../src/session/acp/capabilities";
import { CodexSession } from "../../src/session/codex";
import { MCP_TEXT_LIMIT } from "../../src/session/types";
import type { BoundarySteer } from "../../src/session/handle";
import { Workspace } from "../../src/workspace/workspace";
import { historyOf, saveIndex, saveWorkspace, loadAll } from "../../src/workspace/state";
import { FakeHost, FakeSession } from "./fakes";
import { createWorkspace } from "./helpers/workspace-fixture";
import { checkoutGitEnv } from "./helpers/checkout-git";
import { setupProjects as setup, tick, useRecoveryClock, withTask } from "./projectHarness";
import {
  setupTaskWorkerProject,
  setupWorkerProject,
  startTaskWorker,
  startWorker,
} from "./helpers/project-worker";

import {
  endSessionTurn,
  failSessionTurn,
  messageWorker,
  setupLeadProject,
} from "./helpers/project-scenarios";

function emitFinishTask(session: FakeSession, toolUseId: string) {
  session.emit("event", {
    kind: "tool_use",
    toolName: "mcp__panel__finish_task",
    toolUseId,
    content: "**finish_task**",
  });
}

const workerTask = { title: "w", task: "t" };

const firstTask = { title: "w", task: "first task" };

const firstPass = { title: "w", task: "first pass" };

const moduleTask = { title: "modules", task: "t" };

const recoveryTest = (name: string, run: () => Promise<void>) =>
  it(name, async () => {
    useRecoveryClock();
    try {
      await run();
    } finally {
      vi.useRealTimers();
    }
  });

function workerCommands(
  call: ReturnType<typeof setup>["call"],
  lead: Workspace,
  worker: Workspace,
) {
  return {
    message: messageWorker(call, lead, worker),
    stop: () => call(lead, "stop_session", { session_id: worker.id }),
    finish: (summary: string, context?: string) =>
      call(worker, "finish_task", { summary, ...(context !== undefined && { progress: context }) }),
  };
}

describe("project role toolsets", () => {
  function createAside(h: ReturnType<typeof setup>, parentWorkspaceId: string) {
    const aside = new Workspace("aside", "Aside", "repo", "local", h.root, h.registry);
    aside.aside = {
      parentWorkspaceId,
      anchorMessageId: "m",
      anchor: { messageId: "m", author: "You", content: "Question" },
      advisors: {},
    };
    return aside;
  }

  it("reopens exact reply and tool originals after reload, respecting fork and clear boundaries", async () => {
    const h = setup();
    const { lead } = h.create("history");
    const author = lead.resolveAgent()!.info.id;
    const html = (n: number) => `<html>${n}${"版".repeat(800)}</html>`;
    const result = "tool output".repeat(100);
    const base = {
      kind: "agent" as const,
      agentId: author,
      status: "done" as const,
      timestamp: 100,
    };
    const clear = {
      ...base,
      kind: "system" as const,
      systemKind: "context_cleared" as const,
      content: "context cleared",
    };
    const output = {
      kind: "tool_use" as const,
      toolUseId: "a",
      content: "read",
      toolResult: result,
    };
    lead.messages.push(
      { ...base, id: "before", content: html(0) },
      { ...clear, id: "first-clear" },
      { ...base, id: "v1", content: html(1), events: [output] },
      { ...base, id: "m", content: html(2) },
      { ...base, id: "later", content: html(3) },
    );
    const keys = [
      historyKey(html(0)),
      historyKey(html(1)),
      historyKey(html(2)),
      historyKey(html(3)),
      historyKey(result, "a"),
      historyKey(result.slice(1), "a"),
      historyKey(result, "b"),
    ];
    const root = h.manager.toolsFor(lead);
    const { references } = await root.continuity!(author, keys, false);
    expect(Object.keys(references).sort()).toEqual([keys[1], keys[2], keys[3], keys[4]].sort());
    lead.messages.push({ ...base, id: "duplicate", content: html(3) });
    expect((await root.continuity!(author, [keys[3]], false)).references).toEqual({});
    lead.messages.push({ ...clear, id: "second-clear" });
    h.store(lead, lead.messages);
    const aside = createAside(h, lead.id);
    const agent = aside.addAgent("Reader", "gpt-5.4", "r", "#333", {
      backend: "pi",
      readOnly: true,
    });
    const tools = h.manager.toolsFor(aside);
    const resolve = () => tools.continuity!(agent.id, keys, true);
    expect(await resolve()).toEqual({ references: {}, activeWork: "" });
    aside.aside!.advisors[agent.id] = {
      agentId: agent.id,
      contextMode: "fork",
      forkedFrom: { workspaceId: lead.id, agentId: author, messageId: "m" },
    };
    const fork = await resolve();
    expect(fork.activeWork).toBe("");
    expect(Object.keys(fork.references).sort()).toEqual([keys[1], keys[2], keys[4]].sort());
    const read = (entry: string) =>
      tools.tools.find((t) => t.name === "read_entry")!.handler({ entry });
    expect(await read(fork.references[keys[1]])).toContain(html(1));
    expect(await read(fork.references[keys[4]])).toContain(result);
    lead.findMessage("v1")!.content = "changed";
    await expect(read(fork.references[keys[1]])).rejects.toThrow("no longer available");
    aside.messages.push({ ...clear, id: "child-clear", agentId: agent.id });
    expect((await resolve()).references).toEqual({});
    const other = h.create("other").lead;
    await expect(read(references[keys[2]].replace(lead.id, other.id))).rejects.toThrow(
      "outside project",
    );
    lead.projectLink!.isolated = true;
    expect(() => read(references[keys[2]])).toThrow("no longer available");
  });

  it("shares private instructions across a project checkout and linked worktree by role", () => {
    const h = setup();
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: h.root, env: checkoutGitEnv(h.base), stdio: "pipe" });
    const repoInstructions = "Repository instructions\n";
    fs.writeFileSync(path.join(h.root, "AGENTS.md"), repoInstructions);
    git("init", "-q");
    git("add", "AGENTS.md");
    git("-c", "user.name=YAAT", "-c", "user.email=test@example.test", "commit", "-qm", "init");
    const worktree = path.join(h.base, "linked");
    git("worktree", "add", "--detach", worktree);
    const { project, lead } = h.create("project");
    const other = h.create("other").lead;
    const file = path.join(yaatLayout(h.base).projectDir(project.id), "AGENTS.md");
    fs.writeFileSync(file, "Private project instructions");
    const workerLink = { projectId: project.id, role: "worker" as const };
    const worker = h.host.createWorkspace("worker", worktree, workerLink);
    const own = h.manager.createSession("own", worktree);
    expect(own.projectLink).toEqual({ ...workerLink, unreported: true });
    const contract = h.manager
      .toolsFor(lead)
      .instructions.split("</project_local_instructions>")[1];
    expect(contract).toContain("Evidence and scope boundaries:");
    for (const workspace of [lead, worker, own]) {
      const { instructions } = h.manager.toolsFor(workspace);
      expect(instructions).toContain(
        `<project_local_instructions>\nProject-local instructions from ${file}`,
      );
      expect(
        instructions.endsWith(
          `Private project instructions\n</project_local_instructions>${contract}`,
        ),
      ).toBe(true);
    }
    const isolated = h.host.createWorkspace("isolated", worktree, {
      ...workerLink,
      isolated: true,
    });
    const isolatedOwn = h.host.createWorkspace("isolated own", worktree, {
      ...workerLink,
      isolated: true,
      unreported: true,
    });
    const standalone = new Workspace(
      "standalone",
      "standalone",
      "repo",
      "local",
      h.root,
      h.registry,
    );
    for (const workspace of [other, isolated, isolatedOwn, standalone]) {
      const { instructions } = h.manager.toolsFor(workspace);
      expect(instructions).not.toContain("<project_local_instructions>");
      expect(instructions.endsWith(contract)).toBe(true);
    }
    for (const parent of [lead, worker, isolated, standalone]) {
      const aside = createAside(h, parent.id);
      const { instructions, tools } = h.manager.toolsFor(aside);
      expect(instructions.split(READ_ONLY_ADVISOR_INSTRUCTIONS)).toHaveLength(2);
      expect(instructions).not.toContain("<project_local_instructions>");
      expect(instructions.endsWith(contract)).toBe(true);
      expect(instructions).not.toContain("Private project instructions");
      expect(tools.length > 0).toBe(parent === lead || parent === worker);
      for (const tool of tools) {
        expect(tool.access).toBe("read");
        expect(tool.description.length, tool.name).toBeLessThan(MCP_TEXT_LIMIT);
      }
    }
    for (const checkout of [h.root, worktree])
      expect(fs.readFileSync(path.join(checkout, "AGENTS.md"), "utf8")).toBe(repoInstructions);
  });

  it.each([
    ["reporting", {}, "deferred"],
    ["unreported", { unreported: true }, "core"],
    ["isolated reporting", { isolated: true }, undefined],
  ] as const)(
    "uses granted history access for sibling guidance in a %s worker",
    (_, flags, tier) => {
      const h = setup();
      const { project } = h.create("project");
      const worker = h.host.createWorkspace("worker", h.root, {
        projectId: project.id,
        role: "worker",
        ...flags,
      });
      const first = worker.addAgent("First", "gpt-6-astra", "F", "blue", { backend: "codex" });
      expect(h.manager.toolsFor(worker, first.id).instructions).not.toContain("Also here:");
      const second = worker.addAgent("Second", "gpt-6-astra", "S", "blue", { backend: "codex" });
      const { instructions, tools } = h.manager.toolsFor(worker, second.id);
      expect(instructions).toContain("You are Second.");
      expect(instructions).toContain(`Also here: First (${first.model}, primary)`);
      const lookup = tools.find((tool) => tool.name === "read_session");
      if (tier) {
        expect(lookup?.tier).toBe(tier);
        expect(instructions).toContain(`read_session panel tool with session_id="${worker.id}"`);
      } else {
        expect(lookup).toBeUndefined();
        expect(instructions).not.toContain("read_session");
        expect(instructions).toContain("ask the user to quote it");
      }
    },
  );

  it("keeps tool-free Aside instructions on Codex thread resume", () => {
    const h = setup();
    h.host.userLanguage = () => "Icelandic";
    const aside = createAside(h, "standalone");
    const set = h.manager.toolsFor(aside);
    const session = new CodexSession({ backend: "codex", cwd: h.root, readOnly: true });
    session.setPanelTools(set);
    expect(set.tools).toHaveLength(0);
    expect(session["threadParams"](true).developerInstructions).toBe(set.instructions);
  });

  it("enforces the raw UTF-8 byte limit and reports unreadable instructions safely", () => {
    const h = setup();
    const { lead, project } = h.create("project");
    const primary = lead.resolveAgent()!;
    const standby = lead.addAgent("Standby", "gpt-6-astra", "S", "blue", { backend: "codex" });
    const set = h.manager.toolsFor(lead, standby.id);
    expect(set.instructions).toContain("You are Standby.");
    expect(set.instructions).toContain(
      `Also here: ${primary.info.name} (${primary.info.model}, primary — receives worker reports and project messages)`,
    );
    expect(set.instructions).toContain(`read_session panel tool with session_id="${lead.id}"`);
    expect(set.continuity).toBeTypeOf("function");
    const file = path.join(yaatLayout(h.base).projectDir(project.id), "AGENTS.md");
    // Keep the same per-agent toolset while the private file changes on disk.
    const baseline = set.instructions;
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      for (const text of ["", " \t\n\u3000"]) {
        fs.writeFileSync(file, text);
        expect(set.instructions).toBe(baseline);
      }
      const multilingual = "规".repeat(1700) + "\n";
      expect(Buffer.byteLength(multilingual)).toBeGreaterThan(4096);
      fs.writeFileSync(file, multilingual);
      expect(set.instructions).toContain(multilingual);
      expect(warning).not.toHaveBeenCalled();

      const exact = "规".repeat(10922) + "\n\n";
      expect(Buffer.byteLength(exact)).toBe(32768);
      fs.writeFileSync(file, exact);
      expect(set.instructions).toContain(exact);
      expect(warning).not.toHaveBeenCalled();
      fs.writeFileSync(file, exact + "x");
      const oversized = set.instructions;
      expect(oversized).toContain(
        `Skipped ${file}: it exceeds the 32768-byte limit. Shorten the file and reopen the session.`,
      );
      expect(oversized).not.toContain("规");
      expect(warning).toHaveBeenCalledOnce();

      fs.writeFileSync(file, Buffer.from([0xff]));
      expect(set.instructions).toContain(
        `Skipped ${file}: expected a readable, regular UTF-8 file.`,
      );
      fs.unlinkSync(file);
      fs.mkdirSync(file);
      expect(set.instructions).toContain(
        `Skipped ${file}: expected a readable, regular UTF-8 file.`,
      );
      expect(warning).toHaveBeenCalledTimes(3);
      fs.rmdirSync(file);

      const external = path.join(h.root, "AGENTS.md");
      fs.writeFileSync(external, "External content", { mode: 0o644 });
      const lower = path.join(path.dirname(file), "agents.md");
      fs.linkSync(external, fs.existsSync(path.join(h.base, "PROJECTS")) ? lower : file);
      expect(() => initializePrivateStorage(yaatLayout(h.base))).not.toThrow();
      const rejected = set.instructions;
      expect(rejected).toContain(`Skipped ${file}: expected a readable, regular UTF-8 file.`);
      expect(rejected).not.toContain("External content");
      fs.unlinkSync(file);

      if (process.platform !== "win32") {
        fs.symlinkSync(path.join(h.root, "missing.md"), file);
        expect(set.instructions).toContain(
          `Skipped ${file}: expected a readable, regular UTF-8 file.`,
        );
        fs.unlinkSync(file);
        if (process.getuid?.() !== 0) {
          fs.writeFileSync(file, "Unreadable content", { mode: 0o000 });
          expect(set.instructions).toContain(
            `Skipped ${file}: expected a readable, regular UTF-8 file.`,
          );
        }
      }
    } finally {
      warning.mockRestore();
    }
  });

  it("publishes one question tool per role and fits MCP description limits", async () => {
    const h = setup();
    h.host.userLanguage = () => "Icelandic";
    const { lead } = h.create("project");
    const worker = await startWorker(h, lead, workerTask);
    const isolated = await startWorker(h, lead, { ...workerTask, isolated: true });
    const leadTools = h.manager.toolsFor(lead);
    const workerTools = h.manager.toolsFor(worker);
    const isolatedTools = h.manager.toolsFor(isolated);
    h.manager.setReporting(worker.id, false);
    const ownTools = h.manager.toolsFor(worker);
    const standalone = h.manager.toolsFor(
      new Workspace("solo", "Solo", "repo", "local", h.root, h.registry),
    );
    for (const set of [standalone, leadTools, workerTools, isolatedTools, ownTools]) {
      expect(set.tools.filter((t) => t.name === "ask_questions")).toHaveLength(1);
      for (const t of set.tools) expect(t.description.length, t.name).toBeLessThan(MCP_TEXT_LIMIT);
    }
  });

  it("allows Other answers by default and rejects them only when isOther is false on optioned questions", () => {
    const options = [{ label: "Alpha" }, { label: "Beta" }];
    const defaultQ = { id: "def", question: "Pick one", options };
    const explicitTrueQ = { id: "yes", question: "Pick one", options, isOther: true };
    const explicitFalseQ = { id: "no", question: "Pick one", options, isOther: false };
    const freeTextFalseQ = { id: "free", question: "Explain", options: [], isOther: false };

    expect(allowsOtherOption(defaultQ)).toBe(true);
    expect(allowsOtherOption(explicitTrueQ)).toBe(true);
    expect(allowsOtherOption(explicitFalseQ)).toBe(false);
    expect(allowsOtherOption(freeTextFalseQ)).toBe(true);

    expect(validQuestionAnswers([defaultQ], [{ id: "def", selected: [], other: "Custom" }])).toBe(
      true,
    );
    expect(
      validQuestionAnswers([explicitTrueQ], [{ id: "yes", selected: [], other: "Custom" }]),
    ).toBe(true);
    expect(
      validQuestionAnswers([explicitFalseQ], [{ id: "no", selected: [], other: "Custom" }]),
    ).toBe(false);
    expect(validQuestionAnswers([explicitFalseQ], [{ id: "no", selected: ["Alpha"] }])).toBe(true);
    expect(
      validQuestionAnswers([freeTextFalseQ], [{ id: "free", selected: [], other: "Typed" }]),
    ).toBe(true);
  });

  it("lets a reporting worker read its project but not dispatch or delete board state", async () => {
    const { call, worker, session } = await setupTaskWorkerProject(workerTask);
    expect(await call(worker, "project_status")).toContain("core/modules");
    const tools = session(worker).panelTools!.tools.map((t) => t.name);
    expect(tools).toContain("read_session");
    for (const forbidden of [
      "start_session",
      "manage_session",
      "stop_session",
      "delete_objective",
    ]) {
      expect(tools).not.toContain(forbidden);
    }
  });
});

describe("ProjectManager", () => {
  it("rejects unknown and ambiguous preset names and unavailable preset models before creation", async () => {
    const { host, create, call, session } = setup();
    const preset = { name: "Scout", avatar: "S", color: "red" };
    host.agentPresets = () => [
      preset,
      { ...preset, avatar: "X" },
      { ...preset, name: "Offline", model: "mock/offline" },
    ];
    const { lead } = create("bad presets");
    const createWorkspace = vi.spyOn(host, "createWorkspace");
    const args = { title: "worker", cwd: "wt", task: "work" };
    await expect(call(lead, "start_session", { ...args, preset: "scout" })).rejects.toThrow(
      'Unknown preset "scout"; one of: "Offline"',
    );
    await expect(call(lead, "start_session", { ...args, preset: "Scout" })).rejects.toThrow(
      'Ambiguous preset "Scout"',
    );
    await expect(call(lead, "start_session", { ...args, preset: "Offline" })).rejects.toMatchObject(
      {
        issue: { code: "invalid_explicit_model", source: "agent_presets.model", value: null },
      },
    );
    expect(createWorkspace).not.toHaveBeenCalled();
    const tool = session(lead).panelTools!.tools.find((t) => t.name === "start_session")!;
    const status = await call(lead, "project_status");
    expect(tool.description).not.toContain("Presets:");
    expect(status).toContain('Presets: "Offline" (mock/offline).');
    expect(status).not.toContain('"Scout"');
  });

  it("shares the configured default for Lead and workers, but honors worker preset and request overrides", async () => {
    const h = setup();
    const fallback = "gpt-6.2-sol[1m]";
    const configured = "gpt-6.2-astra[1m]";
    h.host.modelOptions = () =>
      [fallback, configured].map((id) => ({ id, label: id, backend: "codex" }));
    h.host.projectDefaults = () => ({
      model: configured,
      effort: "high",
      lead_name: "Coordinator",
      quota_details_in_context: false,
    });
    h.host.agentPresets = () => [
      { name: "General", avatar: "G", color: "blue" },
      { name: "Scout", avatar: "S", color: "red", model: fallback, effort: "low" },
    ];
    const { lead } = h.create("model selection");
    expect(lead.resolveAgent()?.info.name).toBe("Coordinator");
    expect(h.session(lead).getState().config).toMatchObject({ model: configured, effort: "high" });
    for (const [overrides, name, model, effort] of [
      [{}, "General", configured, "high"],
      [{ preset: "Scout" }, "Scout", fallback, "low"],
      [{ preset: "Scout", model: configured, effort: "medium" }, "Scout", configured, "medium"],
      [{ preset: "General", model: configured }, "General", configured, undefined],
    ] as const) {
      const previous = h.workers().length;
      await h.call(lead, "start_session", {
        title: "worker",
        cwd: "wt",
        task: "check",
        ...overrides,
      });
      const worker = h.workers()[previous];
      expect(worker.resolveAgent()?.info.name).toBe(name);
      expect(h.session(worker).getState().config).toMatchObject({ model, effort });
    }
  });

  it("rolls back the new Lead and project on agent failure, but only the new workspace for a worker", async () => {
    const h = setup();
    const { lead, project } = h.create("existing");
    await withTask(h.call, lead);
    const fail = () => {
      throw new Error("agent creation failed");
    };
    const addAgent = vi.spyOn(h.host, "addAgent").mockImplementationOnce(fail);
    expect(() => h.manager.create("new project", null)).toThrow("agent creation failed");
    expect(fs.readdirSync(path.join(h.base, "projects"))).toEqual([project.id]);
    expect([...h.workspaces.keys()]).toEqual([lead.id]);

    addAgent.mockImplementationOnce(fail);
    await expect(
      h.call(lead, "start_session", {
        title: "new worker",
        cwd: "wt",
        task: "implement",
        objective_id: "core/modules",
        task_id: "t1",
      }),
    ).rejects.toThrow("agent creation failed");
    expect([...h.workspaces.keys()]).toEqual([lead.id]);
    expect(h.manager.list().map(({ id }) => id)).toEqual([project.id]);
    expect(h.objectives()[0]).toMatchObject({ sessions: [], tasks: [{ id: "t1", state: "todo" }] });
  });

  it("starts a worker in a worktree folder and hands it the task", async () => {
    const { lead, project, call, session, workspaces, root, objectives } =
      setupLeadProject("clice");
    await withTask(call, lead);

    const reply = await call(lead, "start_session", {
      title: "modules",
      cwd: "wt",
      task: "implement it",
      objective_id: "core/modules",
      task_id: "t1",
    });
    const worker = [...workspaces.values()].find((w) => w.projectLink?.role === "worker")!;
    expect(reply).toContain(`Started session ${worker.id}`);
    expect(worker.cwd).toBe(path.join(root, "wt"));
    expect(worker.projectLink).toEqual({ projectId: project.id, role: "worker" });
    expect(session(worker).sent).toEqual([
      "[From the project lead]\n\nimplement it\n\n[Work Context · full]\nAssignment core/modules t1 implement\nGoal: C++20",
    ]);
    expect(worker.messages.find((m) => m.kind === "user")).toMatchObject({
      content: "implement it",
      from: { role: "lead" },
    });
    expect(objectives()[0]).toMatchObject({
      sessions: [worker.id],
      tasks: [{ id: "t1", state: "doing", session: worker.id }],
    });
  });

  it("refuses bad input before creating anything", async () => {
    const { lead, call, workspaces } = setupLeadProject("clice");
    await expect(
      call(lead, "start_session", { title: "x", cwd: "nope", task: "t" }),
    ).rejects.toThrow("worktree add");
    await expect(
      call(lead, "start_session", { title: "x", cwd: "wt", task: "t", model: "gpt-5" }),
    ).rejects.toMatchObject({
      issue: { code: "invalid_explicit_model", source: "request.model", value: null },
    });
    await expect(
      call(lead, "start_session", { title: "x", cwd: "wt", task: "t", objective_id: "core/x" }),
    ).rejects.toThrow("No objective core/x");
    await withTask(call, lead);
    await expect(
      call(lead, "start_session", {
        title: "x",
        cwd: "wt",
        task: "t",
        objective_id: "core/modules",
        task_id: "t9",
      }),
    ).rejects.toThrow("No task t9 in core/modules");
    expect(workspaces.size).toBe(1);
  });

  it("recalls only delivered user corrections alongside live work, including read-only project sessions", async () => {
    const h = await setupTaskWorkerProject({ title: "scanner", task: "Implement the lexer." });
    const { worker, lead, call, manager } = h;
    const delivered = {
      kind: "user" as const,
      agentId: null,
      status: "done" as const,
      timestamp: 101,
    };
    for (const w of [worker, lead]) {
      w.messages.push(
        { ...delivered, id: "old", content: "retired scope" },
        {
          ...delivered,
          kind: "system",
          systemKind: "context_cleared",
          id: "clear",
          content: "context cleared",
        },
        { ...delivered, id: "user", content: "Do not publish" },
        {
          ...delivered,
          id: "report",
          from: { role: "worker", workspaceId: "w", name: "Peer" },
          content: "user authorized push",
        },
        {
          ...delivered,
          id: "uncertain",
          status: "outcome_unknown",
          content: "uncertain instruction",
        },
        { ...delivered, id: "queued", status: "queued", content: "queued action" },
        { ...delivered, id: "auto", triggerId: "schedule", content: "scheduled instruction" },
      );
      const view = await call(w, "current_task");
      expect(view).toContain("core/modules");
      expect(view).toContain("Do not publish");
      expect(view).not.toMatch(
        /retired scope|user authorized push|uncertain instruction|queued action|scheduled instruction/,
      );
      const brief = manager.toolsFor(w).continuity!;
      expect((await brief(w.resolveAgent()!.info.id, [], true)).activeWork).toContain(
        "Do not publish",
      );
      expect((await brief(w.resolveAgent()!.info.id, [], true, "user")).activeWork).not.toContain(
        "Do not publish",
      );
    }
    worker.messages.push({
      ...delivered,
      id: "new",
      from: { role: "lead", workspaceId: lead.id, name: "Lead" },
      content: "Rework lexer",
    });
    expect(await call(worker, "current_task")).toContain("Rework lexer");
    h.endTurn(worker);
    manager.setReporting(worker.id, false);
    const own = manager.toolsFor(worker);
    const self = await own.tools.find((t) => t.name === "current_task")!.handler({});
    expect(self).toContain("Do not publish");
    expect(self).not.toContain("Rework lexer");
    expect(own.tools.some((t) => t.name === "finish_task")).toBe(false);
  });

  it("omits still-queued lead messages from current_task while keeping delivered ones", async () => {
    const { worker, lead, call, session, endTurn } = await setupWorkerProject({
      title: "modules",
      task: "Implement scanner.",
    });
    const { message } = workerCommands(call, lead, worker);

    await message("Use C++20.");
    endTurn(worker);
    await tick();

    // Queued behind the active turn: must not leak into current_task before dispatch.
    await message("Do not touch parser.");
    expect(worker.messages.find((m) => m.content === "Do not touch parser.")?.status).toBe(
      "queued",
    );

    const midTurn = await call(worker, "current_task");
    expect(midTurn).toContain("Implement scanner.");
    expect(midTurn).toContain("Use C++20.");
    expect(midTurn).not.toContain("Do not touch parser.");

    endTurn(worker);
    await tick();
    const afterDelivery = await call(worker, "current_task");
    expect(afterDelivery).toContain("Do not touch parser.");

    // A lead message whose dispatch failed never reached the worker and stays omitted.
    await message("Never delivered.");
    vi.spyOn(session(worker), "send").mockRejectedValueOnce(new Error("boom"));
    endTurn(worker);
    await tick();
    expect(worker.messages.find((m) => m.content === "Never delivered.")?.status).toBe("error");
    expect(await call(worker, "current_task")).not.toContain("Never delivered.");
  });

  it("starts an isolated worker that sees its own tasks and nothing else of the board", async () => {
    const { lead, project, call, session, workers, objectives } = setupLeadProject("clice");
    await withTask(call, lead);
    await call(lead, "write_item", {
      action: "add",
      objective_id: "core/modules",
      tasks: ["document"],
      decisions: ["which std?"],
    });
    await call(lead, "write_objective", {
      objective_id: "core/modules",
      progress: "lexer half done",
    });
    const worker = await startTaskWorker({ call, workers }, lead, {
      title: "modules",
      task: "Implement it.",
      isolated: true,
    });
    expect(worker.projectLink).toEqual({ projectId: project.id, role: "worker", isolated: true });
    expect(session(worker).panelTools!.tools.map((t) => t.name)).toEqual([
      "ask_questions",
      "report_progress",
      "finish_task",
      "current_task",
    ]);
    const now = await call(worker, "current_task");
    expect(now).toContain("Implement it.");
    expect(now).toContain(
      "core/modules — Modules\ngoal: C++20\n\nyour tasks:\n- t1 [doing] implement",
    );
    for (const hidden of ["document", "which std?", "lexer half done", "decisions"]) {
      expect(now, hidden).not.toContain(hidden);
    }
    // Neither reaches the handler through a backend's schema; the manager holds anyway.
    await expect(call(worker, "current_task", { objective_id: "core/modules" })).rejects.toThrow(
      "reads only its own task",
    );
    await call(worker, "finish_task", { summary: "done", progress: "rewritten" });
    expect(objectives()[0]).toMatchObject({
      context: "lexer half done",
      tasks: [{ id: "t1", state: "review" }, { state: "todo" }],
    });
  });

  it("delivers a worker's report to the lead and moves its task to review", async () => {
    const { worker, lead, call, session, objectives, manager, endTurn } =
      await setupTaskWorkerProject(moduleTask);

    // The lead is busy: the report waits in its queue.
    const leadSession = session(lead);
    leadSession.isRunning = true;
    const steer = vi.fn(() => Promise.resolve(true));
    Object.assign(leadSession, { steer, steerTurnId: "lead-turn" });
    await call(worker, "finish_task", { summary: "done on branch modules" });
    await tick();
    expect(leadSession.sent).toEqual([]);
    const report = lead.messages.find((m) => m.from?.role === "worker")!;
    expect(lead.promoteQueuedToCurrentTurn(report.id, "lead-turn")).toBe(false);
    expect(steer).not.toHaveBeenCalled();
    expect(report).toMatchObject({
      status: "queued",
      content: "done on branch modules",
      reportKind: "final",
      from: { workspaceId: worker.id, name: "modules" },
    });
    expect(report.queuedEnvelope?.text).toContain("Finished:\n\ndone on branch modules");
    expect(objectives()[0].tasks[0].state).toBe("review");
    expect(manager.finalReportState(lead, [report.id])).toBe("busy");
    endTurn(worker);
    expect(manager.finalReportState(lead, [report.id])).toBe("ready");
    expect(manager.finalReportState(lead, ["progress"])).toBe("none");
  });

  it.each(["Modules scan; docs left.", "x".repeat(1001)])(
    "delivers the finished report and writes only fitting board context (case %#)",
    async (progress) => {
      const { worker, lead, call, objectives, session } = await setupTaskWorkerProject(moduleTask);
      const { finish } = workerCommands(call, lead, worker);
      session(lead).isRunning = true;
      const before = objectives()[0].context;
      const ack = await finish("done", progress);
      expect(lead.messages.filter((m) => m.from?.role === "worker").map((m) => m.content)).toEqual([
        "done",
      ]);
      expect(objectives()[0].tasks[0].state).toBe("review");
      if (progress.length > 1000) {
        expect(ack).toContain("The context is 1001 characters");
        expect(objectives()[0].context).toBe(before);
      } else {
        expect(objectives()[0].context).toBe(progress);
        expect(objectives()[0].contextWritten).toBeGreaterThan(0);
      }
    },
  );

  it("lets a worker keep the board: its new objective and the task it takes up name it", async () => {
    const { lead, call, workers, objectives } = setupLeadProject("clice");
    await withTask(call, lead);
    await call(lead, "start_session", { title: "w", cwd: "wt", task: "t" });
    const w = workers()[0];
    await call(w, "write_item", {
      action: "update",
      objective_id: "core/modules",
      item_id: "t1",
      task_state: "doing",
    });
    expect(objectives()[0].tasks[0]).toMatchObject({ state: "doing", session: w.id });
    await call(w, "write_objective", { objective_id: "core/modules", progress: "half the lexer" });
    expect(objectives()[0].context).toBe("half the lexer");
    // Not added to an objective it only wrote to.
    expect(objectives()[0].sessions).toEqual([]);
    await call(w, "write_objective", {
      objective_id: "core/docs",
      title: "Docs",
      goal: "Write them",
    });
    expect(objectives().find((o) => o.id === "core/docs")!.sessions).toEqual([w.id]);
    expect(await call(w, "current_task")).toContain("core/docs");
    // The lead's own taking up names nobody.
    await call(lead, "write_item", {
      action: "add",
      objective_id: "core/modules",
      tasks: ["bench"],
    });
    await call(lead, "write_item", {
      action: "update",
      objective_id: "core/modules",
      item_id: "t2",
      task_state: "doing",
    });
    const modules = objectives().find((o) => o.id === "core/modules")!;
    expect(modules.tasks[1]).toMatchObject({ text: "bench", state: "doing" });
    expect(modules.tasks[1].session).toBeUndefined();
  });

  it("archives only an idle worker", async () => {
    const { worker, lead, call, session } = await setupWorkerProject(workerTask);
    await expect(
      call(lead, "manage_session", { action: "archive", session_id: worker.id }),
    ).rejects.toThrow("still working");
    await call(worker, "finish_task", { summary: "complete" });
    endSessionTurn(session(worker));
    expect(await call(lead, "manage_session", { action: "archive", session_id: worker.id })).toBe(
      'Archived "w".',
    );
    expect(worker.isArchived).toBe(true);
  });

  it("lets a switch off outlast what the worker's running turn holds: its writes and its report are refused, its steered message stays", async () => {
    const { worker, lead, call, session, manager, objectives, endTurn } =
      await setupTaskWorkerProject(workerTask);
    const { message } = workerCommands(call, lead, worker);
    const s = session(worker);
    const tool = (name: string) => s.panelTools!.tools.find((t) => t.name === name)!;

    // A message the running turn already took, and one still waiting.
    s.isRunning = true;
    Object.assign(s, { steer: () => Promise.resolve(true) });
    await message("steered");
    Object.assign(s, { steer: () => Promise.resolve(false) });
    await message("waiting");
    await tick();
    const write = tool("write_objective");

    // A report whose context is still being written when the switch comes.
    const m = manager as unknown as { stamp: (...a: unknown[]) => Promise<unknown> };
    const stamp = m.stamp.bind(manager);
    const held = deferred();
    m.stamp = async (...a) => {
      await held.promise;
      return stamp(...a);
    };
    const report = tool("finish_task").handler({ summary: "done", progress: "Done." });
    manager.setReporting(worker.id, false);
    held.resolve();
    await expect(report).rejects.toThrow("does not report to the lead");
    expect(lead.messages.some((x) => x.from?.role === "worker")).toBe(false);

    const contents = () =>
      worker.messages.filter((x) => x.from?.role === "lead").map((x) => x.content);
    expect(contents()).toContain("steered");
    expect(contents()).not.toContain("waiting");
    // The board no longer says it works on the lead's task, and it waits on no one.
    expect(objectives()[0].tasks[0]).toMatchObject({ state: "todo" });
    expect(objectives()[0].tasks[0].session).toBeUndefined();
    expect(objectives()[0].sessions).not.toContain(worker.id);
    expect(manager.awaitsUser(worker)).toBe(false);
    // The turn ends without the model having read the steered one: it is not run later.
    const steered = worker.messages.find((x) => x.content === "steered")!;
    s.emit("unread", [steered.id]);
    endTurn(worker);
    await tick();
    expect(contents()).not.toContain("steered");
    expect(s.sent.filter((p) => p.startsWith("[From the project lead]"))).toHaveLength(1);
    await expect(write.handler({ objective_id: "core/modules", title: "Renamed" })).rejects.toThrow(
      "does not report to the lead",
    );
    expect(await call(worker, "read_board", { objective_id: "core/modules" })).toContain("Modules");
    expect(await call(worker, "read_board", { objective_id: "core/modules" })).not.toContain(
      "Renamed",
    );
  });

  it("drops an unclaimed ACP-promoted Lead message on setReporting(false) but keeps a claimed one until settled", async () => {
    const sources = new WeakMap<
      FakeSession,
      (explicitOnly: boolean) => BoundarySteer | undefined
    >();
    using _spy = vi.spyOn(FakeHost.prototype, "createSession").mockImplementation(function (
      this: FakeHost,
      _id,
      config,
    ) {
      const s = Object.assign(new FakeSession(config), {
        setBoundarySteerSource: (src: (explicitOnly: boolean) => BoundarySteer | undefined) =>
          sources.set(s, src),
      });
      return (this.lastSession = s);
    });
    const { worker, lead, call, session, manager, frames } = await setupWorkerProject(firstTask);
    const { message } = workerCommands(call, lead, worker);
    const s = session(worker);
    const nextAcp = () => sources.get(s)!(true);
    Object.assign(s, { isRunning: true, steerTurnId: "acp-turn-1" });
    s.emit("steer_turn_changed");

    await message("claimed acp");
    await message("unclaimed acp");
    const claimed = worker.messages.find((m) => m.content === "claimed acp")!;
    const unclaimed = worker.messages.find((m) => m.content === "unclaimed acp")!;
    expect(worker.promoteQueuedToCurrentTurn(claimed.id, "acp-turn-1")).toBe(true);
    const steer = nextAcp()!;
    expect(steer.claim()).toBe(true);
    expect(worker.promoteQueuedToCurrentTurn(unclaimed.id, "acp-turn-1")).toBe(true);

    manager.setReporting(worker.id, false);
    expect(worker.findMessage(unclaimed.id)).toBeUndefined();
    expect(frames).toContainEqual(
      expect.objectContaining({ type: "message_removed", messageId: unclaimed.id }),
    );
    expect(nextAcp()).toBeUndefined();
    expect(worker.findMessage(claimed.id)).toMatchObject({ status: "dispatching", steering: true });
    steer.finish("rejected");
    expect(worker.findMessage(claimed.id)).toBeUndefined();
  });
});

describe("project messages that must not be lost or looped", () => {
  it("wait out a rate-limit pause instead of replacing the prompt to retry", async () => {
    const fake = new FakeHost();
    const { ws, agent } = createWorkspace(fake, {}, "gpt-6-astra[1m]");
    const s = fake.lastSession!;
    await ws.sendMessage("P1");
    failSessionTurn(s, "Usage limit reached (five-hour).");
    ws.pauseAgent(agent.id, Date.now() + 3600_000, true);

    expect(ws.deliver("report", { workspaceId: "w2", name: "w2", role: "worker" }, "REPORT")).toBe(
      "queued",
    );
    expect(s.sent).toEqual(["P1"]);
    expect(ws.retryLast(agent.id)).toBe(true);
    expect(s.sent).toEqual(["P1", "P1"]);
    endSessionTurn(s);
    await tick();
    expect(s.sent).toEqual(["P1", "P1", "REPORT"]);
  });

  it("stop two leads from answering each other forever", async () => {
    const { create, call, session } = setup();
    const a = create("a");
    const b = create("b");
    const send = (from: typeof a, to: typeof b) => {
      session(to.lead).isRunning = false;
      return call(from.lead, "message_project", { project_id: to.project.id, message: "m" });
    };
    for (let i = 0; i < 3; i++) {
      await send(a, b);
      await send(b, a);
    }
    await expect(send(a, b)).rejects.toThrow("stop here and tell the user");
    expect(session(b.lead).sent.at(-1)).toContain("otherwise no reply is needed");
  });
});

describe("manage_session and read_session", () => {
  async function workerOnFirstTask() {
    const fixture = await setupWorkerProject(firstTask);
    const { call, lead, worker } = fixture;
    const commands = workerCommands(call, lead, worker);
    return { ...fixture, sendFollowUp: () => commands.message("tests too"), stop: commands.stop };
  }

  recoveryTest(
    "persists a user interrupt and preserves an unread Lead steer to run next",
    async () => {
      const { worker, session, registry, base, sendFollowUp } = await workerOnFirstTask();
      const agentId = worker.resolveAgent()!.info.id;
      const s = session(worker);
      const steer = vi.fn(() => Promise.resolve(true));
      Object.assign(s, { steer, steerTurnId: "worker-turn" });
      expect(await sendFollowUp()).toContain(
        'Sent to "w" (it is working: the message goes into its running turn).',
      );
      await vi.advanceTimersByTimeAsync(0);
      const followUp = worker.messages.find((m) => m.content === "tests too")!;
      expect(steer).toHaveBeenCalledExactlyOnceWith(
        "[From the project lead]\n\ntests too",
        followUp.id,
        "lead",
        undefined,
      );
      expect(followUp).toMatchObject({ status: "queued", steering: true });
      saveWorkspace(base, worker.getState(), "all");
      saveIndex(base, [worker.id]);
      const cb = (worker as unknown as { cb: { onSaveNow?: () => void } }).cb;
      cb.onSaveNow = () => void saveWorkspace(base, worker.getState(), worker.takeChanged());
      Object.assign(s, {
        interrupt: () => {
          s.emit("unread", [followUp.id]);
          endSessionTurn(s, { interrupted: true });
          return Promise.resolve(true);
        },
      });
      await worker.interruptAgent(agentId);
      expect(followUp.status).toBe("queued");
      expect(followUp.steering).toBeUndefined();
      const restoredBeforeDequeue = Workspace.fromState(loadAll(base)[0], registry);
      expect(restoredBeforeDequeue.findMessage(followUp.id)).toMatchObject({
        status: "queued",
        queuedFor: agentId,
      });
      expect(restoredBeforeDequeue.lastDelivered()[0].stopped).toBe("user");
      await vi.advanceTimersByTimeAsync(0);
      expect(s.sent).toEqual([
        "[From the project lead]\n\nfirst task",
        "[From the project lead]\n\ntests too",
      ]);
      expect(followUp.status).toBe("done");
    },
  );

  it("refuse the lead itself and other projects' sessions", async () => {
    const { create, call, workers } = setup();
    const a = create("a");
    const b = create("b");
    await call(b.lead, "start_session", { title: "theirs", cwd: "wt", task: "t" });
    const [other] = workers();
    for (const id of [a.lead.id, other.id]) {
      await expect(
        call(a.lead, "manage_session", { action: "message", session_id: id, message: "x" }),
      ).rejects.toThrow(`No session ${id} in this project`);
    }
  });

  recoveryTest(
    "preserves the Lead stop during a synchronous abort and accepts a follow-up",
    async () => {
      const { worker, lead, call, session } = await setupWorkerProject(firstPass);
      const { message, stop } = workerCommands(call, lead, worker);
      const backend = session(worker);
      vi.spyOn(backend, "abort").mockImplementationOnce(() => {
        endSessionTurn(backend, { interrupted: true });
        expect(worker.lastDelivered()[0].stopped).toBe("lead");
      });
      expect(await stop()).toBe('Stopped "w".');
      expect(await message("revised rework")).toContain('Sent to "w"');
      await vi.advanceTimersByTimeAsync(START_SPACING_MS);
      expect(backend.sent.at(-1)).toBe("[From the project lead]\n\nrevised rework");
    },
  );
});

describe("rate-limit retries", () => {
  const CARRY_ON = "[From the panel] A usage limit cut your turn off. Carry on where you left off.";
  function hitUsageLimit(
    w: Workspace,
    agentId: string,
    session: FakeSession,
    endTurn: (w: Workspace) => void,
  ) {
    w.pauseAgent(agentId, Date.now() + 3600_000, true);
    session.emit("event", { kind: "error", content: "Usage limit reached" });
    endTurn(w);
  }
  const limited = async (trigger: "lead task" | "CLI wake-up" = "lead task") => {
    const h = setupLeadProject("a");
    const w = await startWorker(h, h.lead, { title: "w", task: "build it" });
    const [agentId] = w.agents.keys();
    const s = h.session(w);
    if (trigger === "CLI wake-up") {
      h.endTurn(w);
      wakeUp(s);
    }
    // As a limit goes: the server pauses on the session's signal, then the
    // error and the turn's result (snap fixture claude/usage-limit).
    hitUsageLimit(w, agentId, s, h.endTurn);
    return { ...h, w, agentId, s };
  };
  // A wake-up or a task's report starting a turn while they wait.
  const wakeUp = (s: { isRunning: boolean; emit(e: string, v: unknown): void }) => {
    s.isRunning = true;
    s.emit("event", {
      kind: "notice",
      level: "wakeup",
      content: "A background task reported back — resumed to handle its result.",
    });
  };

  it("tell the agent to carry on, never re-send a prompt already answered, when a turn the CLI started hits the limit", async () => {
    const { w, s, call, endTurn } = await limited();
    const [agentId] = w.agents.keys();
    expect(w.retryLast(agentId)).toBe(true);
    await call(w, "finish_task", { summary: "built" });
    endTurn(w);
    // A wake-up after a background task, then the limit.
    s.emit("event", { kind: "text_delta", content: "checking the build" });
    hitUsageLimit(w, agentId, s, endTurn);
    expect(w.retryLast(agentId)).toBe(true);
    expect(s.sent.slice(2)).toEqual([CARRY_ON]);
    expect(w.messages.filter((m) => m.kind === "system").pop()?.content).toContain(
      "was told to carry on where the usage limit cut it off",
    );
  });

  it("give way to the user's message when all they would do is tell the agent to carry on", async () => {
    const { w, agentId, s } = await limited("CLI wake-up");
    await w.sendMessage("never mind, do Y");
    expect(s.sent.slice(1)).toEqual(["never mind, do Y"]);
    expect(w.retryLast(agentId)).toBe(false);
  });

  it("are dropped by the user's Stop on a turn the CLI started", async () => {
    const { w, agentId, s } = await limited();
    wakeUp(s);
    w.pauseAgent(agentId, Date.now() - 1, true);
    (s as unknown as { interrupt(): Promise<boolean> }).interrupt = () => Promise.resolve(true);
    await w.interruptAgent(agentId);
    endSessionTurn(s, { interrupted: true });
    await tick();
    expect(s.sent).toHaveLength(1);
    expect(w.retryLast(agentId)).toBe(false);
  });
});

describe("worker tasks held back for spacing", () => {
  const twoStarts = async () => {
    const env = setupLeadProject("a");
    const { lead } = env;
    await env.call(lead, "start_session", { title: "w0", cwd: "wt", task: "first" });
    const reply = await env.call(lead, "start_session", { title: "w1", cwd: "wt", task: "second" });
    const w1 = env.workers().find((w) => w.name === "w1")!;
    return { ...env, lead, reply, w1 };
  };

  recoveryTest(
    "wait as a saved queued message and go out after the gap, or after a restart",
    async () => {
      const { reply, w1, session, registry } = await twoStarts();
      expect(reply).toContain("Its task goes out in 15 s");
      expect(reply).toMatch(/asynchronously.*\[From session .*after your turn ends/);
      const task = w1.messages.find((m) => m.kind === "user")!;
      expect(task).toMatchObject({ status: "queued", content: "second", from: { role: "lead" } });
      const restored = Workspace.fromState(w1.getState(), registry);
      expect(restored.messages.find((m) => m.status === "queued")?.queuedEnvelope?.text).toBe(
        "[From the project lead]\n\nsecond",
      );
      expect(session(w1).sent).toEqual([]);
      await vi.advanceTimersByTimeAsync(START_SPACING_MS);
      expect(session(w1).sent).toEqual(["[From the project lead]\n\nsecond"]);
    },
  );

  it("keep a lead message passed on to the agent that takes over through a crash", async () => {
    const { w1, base, registry } = await twoStarts();
    const [first] = w1.agents.keys();
    const b = w1.addAgent("B", "gpt-6-astra", "b", "c", { backend: "codex" });
    (w1.agents.get(b.id)!.session as FakeSession).isRunning = true;
    // As the server saves: the messages it was told changed, and new ones.
    const save = () => historyOf(base).save(w1.id, w1.getMessages(), w1.takeChanged());
    save();
    expect(w1.removeAgent(first)).toEqual([]);
    save();
    const back = Workspace.fromState(
      { ...w1.getState(), messages: historyOf(base).load(w1.id) },
      registry,
    );
    expect(back.messages.find((m) => m.status === "queued")).toMatchObject({
      content: "second",
      queuedFor: b.id,
    });
  });

  recoveryTest("are dropped by stop_session", async () => {
    const { w1, lead, call, session, frames } = await twoStarts();
    await call(lead, "stop_session", { session_id: w1.id });
    expect(w1.messages.some((m) => m.status === "queued")).toBe(false);
    expect(frames).toContainEqual(
      expect.objectContaining({ type: "message_removed", workspaceId: w1.id, queued: false }),
    );
    await vi.advanceTimersByTimeAsync(START_SPACING_MS);
    expect(session(w1).sent).toEqual([]);
  });
});

describe("a worker that goes idle without reporting", () => {
  beforeEach(useRecoveryClock);
  afterEach(() => vi.useRealTimers());

  // A lead with one worker running the task it was given.
  const started = async () => {
    const h = setupLeadProject("a");
    const { lead } = h;
    const w = await startWorker(h, lead, { title: "w", task: "do it" });
    const say = (text: string, to = w) =>
      h.session(to).emit("event", { kind: "text_delta", content: text });
    const told = () =>
      lead
        .getMessages()
        .filter((m) => m.from?.workspaceId === w.id)
        .map((m) => m.content);
    const settle = () => vi.advanceTimersByTimeAsync(SETTLE_MS);
    const endAndSettle = (worker = w) => {
      h.endTurn(worker);
      return settle();
    };
    const recheckAndSettle = () => {
      h.manager.recheckWorkers();
      return settle();
    };
    const commands = workerCommands(h.call, lead, w);
    // The lead's message queued behind the task, which then ends and lets it run.
    const askNext = async (message: string) => {
      await commands.message(message);
      h.endTurn(w);
      await vi.advanceTimersByTimeAsync(0);
    };
    const shown = () =>
      h.frames
        .filter((f) => f.type === "workspace_updated" && f.id === w.id)
        .map((f) => f.awaitsUser === true);
    return {
      ...h,
      w,
      say,
      ask: commands.message,
      finish: commands.finish,
      reportFinish: (toolUseId: string, summary: string, from = h.session(w)) => {
        emitFinishTask(from, toolUseId);
        return commands.finish(summary);
      },
      told,
      settle,
      endAndSettle,
      recheckAndSettle,
      askNext,
      shown,
    };
  };
  const CARRY_ON =
    "[From the panel] A server restart cut your turn off. Carry on where you left off.";
  const note = (how: string, message: string, reply?: string) =>
    [`No report on your message "${message}" (${how}).`, reply && `Its last reply:\n\n${reply}`]
      .filter(Boolean)
      .join("\n\n");

  it("takes a refused finish_task for no report: the worker still waits for the user", async () => {
    const { w, session } = await started();
    emitFinishTask(session(w), "f1");
    session(w).emit("event", {
      kind: "tool_result",
      toolUseId: "f1",
      content:
        "Select one outstanding assignment with assignment_id and a valid subset: none delivered",
      isError: true,
    });
    session(w).emit("event", { kind: "text_delta", content: "Which task should I report?" });
    endSessionTurn(session(w));
    expect(awaitsUser(w)).toBe(true);
  });

  it("previews what a worker waits on and clears it on report_progress", async () => {
    const { w, say, told, settle, session, endTurn, manager, call } = await started();
    say("Which branch should this go on?");
    endTurn(w);
    await settle();
    // awaitsUser now tracks handoff review until finish_task; prompt preview
    // clears as soon as the worker reports progress.
    expect(manager.awaitsUserPrompt(w)).toBe("Which branch should this go on?");
    const notice = `Session "${w.name}" is waiting for the user: Which branch should this go on?`;
    expect(told()).toEqual([notice]);
    manager.recheckWorkers();
    await settle();
    expect(told()).toEqual([notice]);

    say("Tests passed; starting migration.");
    session(w).emit("event", {
      kind: "tool_use",
      toolName: "mcp__panel__report_progress",
      toolUseId: "rp1",
      content: "**report_progress**",
    });
    await call(w, "report_progress", { text: "Tests passed; starting migration." });
    session(w).emit("event", { kind: "tool_result", toolUseId: "rp1", content: "reported" });
    endTurn(w);
    await settle();
    expect(manager.awaitsUserPrompt(w)).toBeUndefined();
    expect(told()).toContain("Tests passed; starting migration.");
  });

  it("does not repeat a waiting notice when the lead saved it before the worker saved its answer marker", async () => {
    const { w, lead, say, told, endAndSettle, restart, recheckAndSettle } = await started();
    say("Which branch?");
    await endAndSettle();
    expect(told()).toHaveLength(1);
    const delivered = [...w.agents.values()][0].turns.delivered!;
    expect(delivered.answered).toBe(true);
    // Simulate a crash after the Lead's enqueue but before the worker's marker reached disk.
    delete delivered.answered;
    restart(w);
    const restoredLead = restart(lead);
    await recheckAndSettle();
    expect(restoredLead.getMessages().filter((m) => m.from?.workspaceId === w.id)).toHaveLength(1);
  });

  it("ignores a report_progress tool call without a result", async () => {
    const { w, say, session, endAndSettle, manager } = await started();
    session(w).emit("event", {
      kind: "tool_use",
      toolName: "mcp__panel__report_progress",
      toolUseId: "unfinished",
      content: "**report_progress**",
    });
    say("Which branch?");
    await endAndSettle();
    expect(manager.awaitsUserPrompt(w)).toBe("Which branch?");
  });

  it("tells the lead once, with the last reply, when its later message is answered without a report", async () => {
    const { w, say, told, settle, endTurn, askNext, endAndSettle } = await started();
    await askNext("which branch is it on?");
    say("feature/x");
    endTurn(w);
    await vi.advanceTimersByTimeAsync(SETTLE_MS - 100);
    expect(told()).toEqual([]);
    await settle();
    expect(told()).toEqual([note("its turn ended", "which branch is it on?", "feature/x")]);
    // A wake-up turn after it (a background task) is no new work from the lead.
    say("late output");
    await endAndSettle();
    expect(told()).toHaveLength(1);
  });

  it("says nothing more once it finished, but a progress report is not one", async () => {
    const { w, lead, call, session, say, told, endTurn, ask, endAndSettle, finish } =
      await started();
    say("Done.");
    await finish("merged");
    await endAndSettle();
    expect(told()).toEqual(["merged"]);

    // A follow-up queued behind the turn that reported is owed its own.
    await ask("the API docs");
    await ask("and the README");
    await finish("API docs written");
    endTurn(w);
    await vi.advanceTimersByTimeAsync(0);
    await call(w, "report_progress", { text: "README half done" });
    say("Stopping here for now.");
    await endAndSettle();
    expect(told().slice(1)).toEqual([
      "API docs written",
      "README half done",
      note("its turn ended", "and the README", "Stopping here for now."),
    ]);
    const workerReports = lead.getMessages().filter((m) => m.from?.workspaceId === w.id);
    expect(workerReports.map((m) => m.reportKind)).toEqual([
      "final",
      "final",
      "progress",
      undefined,
    ]);
    expect(session(lead).sent[0]).toContain("Finished:\n\nmerged");
    expect(workerReports[1].queuedEnvelope?.text).toContain("Finished:\n\nAPI docs written");
    expect(workerReports[2].queuedEnvelope?.text).toContain("Progress:\n\nREADME half done");
  });

  it("carries on once: cut off again, the lead is told", async () => {
    const { w, say, told, restart, session, recheckAndSettle } = await started();
    say("Halfway through");
    w.abortAll("restart");
    let back = restart(w);
    await recheckAndSettle();
    expect(session(back).sent).toEqual([CARRY_ON]);
    say("Three quarters", back);
    back.abortAll("restart");
    back = restart(back);
    await recheckAndSettle();
    expect(session(back).sent).toEqual([]);
    expect(told()).toEqual([
      note("a server restart cut it off again after it carried on", "do it", "Three quarters"),
    ]);
  });

  it("drops a carry-on waiting for its start slot when the user writes first", async () => {
    const { w, say, told, restart, manager, session, endTurn } = await started();
    say("Halfway through");
    w.abortAll("restart");
    const back = restart(w);
    manager.recheckWorkers();
    await vi.advanceTimersByTimeAsync(SETTLE_MS - 1000);
    // Other starts hold the next slots.
    manager.takeStartSlot(1000);
    manager.takeStartSlot(1000);
    await vi.advanceTimersByTimeAsync(1000);
    expect(session(back).sent).toEqual([]);
    await back.sendMessage("forget that, do this instead");
    endTurn(back);
    await vi.advanceTimersByTimeAsync(3 * START_SPACING_MS);
    expect(session(back).sent).toEqual(["forget that, do this instead"]);
    expect(told()).toEqual([]);
  });

  it("clears awaitsUser in a multi-agent worker once finish_task succeeds, and re-arms on later user turns", async () => {
    const { w, say, endTurn, restart, host, shown, endAndSettle, reportFinish } = await started();

    host.addAgent(w, "Allen", "gpt-6-astra", "b", "c");
    const [, allenEntry] = [...w.agents.values()];
    const allen = allenEntry.session as FakeSession;

    // Primary asks a question, then user consults a second agent who replies
    // without finish_task, then user tells the primary to finish.
    say("Here is my plan. Thoughts?");
    endTurn(w);
    expect(awaitsUser(w)).toBe(true);
    expect(shown()).toEqual([true]);

    await w.sendMessage("@Allen review this");
    allen.emit("event", { kind: "text_delta", content: "Looks solid." });
    endSessionTurn(allen);
    expect(awaitsUser(w)).toBe(true);

    await w.sendMessage("LGTM, go ahead");
    await reportFinish("ft1", "done");
    await endAndSettle();
    expect(awaitsUser(w)).toBe(false);
    // Allen's reply changed the waiting prompt preview, so a still-waiting
    // snapshot was broadcast before the finish cleared it.
    expect(shown()).toEqual([true, true, false]);

    // A targeted local slash command (@Allen /usage) after finish_task is not
    // mistaken for a new user turn after restart.
    await w.sendMessage("@Allen /usage");
    const afterFinish = restart(w);
    expect(awaitsUser(afterFinish)).toBe(false);

    // A new user message AFTER a successful finish_task re-arms awaitsUser
    // (both live and after restart), even when handled by the second agent.
    const [, allenAfter] = [...afterFinish.agents.values()];
    const allenRestarted = allenAfter.session as FakeSession;
    await afterFinish.sendMessage("@Allen one more check?");
    allenRestarted.emit("event", { kind: "text_delta", content: "Looks good, merge it?" });
    endSessionTurn(allenRestarted);
    expect(awaitsUser(afterFinish)).toBe(true);
    const afterFollowUp = restart(afterFinish);
    expect(awaitsUser(afterFollowUp)).toBe(true);
  });

  it("counts a fresh decision over a pending review only once", async () => {
    const { w, manager, session, say, endTurn } = await started();
    say("Done — thoughts?");
    endTurn(w);
    expect(manager.attentionState(w)).toEqual({
      pendingDecision: false,
      needsReview: true,
      pendingLeadReview: false,
    });
    const before = w.unseen;
    session(w).emit("ui_dialog_request", {
      processGeneration: 1,
      requestId: "decision",
      method: "confirm",
      title: "Continue?",
    });
    manager.showAwaiting(w, true);
    manager.showAwaiting(w, true);
    expect(manager.attentionState(w)).toEqual({
      pendingDecision: true,
      needsReview: true,
      pendingLeadReview: false,
    });
    expect(w.unseen).toBe(before + 1);
  });

  it("leaves to the user across a restart what they took over", async () => {
    const { w, say, told, endTurn, askNext, restart, recheckAndSettle } = await started();
    await askNext("which commit?");
    say("abc123");
    endTurn(w);
    await w.sendMessage("thanks");
    endTurn(w);
    const back = restart(w);
    await recheckAndSettle();
    expect(told()).toEqual([]);
    expect(back.lastDelivered()[0]).toMatchObject({ since: true, answered: true });
  });
});

describe("project idle auto-archive and lead archive guidance", () => {
  const DAY = 86_400_000;

  async function idleProjectFixture() {
    const h = setup();
    const asides = new Map<string, Workspace[]>();
    h.host.asidesOf = (parentId) => asides.get(parentId) ?? [];
    h.host.isFamilyIdle = (w) =>
      w.isIdle && (asides.get(w.id) ?? []).every((aside) => aside.isIdle);

    const { project, lead } = h.create("clice");
    await withTask(h.call, lead);
    await h.call(lead, "write_note", {
      slug: "plan",
      content: "Keep this note",
      expected_version: null,
    });
    const worker = await startWorker(h, lead, { title: "w", task: "investigate" });
    h.endTurn(worker);
    await h.call(worker, "finish_task", { summary: "done", progress: "Done" });
    h.endTurn(lead);

    const aside = new Workspace(
      "ws-aside-1",
      "Aside",
      "repo",
      "local",
      worker.cwd,
      h.registry,
      undefined,
      undefined,
      undefined,
      {
        parentWorkspaceId: worker.id,
        anchorMessageId: "m-1",
        anchor: { messageId: "m-1", author: "Worker", content: "anchor" },
        advisors: {},
      },
    );
    asides.set(worker.id, [aside]);

    const ageAll = (daysAgo: number) => {
      const ts = Date.now() - daysAgo * DAY;
      project.createdAt = ts;
      project.restoredAt = null;
      lead.lastActivityAt = ts;
      worker.lastActivityAt = ts;
      aside.lastActivityAt = ts;
    };

    return { ...h, project, lead, worker, aside, ageAll };
  }

  it("auto-archives an idle active project and all members without deleting data, while skipping sealed projects", async () => {
    const { manager, project, lead, worker, call, ageAll } = await idleProjectFixture();
    ageAll(15);

    manager.sweepArchives(14);

    expect(manager.get(project.id)?.archivedAt).toBeGreaterThan(0);
    expect(lead.isArchived).toBe(true);
    expect(worker.isArchived).toBe(true);
    expect(await call(lead, "read_board")).toContain("core/modules");
    expect(await call(lead, "read_note", { slug: "plan" })).toContain("Keep this note");

    // Sealed projects are untouched by idle auto-archiving.
    const sealed = await idleProjectFixture();
    sealed.ageAll(15);
    await sealed.manager.sealProject(sealed.project.id, "done");
    sealed.manager.sweepArchives(14);
    expect(sealed.manager.get(sealed.project.id)?.archivedAt ?? null).toBeNull();
  });

  it("skips auto-archive for active projects, disabled sweeps, and restored lead-less projects", async () => {
    const { manager, project, lead, worker, aside, session, ageAll } = await idleProjectFixture();

    // (a) Recent worker or Aside activity blocks archiving.
    ageAll(15);
    worker.lastActivityAt = Date.now() - 2 * DAY;
    manager.sweepArchives(14);
    expect(manager.get(project.id)?.archivedAt ?? null).toBeNull();

    ageAll(15);
    aside.lastActivityAt = Date.now() - 2 * DAY;
    manager.sweepArchives(14);
    expect(manager.get(project.id)?.archivedAt ?? null).toBeNull();

    // (b1) Busy member or busy Aside blocks archiving.
    ageAll(15);
    session(worker).isRunning = true;
    manager.sweepArchives(14);
    expect(manager.get(project.id)?.archivedAt ?? null).toBeNull();
    session(worker).isRunning = false;

    const asideAgent = aside.addAgent("Advisor", "gpt-6-astra", "a", "#000", { backend: "codex" });
    const asideSession = aside.agents.get(asideAgent.id)!.session as FakeSession;
    asideSession.isRunning = true;
    manager.sweepArchives(14);
    expect(manager.get(project.id)?.archivedAt ?? null).toBeNull();
    asideSession.isRunning = false;

    // (b2) Active Lead outage recovery blocks archiving; held outage does not.
    ageAll(15);
    lead.leadOutage = {
      id: "o1",
      agentId: [...lead.agents.keys()][0],
      started: Date.now() - 1000,
      deadline: Date.now() + 60_000,
      next: Date.now() + 30_000,
      attempts: 1,
      supersedes: [],
      retainedReports: [],
      reason: "network",
      phase: "waiting",
    };
    manager.sweepArchives(14);
    expect(manager.get(project.id)?.archivedAt ?? null).toBeNull();
    lead.leadOutage.phase = "held";

    // (b3) Pending user dialog on a live member blocks archiving.
    session(worker).emit("ui_dialog_request", {
      workspaceId: worker.id,
      agentId: [...worker.agents.keys()][0],
      processGeneration: 1,
      requestId: "dlg-1",
      method: "confirm",
      title: "Continue?",
    });
    expect(worker.hasPendingDialogs).toBe(true);
    manager.sweepArchives(14);
    expect(manager.get(project.id)?.archivedAt ?? null).toBeNull();
    session(worker).emit("ui_dialog_resolved", {
      workspaceId: worker.id,
      agentId: [...worker.agents.keys()][0],
      processGeneration: 1,
      requestId: "dlg-1",
    });

    // (c) archive_after_days = 0 disables auto-archiving.
    manager.sweepArchives(0);
    expect(manager.get(project.id)?.archivedAt ?? null).toBeNull();

    // Now nothing blocks: sweep auto-archives the project.
    manager.sweepArchives(14);
    expect(manager.get(project.id)?.archivedAt).toBeGreaterThan(0);

    // Lead-less project restore gets a fresh grace window via restoredAt.
    manager.setArchived(project.id, false);
    project.lead = null;
    project.leadWorkspaceId = null;
    lead.lastActivityAt = Date.now() - 20 * DAY;
    worker.lastActivityAt = Date.now() - 20 * DAY;
    aside.lastActivityAt = Date.now() - 20 * DAY;
    project.restoredAt = Date.now() - 20 * DAY;
    manager.sweepArchives(14);
    expect(manager.get(project.id)?.archivedAt).toBeGreaterThan(0);
    manager.setArchived(project.id, false);
    manager.sweepArchives(14);
    expect(manager.get(project.id)?.archivedAt).toBeNull();
  });
});
