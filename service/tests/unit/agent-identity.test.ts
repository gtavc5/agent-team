import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { AgentPreset } from "../../src/config/presets";
import {
  refreshWorkspaceStateIdentities,
  resolveAgentIdentity,
} from "../../src/config/agent-identity";
import { ProjectStore } from "../../src/project/store";
import { readJson } from "../../src/storage/atomic-write";
import * as codex from "../../src/session/codex";
import { LocalHost, HostRegistry } from "../../src/session/host";
import { yaatLayout } from "../../src/storage/layout";
import { closeHistory, loadAll, saveIndex, saveWorkspace } from "../../src/workspace/state";
import type { Message, WorkspaceState } from "../../src/workspace/types";
import { Workspace } from "../../src/workspace/workspace";
import { FakeSession } from "./fakes";
import { savedAgent, serverDirectories, startSeededServer } from "./helpers/seeded-server";
import { testDirectory } from "./helpers/temp-directory";

const GUANGHAI_PRESETS: AgentPreset[] = [
  { name: "sisi", avatar: "avatars/guanghai-sisi.png", color: "#D8A0D8" },
  { name: "cc", avatar: "avatars/guanghai-cc.png", color: "#8AB4F8" },
  { name: "shen", avatar: "avatars/guanghai-shen.png", color: "#C0C0C0" },
  { name: "mumu", avatar: "avatars/guanghai-mumu.png", color: "#7DD3FC" },
  { name: "ning", avatar: "avatars/guanghai-ning.png", color: "#A5B4FC" },
];

interface PersistedMeta {
  agents: Array<{
    name: string;
    avatar: string;
    color: string;
    model?: string;
    session: { config: { model: string; effort?: string; cwd: string } };
  }>;
}

const LEAD_CONFIG = {
  lead_name: "sisi",
  lead_avatar: "avatars/guanghai-sisi.png",
  lead_color: "#D8A0D8",
};

const LEGACY = [
  {
    name: "Laffey",
    avatar: "avatars/Laffey.jpg",
    color: "#D8A0D8",
    model: "codex-api/gpt-6.2-sol",
    target: GUANGHAI_PRESETS[0],
  },
  {
    name: "Allen",
    avatar: "avatars/Allen.jpg",
    color: "#8AB4F8",
    model: "codex-api/gpt-6.2-astra",
    target: GUANGHAI_PRESETS[1],
  },
  {
    name: "Perseus",
    avatar: "avatars/Perseus.jpg",
    color: "#C0C0C0",
    model: "workbuddy/cn:deepseek-v4-pro",
    target: GUANGHAI_PRESETS[2],
  },
  {
    name: "Shorekeeper",
    avatar: "avatars/Shorekeeper.jpg",
    color: "#7DD3FC",
    model: "antigravity-acp/gemini-4-neon",
    target: GUANGHAI_PRESETS[3],
  },
  {
    name: "Ayanami",
    avatar: "avatars/Ayanami.jpg",
    color: "#A5B4FC",
    model: "gpt-6.2-sol[1m]",
    target: GUANGHAI_PRESETS[4],
  },
];

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("resolveAgentIdentity", () => {
  it("maps every legacy preset name (case-insensitively) to the current Guanghai preset", () => {
    for (const legacy of LEGACY) {
      expect(
        resolveAgentIdentity(
          { name: legacy.name, avatar: legacy.avatar, color: legacy.color, model: "other/model" },
          { presets: GUANGHAI_PRESETS },
        ),
      ).toEqual(legacy.target);
      expect(
        resolveAgentIdentity(
          {
            name: legacy.name.toUpperCase(),
            avatar: "🎭",
            color: legacy.color,
          },
          { presets: GUANGHAI_PRESETS },
        ),
      ).toEqual(legacy.target);
    }
  });

  it("maps legacy avatar paths and legacy model+color without needing the legacy name", () => {
    expect(
      resolveAgentIdentity(
        { name: "Helper", avatar: "/avatars/Allen.jpg", color: "#8AB4F8", model: "custom/x" },
        { presets: GUANGHAI_PRESETS },
      ),
    ).toEqual(GUANGHAI_PRESETS[1]);

    expect(
      resolveAgentIdentity(
        { name: "Agent", avatar: "A", color: "#d8a0d8", model: "codex-api/gpt-6.2-sol" },
        { presets: GUANGHAI_PRESETS },
      ),
    ).toEqual(GUANGHAI_PRESETS[0]);

    // Same model with a custom color must not be mistaken for the preset.
    expect(
      resolveAgentIdentity(
        { name: "My Custom", avatar: "M", color: "#123456", model: "codex-api/gpt-6.2-sol" },
        { presets: GUANGHAI_PRESETS },
      ),
    ).toEqual({ name: "My Custom", avatar: "M", color: "#123456" });
  });

  it("supports secondary model+color match against presets that declare a model", () => {
    const presets: AgentPreset[] = [
      { name: "sisi", avatar: "avatars/guanghai-sisi.png", color: "#D8A0D8", model: "prov/sol" },
    ];
    expect(
      resolveAgentIdentity(
        { name: "Renamed", avatar: "R", color: "#D8A0D8", model: "prov/sol" },
        { presets },
      ),
    ).toEqual({ name: "sisi", avatar: "avatars/guanghai-sisi.png", color: "#D8A0D8" });
  });

  it("leaves non-matching custom agents untouched, and legacy presets alone when config still uses them", () => {
    const custom = {
      name: "Reviewer",
      avatar: "avatars/custom.png",
      color: "#123456",
      model: "m1",
    };
    const customIdentity = { name: custom.name, avatar: custom.avatar, color: custom.color };
    expect(resolveAgentIdentity(custom, { presets: GUANGHAI_PRESETS })).toEqual(customIdentity);

    const oldPresets: AgentPreset[] = [
      { name: "Laffey", avatar: "avatars/Laffey.jpg", color: "#D8A0D8" },
    ];
    const legacyMatching = {
      name: "Laffey",
      avatar: "avatars/Laffey.jpg",
      color: "#D8A0D8",
    };
    expect(resolveAgentIdentity(legacyMatching, { presets: oldPresets })).toEqual(legacyMatching);
  });
});

