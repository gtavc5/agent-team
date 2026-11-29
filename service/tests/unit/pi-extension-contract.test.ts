import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import piExtension from "../../src/session/pi-extension";
import { encodePiPairedPrompt } from "../../src/session/pi-recovery";
import { panelToolset, dispatchPanelTool } from "../../src/session/panel-dispatch";
import {
  leadToolset,
  standaloneToolset,
  workerToolset,
  type PanelApi,
  type PanelToolset,
} from "../../src/project/tools";
import type { Project } from "../../src/project/store";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});
function fixture() {
  for (const [key, value] of Object.entries({
    YAAT_PANEL_URL: "http://127.0.0.1:1",
    YAAT_PANEL_KEY: "test",
    YAAT_PANEL_TOKEN: "offline",
    PI_SUBAGENT_CHILD: undefined,
    YAAT_PI_SUBAGENTS_ROOT: undefined,
  }))
    vi.stubEnv(key, value);
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      stream = c;
    },
  });
  const fetch = vi.fn((url: string) =>
    Promise.resolve(
      url.endsWith("/events")
        ? new Response(body, { headers: { "x-yaat-panel-version": "1" } })
        : Response.json({ ok: true }),
    ),
  );
  vi.stubGlobal("fetch", fetch);
  const hooks = new Map<string, (e: object, ctx: object) => unknown>();
  const registered = new Map<string, { name: string; parameters: object }>();
  let active = ["read"];
  piExtension({
    registerCommand: () => {},
    events: { on: () => () => {} },
    on: (name: string, f: (e: object, ctx: object) => unknown) => hooks.set(name, f),
    getAllTools: () => [...registered.values()],
    getActiveTools: () => active,
    setActiveTools: (names: string[]) => {
      active = names;
    },
    registerTool: (t: { name: string; parameters: object }) => registered.set(t.name, t),
  } as unknown as ExtensionAPI);
  const ctx = {
    sessionManager: { getSessionId: () => "session", getHeader: () => ({}) },
    modelRegistry: { getProvider: () => undefined, getProviderAuthStatus: () => ({}) },
  };
  const run = (name: string, e = {}, context: object = ctx) => hooks.get(name)!(e, context);
  run("session_start");
  return {
    run,
    registered,
    fetch,
    active: () => active,
    send: (f: unknown) =>
      stream.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(f)}\n\n`)),
    end: () => stream.close(),
  };
}
const tools = (label: string): PanelToolset => ({
  instructions: "panel",
  tools: [
    {
      name: "finish_task",
      description: "Finish",
      shape: { summary: z.string().describe(label) },
      handler: () => Promise.resolve("done"),
    },
  ],
});
it("updates same-name schemas, ignores older versions, and revokes tools on disconnect without fetching per turn", async () => {
  const h = fixture();
  try {
    h.send(panelToolset(1, tools("old")));
    await vi.waitFor(() => expect(h.active()).toContain("finish_task"));
    h.send(panelToolset(3, tools("new")));
    h.send(panelToolset(2, null));
    await vi.waitFor(() =>
      expect(JSON.stringify(h.registered.get("finish_task")?.parameters)).toContain('"new"'),
    );
    const options = { selectedTools: ["read"], sections: {} as Record<string, string> };
    for (const provider of ["antigravity-acp", "native"]) {
      h.run("before_agent_start", { systemPromptOptions: options }, { model: { provider } });
      expect(options.selectedTools).toEqual(["read", "finish_task"]);
      expect(options.sections.agent_team_panel).toBe("panel");
      if (provider === "native") expect(options.sections.provider_panel).toBeUndefined();
      else expect(options.sections.provider_panel).toContain("MUST NOT call `ask_question`");
    }
    expect(h.fetch.mock.calls.filter(([u]) => u.endsWith("/events"))).toHaveLength(1);
    expect(h.fetch.mock.calls.every(([u]) => /\/(events|rpc)$/.test(u))).toBe(true);
    h.end();
    await vi.waitFor(() => expect(h.active()).toEqual(["read"]));
  } finally {
    h.run("session_shutdown");
  }
});
it("applies standalone instructions to native Pi and ACP without registering panel tools", async () => {
  const h = fixture();
  try {
    const set = standaloneToolset("Icelandic");
    const frame = panelToolset(1, set);
    expect(frame).toEqual({ kind: "toolset", version: 1, ...set });
    h.send(frame);
    const options = { selectedTools: ["read"], sections: {} as Record<string, string> };
    const before = (provider: string) =>
      h.run("before_agent_start", { systemPromptOptions: options }, { model: { provider } });
    await vi.waitFor(() => {
      before("native");
      expect(options.sections.agent_team_panel).toBe(set.instructions);
    });
    expect(h.registered.size).toBe(0);
    expect(h.active()).toEqual(["read"]);

    h.send(panelToolset(2, tools("worker")));
    await vi.waitFor(() => expect(h.active()).toEqual(["read", "finish_task"]));
    h.send(panelToolset(3, set));
    await vi.waitFor(() => expect(h.active()).toEqual(["read"]));
    before("antigravity-acp");
    expect(options.selectedTools).toEqual(["read"]);
    expect(options.sections.agent_team_panel).toBe(set.instructions);
    expect(options.sections.provider_panel).toContain("MUST NOT call `ask_question`");
    expect(
      await dispatchPanelTool(
        set,
        {
          kind: "call",
          name: "finish_task",
          params: { summary: "done" },
          callId: "one",
        },
        new AbortController().signal,
      ),
    ).toBeUndefined();
  } finally {
    h.end();
    h.run("session_shutdown");
  }
});
it("keeps signed paired context across a custom wake, consuming it exactly once", () => {
  const h = fixture();
  try {
    const text = encodePiPairedPrompt(
      { userText: "user", panelContext: "context", reportId: "r" },
      "offline",
    );
    h.run("input", { source: "rpc", text });
    const before = (messageType: string, prompt: string) =>
      h.run("before_agent_start", {
        messageType,
        prompt,
        systemPromptOptions: { selectedTools: [], sections: {} },
      });
    expect(before("custom", "wake")).toBeUndefined();
    expect(before("user", "user")).toMatchObject({
      message: { content: "context", details: { reportId: "r" } },
    });
    expect(before("user", "user")).toBeUndefined();
  } finally {
    h.end();
    h.run("session_shutdown");
  }
});
it("keeps native rate-limit evidence on its own failed response", () => {
  const h = fixture();
  try {
    const at = Math.floor(Date.now() / 1000) + 300;
    const error = (errorMessage: string) =>
      (
        h.run("message_end", {
          message: { role: "assistant", stopReason: "error", errorMessage },
        }) as { message: { yaatLimitReset: number } } | undefined
      )?.message.yaatLimitReset;
    h.run("after_provider_response", { status: 429, headers: { "retry-after": "60" } });
    expect(error("403 forbidden")).toBeUndefined();
    h.run("provider_stream_event", {
      data: {
        type: "error",
        error: { code: "usage_limit_reached", resets_at: at, message: "spent" },
      },
    });
    expect(error("spent")).toBe(at);
    expect(error("spent")).toBeUndefined();
  } finally {
    h.end();
    h.run("session_shutdown");
  }
});
it("advertises strict Gemini-compatible schemas for each role but validates the original enum at execution", async () => {
  const api = {} as PanelApi,
    project = { id: "p", name: "Project", root: "/tmp" } as Project;
  const sets = [
    leadToolset(api, project, "/tmp/notes", []),
    workerToolset(api, "w", project, "/tmp/notes", false, false),
    workerToolset(api, "w", project, "/tmp/notes", true, true),
  ];
  for (const set of sets) {
    const wire = panelToolset(1, set);
    expect(wire.tools.map((t) => t.name)).toEqual(set.tools.map((t) => t.name));
    for (const { schema } of wire.tools) {
      expect(schema.additionalProperties).toBe(false);
      expect(JSON.stringify(schema)).not.toMatch(/"enum":\[[^\]]*""/);
    }
  }
  const handler = vi.fn(() => Promise.resolve("ok"));
  const set = {
    instructions: "",
    tools: [
      {
        name: "limited",
        description: "limited",
        shape: { evidence: z.enum(["R", ""]).optional() },
        handler,
      },
    ],
  };
  expect(JSON.stringify(panelToolset(1, set))).toContain("One of");
  const call = {
    kind: "call" as const,
    callId: "one",
    name: "limited",
    params: { evidence: "no" },
  };
  expect(await dispatchPanelTool(set, call, new AbortController().signal)).toMatchObject({
    isError: true,
  });
  expect(handler).not.toHaveBeenCalled();
});
