import { once } from "node:events";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { join } from "node:path";
import { createToolSearchExtension, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { ToolSchema } from "@modelcontextprotocol/sdk/types.js";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { transformToolsList } from "../../src/acp-provider/mcp/gateway";
import { ACP } from "../../src/acp-provider/primitives/constants";
import type { Project } from "../../src/project/store";
import {
  asideToolset,
  chatToolset,
  leadToolset,
  questionOnlyToolset,
  workerToolset,
  type PanelApi,
} from "../../src/project/tools";
import { panelToolset } from "../../src/session/panel-dispatch";
import { PanelSocket, type ToHost } from "../../src/session/panel-socket";
import piExtension from "../../src/session/pi-extension";
import {
  detectPanelRole,
  FOLDABLE_SUBAGENT_TOOLS,
  PANEL_GATEWAY_TOOL_NAME,
  resolveFoldedToolCall,
} from "../../src/session/pi-panel-folding";
import { filterRoleSkills, isPathUnder } from "../../src/session/pi-skill-filter";
import { testDirectory } from "./helpers/temp-directory";

type RegisteredTool = Parameters<ExtensionAPI["registerTool"]>[0];

const project: Project = { id: "proj-1", name: "YAAT", root: "/repo" } as Project;
const deepseekModel = {
  provider: "deepseek",
  id: "deepseek-flash",
  api: "openai-completions",
  compat: {},
};
const codexModel = {
  provider: "openai-codex",
  id: "gpt-6.3-astra",
  api: "openai-codex-responses",
  compat: { supportsMidConvoSystemMessages: true, supportsAdditionalTools: true },
};
const acpModel = {
  provider: ACP,
  id: "gemini-4-neon",
  api: ACP,
  compat: {},
};

const SUBAGENT_HELPER_FIXTURES: Array<{
  name: string;
  description: string;
  exposure: "direct" | "model-only";
  parameters: RegisteredTool["parameters"];
}> = [
  {
    name: "subagent",
    description: "Start child agents.",
    exposure: "direct",
    parameters: Type.Object({
      agent: Type.Optional(Type.String()),
      task: Type.Optional(Type.String()),
    }),
  },
  {
    name: "subagent_agents",
    description: "List the agents you can launch, or describe one.",
    exposure: "direct",
    parameters: Type.Object({ agent: Type.Optional(Type.String()) }),
  },
  {
    name: "subagent_status",
    description: "Show runs and child questions, or one run by id or prefix.",
    exposure: "direct",
    parameters: Type.Object({ id: Type.Optional(Type.String()) }),
  },
  {
    name: "subagent_steer",
    description: "Redirect a running run.",
    exposure: "direct",
    parameters: Type.Object({ id: Type.String(), message: Type.String() }),
  },
  {
    name: "subagent_resume",
    description: "Continue a finished or paused run.",
    exposure: "direct",
    parameters: Type.Object({ id: Type.String(), message: Type.Optional(Type.String()) }),
  },
  {
    name: "subagent_stop",
    description: "End runs; interrupt pauses them for resume.",
    exposure: "direct",
    parameters: Type.Object({ ids: Type.Array(Type.String()) }),
  },
  {
    name: "subagent_wait",
    description: "Block until runs finish; only when this turn needs the result.",
    exposure: "model-only",
    parameters: Type.Object({ id: Type.Optional(Type.String()) }),
  },
  {
    name: "subagent_reply",
    description: "Answer a child's question.",
    exposure: "direct",
    parameters: Type.Object({ replyTo: Type.String(), message: Type.String() }),
  },
];

afterEach(() => {
  vi.unstubAllEnvs();
});

async function harness(options?: {
  model?: object;
  readOnly?: boolean;
  withSubagents?: boolean;
  agentDir?: string;
  homeDir?: string;
  subagentsRoot?: string;
  preRegistered?: Array<{
    name: string;
    description?: string;
    exposure?: "direct" | "deferred" | "model-only" | "hidden";
    active?: boolean;
  }>;
}) {
  const frames: ToHost[] = [];
  let peer!: PanelSocket;
  const server = createServer((socket) => {
    peer = new PanelSocket(socket);
    peer.read<ToHost>((op) => frames.push(op));
  });
  await once(server.listen(0, "127.0.0.1"), "listening");

  vi.stubEnv("YAAT_PANEL_PORT", String((server.address() as AddressInfo).port));
  vi.stubEnv("YAAT_PANEL_TOKEN", "offline");
  vi.stubEnv("YAAT_PANEL_OWNER", undefined);
  vi.stubEnv("YAAT_READ_ONLY", options?.readOnly ? "1" : undefined);
  vi.stubEnv("PI_SUBAGENT_CHILD", undefined);
  vi.stubEnv("PI_CODING_AGENT_DIR", options?.agentDir);
  vi.stubEnv("YAAT_PI_SUBAGENTS_ROOT", options?.subagentsRoot);
  if (options?.homeDir) {
    vi.stubEnv("HOME", options.homeDir);
    vi.stubEnv("USERPROFILE", options.homeDir);
  }

  const hooks = new Map<string, (e: object, ctx: object) => unknown>();
  const registered = new Map<string, RegisteredTool>();
  let active = ["read", "bash", "edit", "write"];
  if (options?.withSubagents) {
    for (const tool of SUBAGENT_HELPER_FIXTURES) {
      registered.set(tool.name, {
        name: tool.name,
        label: tool.name,
        description: tool.description,
        parameters: tool.parameters,
        exposure: tool.exposure,
        execute: () => Promise.resolve({ content: [{ type: "text", text: "ok" }], details: {} }),
      });
      active.push(tool.name);
    }
  }
  for (const extra of options?.preRegistered ?? []) {
    registered.set(extra.name, {
      name: extra.name,
      label: extra.name,
      description: extra.description ?? extra.name,
      parameters: Type.Object({}),
      exposure: extra.exposure ?? "direct",
      execute: () =>
        Promise.resolve({ content: [{ type: "text", text: "third-party" }], details: {} }),
    });
    if (extra.active !== false) active.push(extra.name);
  }

  const pi = {
    registerCommand: () => {},
    events: { on: () => () => {} },
    on: (name: string, fn: (e: object, ctx: object) => unknown) => hooks.set(name, fn),
    getAllTools: () => [...registered.values()],
    getActiveTools: () => active,
    setActiveTools: (names: string[]) => {
      active = names;
    },
    registerTool: (tool: RegisteredTool) => registered.set(tool.name, tool),
  } as unknown as ExtensionAPI;

  await createToolSearchExtension()(pi);
  piExtension(pi);

  const ctx = {
    cwd: process.cwd(),
    sessionManager: {
      getSessionId: () => "session-1",
      getSessionFile: () => undefined,
      getHeader: () => ({}),
    },
    modelRegistry: {
      getProvider: () => undefined,
      getProviderAuthStatus: () => ({}),
      refresh: async () => {},
    },
    model: options?.model,
  };

  hooks.get("session_start")?.({}, ctx);
  await vi.waitFor(() => expect(frames[0]).toEqual({ kind: "auth", token: "offline" }));

  const cleanup = async () => {
    hooks.get("session_shutdown")?.({}, ctx);
    peer?.close();
    await once(server.close(), "close");
  };

  return {
    hooks,
    registered,
    frames,
    ctx,
    active: () => active,
    send: (frame: object) => peer.send(frame),
    disconnect: () => peer.close(),
    run: (name: string, event: object = {}, overrideCtx: object = ctx) =>
      hooks.get(name)?.(event, overrideCtx),
    cleanup,
  };
}

describe("role classification and ACP gateway parity", () => {
  it("classifies all panel roles and matches ACP gateway folded panel tool sets", () => {
    const api = {} as PanelApi;
    const cases = [
      {
        expectedRole: "lead",
        set: leadToolset(api, project, "/notes", []),
      },
      {
        expectedRole: "reporting_worker",
        set: workerToolset(api, "w1", project, "/notes", false, false),
      },
      {
        expectedRole: "isolated_reporting_worker",
        set: workerToolset(api, "w2", project, "/notes", true, false),
      },
      {
        expectedRole: "unreported",
        set: workerToolset(api, "w3", project, "/notes", false, true),
      },
      {
        expectedRole: "chat",
        set: chatToolset(api, "c1", "Ayanami"),
      },
    ] as const;

    for (const { expectedRole, set } of cases) {
      const wire = panelToolset(1, set);
      expect(detectPanelRole(wire.tools.map((t) => t.name))).toBe(expectedRole);
      expect(detectPanelRole(wire.tools.map((t) => `pi_${t.name}`))).toBe(expectedRole);

      const nativeDeferred = wire.tools
        .filter((t) => t.tier === "deferred")
        .map((t) => t.name)
        .sort();
      const mcpCatalog = wire.tools.map(({ name, description, schema }) =>
        ToolSchema.parse({ name: `pi_${name}`, description, inputSchema: schema }),
      );
      const { folded } = transformToolsList(mcpCatalog, false);
      const acpFolded = [...folded.keys()].map((n) => n.slice(3)).sort();
      expect(acpFolded).toEqual(nativeDeferred);
    }

    expect(
      detectPanelRole(
        panelToolset(1, asideToolset(api, project, "/notes")).tools.map((t) => t.name),
        true,
      ),
    ).toBe("aside");
    expect(detectPanelRole(panelToolset(1, questionOnlyToolset()).tools.map((t) => t.name))).toBe(
      "unknown",
    );
  });
});

describe("role-tiered skill filtering", () => {
  it("hides personal host skills across symlinks in project/aside sessions, hides council-mode in isolated worker/aside, and keeps all skills in chat", async () => {
    const root = testDirectory("yaat-skill-filter-");
    const hostPi = join(root, "host-pi");
    const piHome = join(root, "pi-home");
    const repo = join(root, "repo");
    const subagentsRoot = join(root, "pi-subagents");

    const hostPersonal = join(hostPi, "skills", "alas-pilot", "SKILL.md");
    const managed = join(piHome, "managed-skills", "yaat-browser", "SKILL.md");
    const repoSkill = join(repo, ".agents", "skills", "review", "SKILL.md");
    const council = join(subagentsRoot, "skills", "council-mode", "SKILL.md");

    for (const file of [hostPersonal, managed, repoSkill, council]) {
      mkdirSync(join(file, ".."), { recursive: true });
      writeFileSync(file, "---\nname: test\ndescription: test\n---\n");
    }
    symlinkSync(join(hostPi, "skills"), join(piHome, "skills"), "junction");

    const symlinkedPersonal = join(piHome, "skills", "alas-pilot", "SKILL.md");
    const skills = [
      {
        name: "alas-pilot",
        filePath: symlinkedPersonal,
        baseDir: join(piHome, "skills", "alas-pilot"),
      },
      {
        name: "comic-dl",
        filePath: join(hostPi, "skills", "comic-dl", "SKILL.md"),
        baseDir: join(hostPi, "skills", "comic-dl"),
      },
      {
        name: "yaat-browser",
        filePath: managed,
        baseDir: join(piHome, "managed-skills", "yaat-browser"),
      },
      { name: "review", filePath: repoSkill, baseDir: join(repo, ".agents", "skills", "review") },
      {
        name: "council-mode",
        filePath: council,
        baseDir: join(subagentsRoot, "skills", "council-mode"),
      },
    ];

    const namesFor = (role: Parameters<typeof filterRoleSkills>[1]["role"]) =>
      filterRoleSkills(skills, {
        role,
        agentDir: piHome,
        hostPiAgentDir: hostPi,
        piSubagentsRoot: subagentsRoot,
      }).map((s) => s.name);

    expect(namesFor("lead")).toEqual(["yaat-browser", "review", "council-mode"]);
    expect(namesFor("reporting_worker")).toEqual(["yaat-browser", "review", "council-mode"]);
    expect(namesFor("unreported")).toEqual(["yaat-browser", "review", "council-mode"]);
    expect(namesFor("isolated_reporting_worker")).toEqual(["yaat-browser", "review"]);
    expect(namesFor("aside")).toEqual(["yaat-browser", "review"]);
    expect(namesFor("chat")).toEqual([
      "alas-pilot",
      "comic-dl",
      "yaat-browser",
      "review",
      "council-mode",
    ]);

    // End-to-end before_agent_start verification for Lead, Isolated Worker, Chat, and Aside.
    const api = {} as PanelApi;
    for (const [label, set, expectedNames, readOnly] of [
      [
        "lead",
        leadToolset(api, project, "/notes", []),
        ["yaat-browser", "review", "council-mode"],
        false,
      ],
      [
        "isolated",
        workerToolset(api, "w", project, "/notes", true, false),
        ["yaat-browser", "review"],
        false,
      ],
      [
        "chat",
        chatToolset(api, "c", "Ayanami"),
        ["alas-pilot", "comic-dl", "yaat-browser", "review", "council-mode"],
        false,
      ],
      ["aside", asideToolset(api, project, "/notes"), ["yaat-browser", "review"], true],
    ] as const) {
      const h = await harness({
        model: deepseekModel,
        readOnly,
        withSubagents: true,
        agentDir: piHome,
        homeDir: root,
      });
      try {
        h.send(panelToolset(1, set));
        await vi.waitFor(() => expect(h.frames.some((f) => f.kind === "ready")).toBe(true));
        const options = {
          selectedTools: [...h.active()],
          sections: {} as Record<string, string>,
          skills: skills.map((s) => ({ ...s })),
        };
        await h.run("before_agent_start", { systemPromptOptions: options });
        expect(
          options.skills.map((s) => s.name),
          label,
        ).toEqual([...expectedNames]);
        if (label === "chat") {
          expect(options.selectedTools).toContain("subagent");
          expect(options.selectedTools).toContain("ask_questions");
        }
      } finally {
        await h.cleanup();
      }
    }
  });

  it("handles Windows-style paths and drive-letter casing deterministically on any host", () => {
    const winAgentDir = "C:\\Users\\Amagi\\.yaat\\state\\pi-home";
    const winHostPi = "c:\\users\\amagi\\.pi\\agent";
    const winSubagents = "C:\\Users\\Amagi\\.pi\\agent\\npm\\node_modules\\pi-subagents";

    expect(
      isPathUnder(
        "c:/users/amagi/.yaat/state/pi-home/skills/alas-pilot/SKILL.md",
        "C:\\Users\\Amagi\\.yaat\\state\\pi-home\\skills",
        (p) => p,
      ),
    ).toBe(true);
    expect(
      isPathUnder(
        "C:\\Users\\Amagi\\.yaat\\state\\pi-home\\managed-skills\\yaat-browser\\SKILL.md",
        "C:\\Users\\Amagi\\.yaat\\state\\pi-home\\skills",
        (p) => p,
      ),
    ).toBe(false);

    const winSkills = [
      {
        name: "alas-pilot",
        filePath: "C:\\Users\\Amagi\\.yaat\\state\\pi-home\\skills\\alas-pilot\\SKILL.md",
      },
      {
        name: "net-diag",
        filePath: "c:/users/amagi/.pi/agent/skills/net-diag/SKILL.md",
      },
      {
        name: "yaat-browser",
        filePath: "C:\\Users\\Amagi\\.yaat\\state\\pi-home\\managed-skills\\yaat-browser\\SKILL.md",
      },
      {
        name: "deploy",
        filePath: "D:\\src\\yaat\\.agents\\skills\\deploy\\SKILL.md",
      },
      {
        name: "council-mode",
        filePath:
          "C:\\Users\\Amagi\\.pi\\agent\\npm\\node_modules\\pi-subagents\\skills\\council-mode\\SKILL.md",
      },
    ];

    expect(
      filterRoleSkills(winSkills, {
        role: "lead",
        agentDir: winAgentDir,
        hostPiAgentDir: winHostPi,
        piSubagentsRoot: winSubagents,
        realpath: (p) => p,
      }).map((s) => s.name),
    ).toEqual(["yaat-browser", "deploy", "council-mode"]);

    expect(
      filterRoleSkills(winSkills, {
        role: "isolated_reporting_worker",
        agentDir: winAgentDir,
        hostPiAgentDir: winHostPi,
        piSubagentsRoot: winSubagents,
        realpath: (p) => p,
      }).map((s) => s.name),
    ).toEqual(["yaat-browser", "deploy"]);

    expect(
      filterRoleSkills(winSkills, {
        role: "chat",
        agentDir: winAgentDir,
        hostPiAgentDir: winHostPi,
        piSubagentsRoot: winSubagents,
        realpath: (p) => p,
      }).map((s) => s.name),
    ).toEqual(["alas-pilot", "net-diag", "yaat-browser", "deploy", "council-mode"]);
  });
});

describe("non-deferred native Pi tool folding", () => {
  it("folds deferred Lead panel tools and foldable pi-subagents helpers behind panel_tool, validates schemas, and dispatches both panel and nested calls", async () => {
    const h = await harness({ model: deepseekModel, withSubagents: true });
    try {
      const api = {} as PanelApi;
      const set = leadToolset(api, project, "/notes", []);
      h.send(panelToolset(1, set));
      await vi.waitFor(() => expect(h.active()).toContain(PANEL_GATEWAY_TOOL_NAME));

      // Core Lead tools stay direct; deferred panel tools stay out of active declarations.
      for (const core of [
        "write_item",
        "write_objective",
        "read_issue",
        "start_session",
        "manage_session",
        "project_status",
        "read_board",
        "read_note",
        "delete_objective",
        "ask_questions",
        "list_issues",
        "stop_session",
        "close_issues",
        "subagent",
        "subagent_wait",
      ]) {
        expect(h.active(), core).toContain(core);
      }
      for (const deferred of [
        "write_issues",
        "write_issue_group",
        "write_note",
        "search_history",
        "read_entry",
        "query_history",
        "list_projects",
        "message_project",
      ]) {
        expect(h.active(), deferred).not.toContain(deferred);
      }
      expect(h.active()).not.toContain("tool_search");

      const gateway = h.registered.get(PANEL_GATEWAY_TOOL_NAME)!;
      expect(gateway.exposure).toBe("direct");
      expect(gateway.description).toContain("write_issues(issues: object[])");
      expect(gateway.description).toContain("subagent_status(id?: string)");
      expect(gateway.description).not.toContain("subagent_wait(");

      // prepareLoadout hides the 6 foldable direct subagent helpers without hiding subagent or subagent_wait.
      const declared = h.active().map((name) => {
        const t = h.registered.get(name);
        return { name, description: t?.description ?? "", parameters: t?.parameters ?? {} };
      });
      const loadoutChanges = gateway.prepareLoadout?.({
        declared: declared as never,
        callable: declared as never,
        registered: declared as never,
        getExposure: (name) => h.registered.get(name)?.exposure ?? "direct",
        getNamespace: () => undefined,
        getPromptGuidelines: () => [],
      });
      expect(loadoutChanges?.hiddenDeclarations?.slice().sort()).toEqual(
        [...FOLDABLE_SUBAGENT_TOOLS].sort(),
      );
      expect(loadoutChanges?.hiddenDeclarations).not.toContain("subagent");
      expect(loadoutChanges?.hiddenDeclarations).not.toContain("subagent_wait");

      // directCallError guides callers for folded tools only.
      expect(
        gateway.directCallError?.("write_note", {
          declared: declared as never,
          callable: declared as never,
          registered: declared as never,
          getExposure: () => "deferred",
          getNamespace: () => undefined,
          getPromptGuidelines: () => [],
        }),
      ).toContain(PANEL_GATEWAY_TOOL_NAME);
      expect(
        gateway.directCallError?.("read_board", {
          declared: declared as never,
          callable: declared as never,
          registered: declared as never,
          getExposure: () => "direct",
          getNamespace: () => undefined,
          getPromptGuidelines: () => [],
        }),
      ).toBeUndefined();

      // describe (all + single, with optional pi_ prefix)
      const allDesc = await gateway.execute(
        "c1",
        { action: "describe" },
        undefined,
        undefined,
        h.ctx as never,
      );
      const parsedAll = JSON.parse((allDesc.content[0] as { text: string }).text) as {
        tools: Array<{ name: string; signature: string }>;
      };
      expect(parsedAll.tools.map((t) => t.name)).toContain("write_note");
      expect(parsedAll.tools.map((t) => t.name)).toContain("subagent_status");

      const singleDesc = await gateway.execute(
        "c2",
        { action: "describe", tool: "pi_write_note" },
        undefined,
        undefined,
        h.ctx as never,
      );
      expect(JSON.parse((singleDesc.content[0] as { text: string }).text)).toMatchObject({
        name: "write_note",
      });

      // Invalid raw panel values are rejected before PanelSocket dispatch.
      await expect(
        gateway.execute(
          "c3",
          {
            action: "call",
            tool: "write_note",
            arguments: { slug: "plan", content: "v1", expected_version: "" },
          },
          undefined,
          undefined,
          h.ctx as never,
        ),
      ).rejects.toThrow(/expected_version/);

      // Valid panel call dispatches over PanelSocket.
      const pendingCall = gateway.execute(
        "c4",
        { action: "call", tool: "list_projects", arguments: {} },
        undefined,
        undefined,
        h.ctx as never,
      );
      await vi.waitFor(() =>
        expect(h.frames.some((f) => f.kind === "call" && f.name === "list_projects")).toBe(true),
      );
      const callFrame = h.frames.find((f) => f.kind === "call" && f.name === "list_projects") as {
        id: string;
      };
      h.send({
        kind: "call_reply",
        id: callFrame.id,
        result: { text: "proj-1", isError: false },
      });
      await expect(pendingCall).resolves.toMatchObject({
        content: [{ type: "text", text: "proj-1" }],
      });

      // Folded subagent helper dispatches through ctx.executeTool.
      const executeTool = vi.fn((name: string, args: unknown) =>
        Promise.resolve({
          toolCall: {
            type: "toolCall" as const,
            id: "c5/1",
            name,
            arguments: args as Record<string, unknown>,
          },
          result: { content: [{ type: "text" as const, text: "fleet ok" }], details: { ok: true } },
          isError: false,
        }),
      );
      const nestedRes = await gateway.execute(
        "c5",
        { action: "call", tool: "subagent_status", arguments: { id: "r1" } },
        undefined,
        undefined,
        { ...h.ctx, executeTool } as never,
      );
      expect(executeTool).toHaveBeenCalledWith("subagent_status", { id: "r1" }, expect.any(Object));
      expect(nestedRes).toEqual({
        content: [{ type: "text", text: "fleet ok" }],
        details: { ok: true },
      });

      // Nested tool error propagates cleanly.
      const failingExec = vi.fn(() =>
        Promise.resolve({
          toolCall: { type: "toolCall" as const, id: "c6/1", name: "subagent_stop", arguments: {} },
          result: { content: [{ type: "text" as const, text: "run not found" }], details: {} },
          isError: true,
        }),
      );
      await expect(
        gateway.execute(
          "c6",
          { action: "call", tool: "subagent_stop", arguments: { ids: ["missing"] } },
          undefined,
          undefined,
          { ...h.ctx, executeTool: failingExec } as never,
        ),
      ).rejects.toThrow(/run not found/);
    } finally {
      await h.cleanup();
    }
  });

  it("enforces read-only Aside safety: allows read-only panel_tool calls and blocks write or subagent tools", async () => {
    const h = await harness({ model: deepseekModel, readOnly: true, withSubagents: true });
    try {
      const api = {} as PanelApi;
      h.send(panelToolset(1, asideToolset(api, project, "/notes")));
      await vi.waitFor(() => expect(h.active()).toContain(PANEL_GATEWAY_TOOL_NAME));

      expect(h.run("tool_call", { toolName: PANEL_GATEWAY_TOOL_NAME })).toBeUndefined();
      expect(h.run("tool_call", { toolName: "read" })).toBeUndefined();
      expect(h.run("tool_call", { toolName: "read_board" })).toBeUndefined();
      expect(h.run("tool_call", { toolName: "write_item" })).toMatchObject({ block: true });
      expect(h.run("tool_call", { toolName: "subagent_status" })).toMatchObject({ block: true });

      const gateway = h.registered.get(PANEL_GATEWAY_TOOL_NAME)!;
      expect(gateway.annotations).toEqual({ readOnlyHint: true });
      expect(gateway.description).toContain("read_session(");
      expect(gateway.description).not.toContain("write_");
      expect(gateway.description).not.toContain("subagent_");

      await expect(
        gateway.execute(
          "r1",
          { action: "call", tool: "write_item", arguments: {} },
          undefined,
          undefined,
          h.ctx as never,
        ),
      ).rejects.toThrow(/Unknown or unavailable/);
      await expect(
        gateway.execute(
          "r2",
          { action: "call", tool: "subagent_status", arguments: {} },
          undefined,
          undefined,
          h.ctx as never,
        ),
      ).rejects.toThrow(/Unknown or unavailable/);

      // Folded read-only tool executes cleanly through panel_tool.
      const pendingRead = gateway.execute(
        "r3",
        { action: "call", tool: "read_session", arguments: { session_id: "s1" } },
        undefined,
        undefined,
        h.ctx as never,
      );
      await vi.waitFor(() =>
        expect(h.frames.some((f) => f.kind === "call" && f.name === "read_session")).toBe(true),
      );
      const readCall = h.frames.find((f) => f.kind === "call" && f.name === "read_session") as {
        id: string;
      };
      h.send({
        kind: "call_reply",
        id: readCall.id,
        result: { text: "session transcript", isError: false },
      });
      await expect(pendingRead).resolves.toMatchObject({
        content: [{ type: "text", text: "session transcript" }],
      });

      // Pure helper double-checks readOnly even if a write entry were ever passed in.
      const blocked = resolveFoldedToolCall(
        { action: "call", tool: "write_note", arguments: {} },
        new Map([
          [
            "write_note",
            {
              name: "write_note",
              description: "Write",
              inputSchema: { type: "object" },
              source: "panel",
              access: "write",
            },
          ],
        ]),
        { readOnly: true },
      );
      expect(blocked).toMatchObject({ kind: "error" });
    } finally {
      await h.cleanup();
    }
  });

  it("roundtrips cleanly across DeepSeek (folded) <-> Codex (tool_search) <-> ACP (MCP bridge) without double-wrapping", async () => {
    const h = await harness({ model: deepseekModel, withSubagents: true });
    try {
      const api = {} as PanelApi;
      h.send(panelToolset(1, leadToolset(api, project, "/notes", [])));
      await vi.waitFor(() => expect(h.active()).toContain(PANEL_GATEWAY_TOOL_NAME));

      const switchTo = async (model: object) => {
        h.ctx.model = model;
        const options = {
          selectedTools: [...h.active()],
          sections: {} as Record<string, string>,
        };
        await h.run("before_agent_start", { systemPromptOptions: options }, h.ctx);
        return options.selectedTools;
      };

      // 1. DeepSeek -> Codex: panel_tool hides, tool_search activates, deferred panel tools stay deferred.
      const codexTools = await switchTo(codexModel);
      expect(codexTools).toContain("tool_search");
      expect(codexTools).not.toContain(PANEL_GATEWAY_TOOL_NAME);
      expect(codexTools).not.toContain("write_note");
      expect(h.active()).not.toContain(PANEL_GATEWAY_TOOL_NAME);
      expect(h.registered.get(PANEL_GATEWAY_TOOL_NAME)?.exposure).toBe("hidden");

      // 2. Codex -> ACP: neither panel_tool nor tool_search is active; all panel tools active for MCP gateway.ts.
      const acpTools = await switchTo(acpModel);
      expect(acpTools).not.toContain(PANEL_GATEWAY_TOOL_NAME);
      expect(acpTools).not.toContain("tool_search");
      expect(acpTools).toContain("write_note");
      expect(acpTools).toContain("subagent_status");
      expect(h.registered.get(PANEL_GATEWAY_TOOL_NAME)?.exposure).toBe("hidden");

      // 3. ACP -> DeepSeek: panel_tool reactivates, deferred panel tools fold again.
      const deepseekTools = await switchTo(deepseekModel);
      expect(deepseekTools).toContain(PANEL_GATEWAY_TOOL_NAME);
      expect(deepseekTools).not.toContain("tool_search");
      expect(deepseekTools).not.toContain("write_note");
      expect(deepseekTools).toContain("write_item");
      expect(deepseekTools).toContain("subagent");
      expect(h.registered.get(PANEL_GATEWAY_TOOL_NAME)?.exposure).toBe("direct");

      // 4. DeepSeek -> ACP -> Codex: eager ACP deferred tools demote cleanly back to tool_search.
      await switchTo(acpModel);
      const codexAgain = await switchTo(codexModel);
      expect(codexAgain).toContain("tool_search");
      expect(codexAgain).not.toContain("write_note");
      expect(codexAgain).not.toContain(PANEL_GATEWAY_TOOL_NAME);
    } finally {
      await h.cleanup();
    }
  });

  it("preserves third-party panel_tool and falls back to eager deferred panel tools on name collision", async () => {
    const h = await harness({
      model: deepseekModel,
      preRegistered: [{ name: PANEL_GATEWAY_TOOL_NAME, description: "foreign gateway" }],
    });
    try {
      const api = {} as PanelApi;
      h.send(panelToolset(1, leadToolset(api, project, "/notes", [])));
      await vi.waitFor(() => expect(h.frames.some((f) => f.kind === "ready")).toBe(true));

      expect(h.registered.get(PANEL_GATEWAY_TOOL_NAME)?.description).toBe("foreign gateway");
      expect(h.active()).toContain(PANEL_GATEWAY_TOOL_NAME);
      expect(h.active()).toContain("write_note");

      const options = {
        selectedTools: [...h.active()],
        sections: {} as Record<string, string>,
      };
      await h.run("before_agent_start", { systemPromptOptions: options });
      expect(options.selectedTools).toContain(PANEL_GATEWAY_TOOL_NAME);
      expect(options.selectedTools).toContain("write_note");
    } finally {
      await h.cleanup();
    }
  });

  it("keeps project skill filtering active across transient disconnects and third-party tool name collisions", async () => {
    const root = testDirectory("yaat-skill-resilience-");
    const piHome = join(root, "pi-home");
    const personal = join(piHome, "skills", "alas-pilot", "SKILL.md");
    const repoSkill = join(root, "repo", ".agents", "skills", "review", "SKILL.md");
    for (const file of [personal, repoSkill]) {
      mkdirSync(join(file, ".."), { recursive: true });
      writeFileSync(file, "---\nname: test\ndescription: test\n---\n");
    }

    const h = await harness({
      model: deepseekModel,
      agentDir: piHome,
      homeDir: root,
      preRegistered: [{ name: "start_session", description: "foreign start_session" }],
    });
    try {
      const api = {} as PanelApi;
      h.send(panelToolset(1, leadToolset(api, project, "/notes", [])));
      await vi.waitFor(() => expect(h.frames.some((f) => f.kind === "ready")).toBe(true));

      const skills = [
        { name: "alas-pilot", filePath: personal, baseDir: join(piHome, "skills", "alas-pilot") },
        {
          name: "review",
          filePath: repoSkill,
          baseDir: join(root, "repo", ".agents", "skills", "review"),
        },
      ];

      // Even though another extension owns start_session, role classification uses the full toolset.
      const connectedOptions = {
        selectedTools: [...h.active()],
        sections: {} as Record<string, string>,
        skills: skills.map((s) => ({ ...s })),
      };
      await h.run("before_agent_start", { systemPromptOptions: connectedOptions });
      expect(connectedOptions.skills.map((s) => s.name)).toEqual(["review"]);

      // Transient disconnect retains last known Lead role instead of failing open to personal skills.
      h.disconnect();
      await vi.waitFor(() => expect(h.registered.get("read_board")?.exposure).toBe("hidden"));
      const disconnectedOptions = {
        selectedTools: [...h.active()],
        sections: {} as Record<string, string>,
        skills: skills.map((s) => ({ ...s })),
      };
      await h.run("before_agent_start", { systemPromptOptions: disconnectedOptions });
      expect(disconnectedOptions.skills.map((s) => s.name)).toEqual(["review"]);
    } finally {
      await h.cleanup();
    }
  });
});