describe("refreshWorkspaceStateIdentities", () => {
  it("refreshes lead identity only on lead default/sole preset-derived or default-named agents", () => {
    const state = {
      projectLink: { role: "lead" },
      agents: [
        {
          id: "lead",
          name: "Lead",
          avatar: "avatars/Laffey.jpg",
          color: "#8AB4F8",
          model: "codex-api/gpt-6.2-sol",
          isDefault: true,
        },
        {
          id: "worker-in-lead",
          name: "Allen",
          avatar: "avatars/Allen.jpg",
          color: "#8AB4F8",
          model: "other/model",
          isDefault: false,
        },
        {
          id: "custom-lead",
          name: "Coordinator",
          avatar: "🧭",
          color: "#112233",
          model: "m",
          isDefault: false,
        },
      ],
    };
    expect(
      refreshWorkspaceStateIdentities(state, { presets: GUANGHAI_PRESETS, lead: LEAD_CONFIG }),
    ).toBe(true);
    expect(state.agents.map((a) => [a.name, a.avatar, a.color])).toEqual([
      ["sisi", "avatars/guanghai-sisi.png", "#D8A0D8"],
      // Non-default extra agent maps by preset, not by lead_* override.
      ["cc", "avatars/guanghai-cc.png", "#8AB4F8"],
      ["Coordinator", "🧭", "#112233"],
    ]);
  });

  it("applies lead_name/lead_avatar to a preset-derived custom lead override and treats sole agent as lead", () => {
    const lead = { lead_name: "Captain", lead_avatar: "avatars/captain.png" };
    const sole = {
      projectLink: { role: "lead" },
      agents: [
        { id: "a", name: "Laffey", avatar: "avatars/Laffey.jpg", color: "#D8A0D8", model: "m" },
      ],
    };
    expect(refreshWorkspaceStateIdentities(sole, { presets: GUANGHAI_PRESETS, lead })).toBe(true);
    // Non-default sole agent is lead identity; color falls back to preset color (lead_color omitted).
    expect(sole.agents[0]).toMatchObject({
      name: "Captain",
      avatar: "avatars/captain.png",
      color: "#D8A0D8",
    });

    const customLead = {
      projectLink: { role: "lead" },
      agents: [
        {
          id: "a",
          name: "Coordinator",
          avatar: "🧭",
          color: "#112233",
          model: "m",
          isDefault: true,
        },
      ],
    };
    expect(
      refreshWorkspaceStateIdentities(customLead, { presets: GUANGHAI_PRESETS, lead: LEAD_CONFIG }),
    ).toBe(false);
  });

  it("preserves model, session config, cwd, ids, message bodies; updates aside presetName; is idempotent", () => {
    const state: WorkspaceState = {
      id: "ws-1",
      name: "Old chat",
      project: "repo",
      hostId: "local",
      cwd: "C:/repo",
      createdAt: 1000,
      agents: [
        {
          ...savedAgent("ag-1", "Laffey", "C:/repo"),
          avatar: "avatars/Laffey.jpg",
          color: "#D8A0D8",
          model: "gpt-6-astra",
          session: {
            sessionId: "sess-123",
            usage: savedAgent("x", "x", "x").session.usage,
            config: {
              cwd: "C:/repo",
              backend: "codex",
              model: "codex-api/gpt-6.2-sol",
              effort: "high",
            },
          },
        },
      ],
      messages: [
        {
          id: "m-1",
          kind: "agent",
          agentId: "ag-1",
          content: "**Laffey** wrote this reply, do not edit text",
          timestamp: 1001,
          status: "done",
        },
      ],
    };
    // Minimal aside advisor record attached to persisted state.
    const persisted = {
      ...state,
      aside: {
        parentWorkspaceId: "ws-parent",
        anchorMessageId: "m-0",
        anchor: {},
        advisors: { "ag-1": { agentId: "ag-1", presetName: "Laffey" } },
      },
    };
    const before = structuredClone(persisted);
    expect(
      refreshWorkspaceStateIdentities(persisted, { presets: GUANGHAI_PRESETS, lead: LEAD_CONFIG }),
    ).toBe(true);
    expect(persisted.agents[0]).toMatchObject({
      name: "sisi",
      avatar: "avatars/guanghai-sisi.png",
      color: "#D8A0D8",
      model: "gpt-6-astra",
    });
    expect(persisted.agents[0].session).toEqual(before.agents[0].session);
    expect(persisted.messages).toEqual(before.messages);
    expect(persisted.cwd).toBe(before.cwd);
    expect(persisted.aside.advisors["ag-1"]?.presetName).toBe("sisi");

    const snapshot = structuredClone(persisted);
    expect(
      refreshWorkspaceStateIdentities(persisted, { presets: GUANGHAI_PRESETS, lead: LEAD_CONFIG }),
    ).toBe(false);
    expect(persisted).toEqual(snapshot);
  });
});

