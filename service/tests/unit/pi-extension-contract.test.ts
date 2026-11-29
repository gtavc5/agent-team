import { once } from "node:events";
import { createServer, type AddressInfo } from "node:net";
import { PanelSocket, type ToHost } from "../../src/session/panel-socket";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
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
});
async function fixture(child?: "env" | "header") {
  const frames: ToHost[] = [];
  let peer!: PanelSocket;
  const server = createServer((socket) => {
    peer = new PanelSocket(socket);
    peer.read<ToHost>((op) => frames.push(op));
  });
  await once(server.listen(0, "127.0.0.1"), "listening");
  for (const [key, value] of Object.entries({
    YAAT_PANEL_PORT: String((server.address() as AddressInfo).port),
    YAAT_PANEL_KEY: "test",
    YAAT_PANEL_TOKEN: "offline",
    PI_SUBAGENT_CHILD: child === "env" ? "1" : undefined,
    YAAT_PI_SUBAGENTS_ROOT: undefined,
  }))
    vi.stubEnv(key, value);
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
  const sessionManager = {
    getSessionId: () => "session",
    getHeader: () => ({ parentSession: child === "header" ? "owner" : undefined }),
  };
  const modelRegistry = { getProvider: () => undefined, getProviderAuthStatus: () => ({}) };
  const ctx = { sessionManager, modelRegistry };
  const run = (name: string, e = {}, context: object = ctx) => hooks.get(name)!(e, context);
  hooks.get("session_start")?.({}, ctx);
  onTestFinished(async () => {
    hooks.get("session_shutdown")?.({}, ctx);
    peer?.close();
    await once(server.close(), "close");
  });
  if (!child)
    await vi.waitFor(() =>
      expect(frames[0]).toEqual({ kind: "auth", key: "test", token: "offline" }),
    );
  return {
    run,
    registered,
    frames,
    active: () => active,
    send: (f: object) => peer.send(f),
    end: () => peer.close(),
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
it("updates same-name schemas, ignores older versions, and reactivates current tools only on reconnect", async () => {
  const h = await fixture();
  h.send(panelToolset(1, tools("old")));
  await vi.waitFor(() => expect(h.active()).toContain("finish_task"));
  h.send(panelToolset(3, tools("new")));
  h.send(panelToolset(2, null));
  await vi.waitFor(() =>
    expect(JSON.stringify(h.registered.get("finish_task")?.parameters)).toContain('"new"'),
  );
  const attempts = () => h.frames.filter((f) => f.kind === "auth").length;
  expect(attempts()).toBe(1);
  h.end();
  await vi.waitFor(() => expect(h.active()).toEqual(["read"]));
  await vi.waitFor(() => expect(attempts()).toBe(2));
  h.send(panelToolset(3, tools("new")));
  await vi.waitFor(() => expect(h.active()).toContain("finish_task"));
  h.send({ kind: "auth_error", code: "unauthorized" });
  await vi.waitFor(() => expect(h.active()).toEqual(["read"]));
  await new Promise((done) => setTimeout(done, 350));
  expect(attempts()).toBe(2);
});
it.each(["env", "header"] as const)("never connects from a child marked by %s", async (child) => {
  const connect = vi.spyOn(PanelSocket, "connect");
  try {
    await fixture(child);
    expect(connect).not.toHaveBeenCalled();
  } finally {
    connect.mockRestore();
  }
});
it("sends cancel for a running Pi tool and rejects pending calls on disconnect", async () => {
  const h = await fixture();
  h.send(panelToolset(1, tools("worker")));
  await vi.waitFor(() => expect(h.active()).toContain("finish_task"));
  const { execute } = h.registered.get("finish_task") as unknown as {
    execute: (callId: string, params: object, signal?: AbortSignal) => Promise<unknown>;
  };
  const stop = new AbortController();
  const stopped = expect(execute("a", {}, stop.signal)).rejects.toThrow();
  const lost = expect(execute("b", {})).rejects.toThrow();
  await vi.waitFor(() => expect(h.frames.filter((f) => f.kind === "call")).toHaveLength(2));
  const first = h.frames.find((f) => f.kind === "call");
  stop.abort();
  await stopped;
  await vi.waitFor(() =>
    expect(h.frames).toContainEqual({ kind: "cancel", id: first?.kind === "call" && first.id }),
  );
  h.end();
  await lost;
});
it("applies standalone instructions to native Pi and ACP without registering panel tools", async () => {
  const h = await fixture();
  const set = standaloneToolset("Icelandic");
  h.send(panelToolset(1, set));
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
      { kind: "call", name: "finish_task", params: { summary: "done" }, callId: "one" },
      new AbortController().signal,
    ),
  ).toBeUndefined();
});
it("keeps signed paired context across a custom wake, consuming it exactly once", async () => {
  const h = await fixture();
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
});
it("keeps native rate-limit evidence on its own failed response", async () => {
  const h = await fixture();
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
});
it("advertises strict Gemini-compatible schemas for each role but validates the original enum at execution", async () => {
  const api = {} as PanelApi;
  const project = { id: "p", name: "Project", root: "/tmp" } as Project;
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
  const tool = {
    name: "limited",
    description: "limited",
    shape: { evidence: z.enum(["R", ""]).optional() },
    handler,
  };
  const set = { instructions: "", tools: [tool] };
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