describe("workspace serialization/load and server startup refresh", () => {
  function localRegistry() {
    const host = new LocalHost("local", "Local");
    const registry = new HostRegistry();
    registry.register(host);
    return registry;
  }

  it("refreshes loadAll metadata through Workspace.fromState and saveWorkspace without touching history", () => {
    const base = testDirectory("yaat-identity-load-");
    onTestFinished(() => closeHistory(base));
    const agent = {
      ...savedAgent("ag-1", "Allen", base),
      avatar: "avatars/Allen.jpg",
      color: "#8AB4F8",
      model: "codex-api/gpt-6.2-astra",
    };
    agent.session.config.model = "codex-api/gpt-6.2-astra";
    agent.session.config.effort = "medium";
    const messages: Message[] = [
      {
        id: "m1",
        kind: "agent",
        agentId: "ag-1",
        content: "original body",
        timestamp: 1001,
        status: "done",
      },
    ];
    saveWorkspace(base, {
      id: "ws-old",
      name: "Old chat",
      project: "repo",
      hostId: "local",
      cwd: base,
      createdAt: Date.now() - 60_000,
      agents: [agent],
      messages,
    });
    saveIndex(base, ["ws-old"]);
    closeHistory(base);

    const loaded = loadAll(base);
    expect(loaded[0].agents[0].name).toBe("Allen");
    expect(refreshWorkspaceStateIdentities(loaded[0], { presets: GUANGHAI_PRESETS })).toBe(true);

    vi.spyOn(LocalHost.prototype, "restoreSession").mockImplementation((_id, state) => {
      const s = new FakeSession(state.config);
      s.sessionId = state.sessionId ?? null;
      return s;
    });
    const ws = Workspace.fromState(loaded[0], localRegistry());
    expect(ws.getInfo().agents[0]).toMatchObject({
      name: "cc",
      avatar: "avatars/guanghai-cc.png",
      color: "#8AB4F8",
      model: "codex-api/gpt-6.2-astra",
    });
    saveWorkspace(base, ws.getState(), new Set());
    closeHistory(base);

    const metaOnDisk = readJson<PersistedMeta>(yaatLayout(base).workspaceMetadataFile("ws-old"))!;
    expect(metaOnDisk.agents[0]).toMatchObject({
      name: "cc",
      avatar: "avatars/guanghai-cc.png",
      color: "#8AB4F8",
      model: "codex-api/gpt-6.2-astra",
    });
    expect(metaOnDisk.agents[0].session.config).toMatchObject({
      model: "codex-api/gpt-6.2-astra",
      effort: "medium",
      cwd: base,
    });
    expect(loadAll(base)[0].messages).toEqual(messages);
  });

  function writeGuanghaiConfig(base: string, extra = ""): void {
    const presetToml = GUANGHAI_PRESETS.map(
      (p) =>
        `[[agent_presets]]\nname = "${p.name}"\navatar = "${p.avatar}"\ncolor = "${p.color}"\n`,
    ).join("\n");
    fs.writeFileSync(
      path.join(base, "config.toml"),
      `[pi]\nenabled = false\n\n[projects]\nlead_name = "${LEAD_CONFIG.lead_name}"\nlead_avatar = "${LEAD_CONFIG.lead_avatar}"\nlead_color = "${LEAD_CONFIG.lead_color}"\n\n${presetToml}\n${extra}`,
    );
  }

  it("server startup refreshes in-memory agents and init snapshot, persists metadata, and reloads on config edit", async () => {
    vi.spyOn(codex, "probeCodexAuth").mockResolvedValue({
      cliAvailable: true,
      authenticated: true,
      status: "authenticated",
      accountType: "apiKey",
      checkedAt: Date.now(),
    });
    vi.spyOn(LocalHost.prototype, "createSession").mockImplementation(
      (_id, config) => new FakeSession(config),
    );
    vi.spyOn(LocalHost.prototype, "restoreSession").mockImplementation(
      (_id, state) => new FakeSession(state.config),
    );

    const { base, root, web } = serverDirectories("yaat-identity-server-", (dir) => {
      onTestFinished(() => {
        closeHistory(dir);
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
      });
    });
    writeGuanghaiConfig(base);

    // Real project record so the lead workspace link survives restore checks.
    const store = new ProjectStore(base);
    const project = store.create("Demo", root);
    const leadWsId = "ws-lead";
    project.lead = { hostId: "local", workspaceId: leadWsId };
    store.save(project);

    const chatAgent = {
      ...savedAgent("ag-chat", "Laffey", root),
      avatar: "avatars/Laffey.jpg",
      color: "#D8A0D8",
      model: "gpt-6-astra",
    };
    chatAgent.session.config.model = "gpt-6-astra";
    chatAgent.session.config.effort = "high";
    const leadAgent = {
      ...savedAgent("ag-lead", "Lead", root),
      avatar: "L",
      color: "#8AB4F8",
      model: "gpt-6-astra",
    };
    const customAgent = {
      ...savedAgent("ag-custom", "Custom Specialist", root),
      avatar: "🎯",
      color: "#112233",
      model: "gpt-6-astra",
      isDefault: false,
    };

    const now = Date.now() - 60_000;
    saveWorkspace(base, {
      id: "ws-chat",
      name: "Legacy chat",
      project: "repo",
      hostId: "local",
      cwd: root,
      createdAt: now,
      agents: [chatAgent, customAgent],
      messages: [
        {
          id: "m1",
          kind: "agent",
          agentId: "ag-chat",
          content: "history body",
          timestamp: now + 1,
          status: "done",
        },
      ],
    });
    saveWorkspace(base, {
      id: leadWsId,
      name: "Demo · lead",
      project: "Demo",
      hostId: "local",
      cwd: root,
      createdAt: now,
      projectLink: { projectId: project.id, role: "lead" },
      agents: [leadAgent],
      messages: [
        {
          id: "m2",
          kind: "agent",
          agentId: "ag-lead",
          content: "lead body",
          timestamp: now + 1,
          status: "done",
        },
      ],
    });
    saveIndex(base, ["ws-chat", leadWsId]);
    closeHistory(base);

    const chatMetaFile = yaatLayout(base).workspaceMetadataFile("ws-chat");
    {
      await using running = await startSeededServer(base, web);
      const init = running.init as {
        workspaces: Array<{
          id: string;
          agents: Array<{ id: string; name: string; avatar: string; color: string; model: string }>;
        }>;
      };
      const chatInfo = init.workspaces.find((w) => w.id === "ws-chat")!;
      expect(chatInfo.agents.map((a) => [a.id, a.name, a.avatar, a.color, a.model])).toEqual([
        ["ag-chat", "sisi", "avatars/guanghai-sisi.png", "#D8A0D8", "gpt-6-astra"],
        ["ag-custom", "Custom Specialist", "🎯", "#112233", "gpt-6-astra"],
      ]);
      const leadInfo = init.workspaces.find((w) => w.id === leadWsId)!;
      expect(leadInfo.agents[0]).toMatchObject({
        name: "sisi",
        avatar: "avatars/guanghai-sisi.png",
        color: "#D8A0D8",
        model: "gpt-6-astra",
      });

      // Metadata was persisted back during restore, before shutdown.
      const metaOnDisk = readJson<PersistedMeta>(chatMetaFile)!;
      expect(metaOnDisk.agents[0]).toMatchObject({
        name: "sisi",
        avatar: "avatars/guanghai-sisi.png",
      });
      expect(metaOnDisk.agents[0].session.config).toMatchObject({
        model: "gpt-6-astra",
        effort: "high",
      });
      expect(running.server["registry"].root("ws-chat")!.getMessages()[0].content).toBe(
        "history body",
      );

      // Runtime config reload refreshes resident agents and broadcasts agent_updated.
      const presetToml = GUANGHAI_PRESETS.map((p) =>
        p.name === "sisi"
          ? `[[agent_presets]]\nname = "sisi-renamed"\navatar = "${p.avatar}"\ncolor = "${p.color}"\n`
          : `[[agent_presets]]\nname = "${p.name}"\navatar = "${p.avatar}"\ncolor = "${p.color}"\n`,
      ).join("\n");
      fs.writeFileSync(
        path.join(base, "config.toml"),
        `[pi]\nenabled = false\n\n[projects]\nlead_name = "sisi-lead"\nlead_avatar = "avatars/guanghai-sisi.png"\nlead_color = "#D8A0D8"\n\n${presetToml}\n`,
      );
      running.server["reloadConfigFromDisk"](false);
      // Chat agent matched preset sisi by avatar after its rename; lead picked up new lead_name.
      expect(running.server["registry"].root("ws-chat")!.agents.get("ag-chat")!.info.name).toBe(
        "sisi-renamed",
      );
      expect(running.server["registry"].root(leadWsId)!.agents.get("ag-lead")!.info).toMatchObject({
        name: "sisi-lead",
        avatar: "avatars/guanghai-sisi.png",
        color: "#D8A0D8",
      });
      await vi.waitFor(() => {
        expect(
          running.frames.some(
            (f) =>
              f.type === "agent_updated" &&
              (f as { workspaceId?: string }).workspaceId === leadWsId,
          ),
        ).toBe(true);
      });
    }
    closeHistory(base);
  });
});
