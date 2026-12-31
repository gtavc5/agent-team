import { createServer as createHttpServer } from "node:http";
import { cardContentHash } from "../../src/memory/render";
import { closeLoopback, listenOnLoopback } from "./helpers/http-test-scenarios";
import { stream } from "@earendil-works/pi-ai/api/openai-responses";
import { compactionSession, offlineRuntime } from "./helpers/pi-compaction";
import { MemoryService } from "../../src/memory/service";
import { once } from "node:events";
import { lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { createServer, type AddressInfo } from "node:net";
import { PanelBridge } from "../../src/session/panel-bridge";
import { PanelSocket, type ToHost } from "../../src/session/panel-socket";
import {
  convertToLlm,
  createAgentSession,
  createToolSearchExtension,
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { piFrames } from "../snap/pi-wire";
import { recordedMessages } from "./helpers/pi-recordings";
import {
  contentText,
  normalizeContext,
  isRetryableAssistantError,
  type AssistantMessage,
  type UserMessage,
} from "@earendil-works/pi-ai";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";
import { prepareControlledPiAgentHome } from "../../src/session/pi-agent-home";
import piExtension from "../../src/session/pi-extension";
import { normalizeTransientBackendError } from "../../src/session/pi-transient-retry";
import { ACP } from "../../src/acp-provider/primitives/constants";
import {
  encodePiPairedPrompt,
  PI_PANEL_CONTEXT_TYPE,
  signPiRecoveryPrompt,
} from "../../src/session/pi-recovery";
import { testDirectory } from "./helpers/temp-directory";
import { yaatLayout } from "../../src/storage/layout";
import {
  createPiBranchedSession,
  dispatchAttempt,
  hasPersistedPiReport,
  persistedInput,
} from "../../src/session/pi-storage";
import { verifiesPiSession } from "../../src/usage/workspace-bindings";
import { panelToolset } from "../../src/session/panel-dispatch";
import {
  leadToolset,
  questionOnlyToolset,
  workerToolset,
  type PanelApi,
} from "../../src/project/tools";
import { type PanelToolset } from "../../src/session/panel-tools";
import type { Project } from "../../src/project/store";
import { setupProjects } from "./projectHarness";

afterEach(() => {
  vi.unstubAllEnvs();
});
async function fixture(
  child?: "env" | "header" | "foreign",
  agentDir?: string,
  model?: object,
  restored: string[] = [],
  savedSession?: SessionManager,
  bashPath?: string,
  shellPath?: string,
) {
  const frames: ToHost[] = [];
  let peer!: PanelSocket;
  const server = createServer((socket) => {
    peer = new PanelSocket(socket);
    peer.read<ToHost>((op) => frames.push(op));
  });
  await once(server.listen(0, "127.0.0.1"), "listening");
  for (const [key, value] of Object.entries({
    YAAT_PANEL_PORT: String((server.address() as AddressInfo).port),
    YAAT_PANEL_TOKEN: "offline",
    YAAT_PANEL_OWNER: child === "foreign" ? "owner" : undefined,
    PI_SUBAGENT_CHILD: child === "env" ? "1" : undefined,
    PI_CODING_AGENT_DIR: agentDir,
    YAAT_PI_SUBAGENTS_ROOT: undefined,
  }))
    vi.stubEnv(key, value);
  const hooks = new Map<string, (e: object, ctx: object) => unknown>();
  const registered = new Map<
    string,
    { name: string; parameters: object; sourceInfo?: { path: string } }
  >();
  if (bashPath)
    registered.set("bash", { name: "bash", parameters: {}, sourceInfo: { path: bashPath } });
  let active = ["read", ...restored];
  const pi = {
    registerCommand: () => {},
    events: { on: () => () => {} },
    on: (name: string, f: (e: object, ctx: object) => unknown) => hooks.set(name, f),
    getSettings: () => ({ shellPath, shellCommandPrefix: "export YAAT_PREFIX=works" }),
    getAllTools: () => [...registered.values()],
    getActiveTools: () => active,
    setActiveTools: (names: string[]) => {
      active = names;
    },
    registerTool: (t: { name: string; parameters: object }) => registered.set(t.name, t),
  } as unknown as ExtensionAPI;
  await createToolSearchExtension()(pi);
  piExtension(pi);
  const sessionManager = {
    getSessionId: () => "session",
    getSessionFile: () => undefined,
    getHeader: () => ({ parentSession: child === "header" ? "owner" : undefined }),
  };
  const refresh = vi.fn(async (_options: { allowNetwork: boolean }) => {});
  const modelRegistry = {
    getProvider: () => undefined,
    getProviderAuthStatus: () => ({}),
    refresh,
  };
  const ctx = {
    cwd: process.cwd(),
    sessionManager: savedSession ?? sessionManager,
    modelRegistry,
    model,
  };
  const run = (name: string, e = {}, context: object = ctx) => hooks.get(name)!(e, context);
  hooks.get("session_start")?.({}, ctx);
  onTestFinished(async () => {
    hooks.get("session_shutdown")?.({}, ctx);
    peer?.close();
    await once(server.close(), "close");
  });
  if (!child) await vi.waitFor(() => expect(frames[0]).toEqual({ kind: "auth", token: "offline" }));
  return {
    run,
    hooks,
    pi,
    ctx,
    registered,
    frames,
    active: () => active,
    send: (f: object) => peer.send(f),
    end: () => peer.close(),
  };
}
it.skipIf(process.platform !== "linux").each(["~/bin/bash", "file:///bin/bash"])(
  "uses the configured shell %s and the native agy deadline only for ACP at execution time",

  async (shellPath) => {
    vi.stubEnv("HOME", "/");
    const h = await fixture(
      undefined,
      undefined,
      { provider: "native" },
      ["bash"],
      undefined,
      "builtin:bash",
      shellPath,
    );
    // This is the provenance predicate used by the provider's 150-second clamp.
    expect(
      h.pi.getAllTools().some((t) => t.name === "bash" && t.sourceInfo?.path === "builtin:bash"),
    ).toBe(false);
    const bash = h.registered.get("bash") as unknown as Parameters<ExtensionAPI["registerTool"]>[0];
    const timer = vi.spyOn(globalThis, "setTimeout");
    try {
      for (const [provider, timeout, expected] of [
        [ACP, 240, 240],
        [ACP, 2000, 1790],
        ["native", 2000, 2000],
        [ACP, undefined, 60],
      ] as const) {
        const args = { command: 'printf %s "$YAAT_PREFIX"', timeout };
        h.run("tool_call", { toolName: "bash", input: args });
        timer.mockClear();
        const ctx = { ...h.ctx, model: { provider } } as unknown as Parameters<
          typeof bash.execute
        >[4];
        const result = await bash.execute("id", args, undefined, undefined, ctx);
        expect(result.content).toContainEqual({ type: "text", text: "works" });
        expect(timer).toHaveBeenCalledWith(expect.any(Function), expected * 1000);
      }
    } finally {
      timer.mockRestore();
    }
  },
);

const tools = (label: string): PanelToolset => ({
  instructions: "panel",
  tools: [
    {
      tier: "core" as const,
      access: "write" as const,
      name: "finish_task",
      description: "Finish",
      shape: { summary: z.string().describe(label) },
      handler: () => Promise.resolve("done"),
    },
  ],
});
const responses = {
  api: "openai-responses",
  compat: { supportsMidConvoSystemMessages: true, supportsAdditionalTools: true },
};
it("keeps offered memory tools active across ACP and stateless Pi but hides them on unknown transports", async () => {
  const acp = { provider: ACP, api: ACP };
  const h = await fixture(undefined, undefined, acp);
  const service = new MemoryService(testDirectory("pi-switch-"));
  onTestFinished(() => service.close());
  const set = service.recall.tools("room", "owner", undefined, () => true);
  h.send(panelToolset(1, { ...set, instructions: "" }));
  await vi.waitFor(() => expect(h.frames.some((f) => f.kind === "ready")).toBe(true));
  const unknown = { provider: "custom", api: "custom" };
  for (const model of [acp, responses, unknown, acp]) {
    const options = { selectedTools: h.active(), sections: {} };
    await h.run("before_agent_start", { systemPromptOptions: options }, { ...h.ctx, model });
    expect(options.selectedTools.filter((name) => name.startsWith("memory_")).sort()).toEqual(
      model === unknown ? [] : ["memory_forget", "memory_save", "memory_search"],
    );
  }
});
it("loads deferred tools through Pi search, retains them across turns and hides revoked grants", async () => {
  const h = await fixture(undefined, undefined, responses);
  const set = workerToolset({} as PanelApi, "w", { id: "p", name: "P" } as Project, "/tmp/notes");
  const frame = panelToolset(1, set);
  expect(frame.tools.find((t) => t.name === "query_history")?.tier).toBe("deferred");
  h.send(frame);
  await vi.waitFor(() => expect(h.active()).toContain("tool_search"));
  expect(h.active()).not.toContain("query_history");
  expect(h.registered.get("query_history")).toMatchObject({
    exposure: "deferred",
    annotations: { readOnlyHint: true },
  });
  expect(h.registered.get("ask_questions")).toMatchObject({ exposure: "model-only" });
  expect(h.registered.get("finish_task")).toMatchObject({ annotations: { readOnlyHint: false } });
  const search = h.registered.get("tool_search") as unknown as {
    execute(
      id: string,
      args: { query: string; limit: number },
    ): Promise<{ details: { loaded: string[] } }>;
  };
  expect((await search.execute("s", { query: "query_history", limit: 1 })).details.loaded).toEqual([
    "query_history",
  ]);
  const options = { selectedTools: h.active(), sections: {} };
  await h.run("before_agent_start", { systemPromptOptions: options });
  expect(options.selectedTools).toContain("query_history");
  h.end();
  await vi.waitFor(() => expect(h.frames.filter((f) => f.kind === "auth")).toHaveLength(2));
  expect(h.registered.get("query_history")).toMatchObject({ exposure: "hidden" });
  expect(h.active()).not.toContain("tool_search");
  h.send(frame);
  await vi.waitFor(() => expect(h.active()).toContain("query_history"));
  h.send(panelToolset(2, questionOnlyToolset()));
  await vi.waitFor(() =>
    expect(h.registered.get("query_history")).toMatchObject({ exposure: "hidden" }),
  );
  expect(h.active()).not.toContain("query_history");
  expect(h.active()).not.toContain("tool_search");
  expect((await search.execute("s", { query: "query_history", limit: 1 })).details.loaded).toEqual(
    [],
  );
  h.send({ ...frame, version: 3 });
  await vi.waitFor(() =>
    expect(h.registered.get("query_history")).toMatchObject({ exposure: "deferred" }),
  );
  expect(h.active()).not.toContain("query_history");
});
it.each(["env", "header", "foreign"] as const)(
  "never connects from a child marked by %s",
  async (child) => {
    const connect = vi.spyOn(PanelSocket, "connect");
    try {
      await fixture(child);
      expect(connect).not.toHaveBeenCalled();
    } finally {
      connect.mockRestore();
    }
  },
);
it("starts a real branched Pi session: header has no parentSession, verifies, auths and readies", async () => {
  const dir = testDirectory("yaat-pi-branched-");
  const source = SessionManager.create(dir, dir);
  const [question, answer, followUp] = recordedMessages("single-queue-order").filter(
    (message) => message.role === "user" || message.role === "assistant",
  );
  source.appendMessage(question);
  const leafId = source.appendMessage(answer);
  const branched = createPiBranchedSession({
    source: { file: source.getSessionFile()!, id: source.getSessionId() },
    cwd: dir,
    leafId,
    targetDir: join(dir, "branched"),
  });
  const header = JSON.parse(readFileSync(branched.file, "utf8").split("\n")[0]) as Record<
    string,
    unknown
  >;
  expect(header).toMatchObject({
    type: "session",
    version: 3,
    id: branched.id,
    cwd: dir,
    yaatInheritedEndId: leafId,
  });
  expect(header).not.toHaveProperty("parentSession");
  expect(verifiesPiSession(branched.file, branched.id)).toBe(true);
  const session = SessionManager.open(branched.file);
  expect(session.getSessionId()).toBe(branched.id);
  expect(session.getHeader()).toMatchObject({ id: branched.id, yaatInheritedEndId: leafId });
  expect(session.getHeader()).not.toHaveProperty("parentSession");
  expect(session.buildSessionContext().messages).toEqual([question, answer]);
  const h = await fixture(undefined, undefined, undefined, [], session);
  expect(h.frames[0]).toEqual({ kind: "auth", token: "offline" });
  h.send(panelToolset(1, tools("branched")));
  await vi.waitFor(() => expect(h.frames.some((frame) => frame.kind === "ready")).toBe(true));
  session.appendMessage(followUp);
  const diskHeader = JSON.parse(readFileSync(branched.file, "utf8").split("\n")[0]) as Record<
    string,
    unknown
  >;
  expect(diskHeader).toMatchObject({ id: branched.id, yaatInheritedEndId: leafId });
  expect(diskHeader).not.toHaveProperty("parentSession");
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
function sessionHome(prefix: string) {
  const home = join(testDirectory(prefix), "pi-home");
  mkdirSync(home);
  return home;
}

it("picks up a host login once in a running managed Pi session", async () => {
  const cwd = testDirectory("pi-login-");
  const host = join(cwd, "host");
  mkdirSync(host);
  const auth = join(host, "auth.json");
  writeFileSync(auth, "{}", { mode: 0o600 });
  writeFileSync(
    join(host, "models.json"),
    JSON.stringify({ providers: { xai: { name: "Managed xAI", authHeader: true } } }),
  );
  const { piAgentDir: agentDir } = prepareControlledPiAgentHome({}, join(cwd, "instance"), host);
  for (const file of ["auth.json", "models.json"]) {
    const link = join(agentDir, file);
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(realpathSync.native(link)).toBe(realpathSync.native(join(host, file)));
  }

  const bridge = new PanelBridge();
  onTestFinished(() => bridge.close());
  const token = bridge.registerSession({ getToolset: () => null });
  vi.stubEnv("YAAT_PANEL_PORT", String((await bridge.listen()).port));
  vi.stubEnv("YAAT_PANEL_TOKEN", token);
  vi.stubEnv("YAAT_PANEL_OWNER", undefined);
  vi.stubEnv("PI_SUBAGENT_CHILD", undefined);
  vi.stubEnv("YAAT_PI_SUBAGENTS_ROOT", undefined);
  vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
  vi.stubEnv("PI_OFFLINE", "1");
  vi.stubEnv("XAI_API_KEY", undefined);

  const options = { cwd, agentDir, settingsManager: SettingsManager.inMemory() };
  const resourceLoader = new DefaultResourceLoader({
    ...options,
    noExtensions: true,
    noSkills: true,
    noContextFiles: true,
    noThemes: true,
    noPromptTemplates: true,
    extensionFactories: [piExtension],
  });
  await resourceLoader.reload();
  // Pi constructs the runtime and extension registry from the managed agentDir.
  const { session } = await createAgentSession({
    ...options,
    resourceLoader,
    sessionManager: SessionManager.inMemory(cwd),
    tools: [],
  });
  const runner = session.extensionRunner;
  onTestFinished(async () => {
    await runner.emit({ type: "session_shutdown", reason: "quit" });
    session.dispose();
    await session.modelRuntime.dispose();
  });
  await session.bindExtensions({});
  await bridge.waitForReady(token, 3000);
  const registry = runner.getModelRegistry();
  expect(registry.getProviderDisplayName("xai")).toBe("Managed xAI");
  expect(registry.getProviderAuthStatus("xai")).toEqual({ configured: false });
  expect(await registry.getApiKeyForProvider("xai")).toBeUndefined();

  const beforeTurn = () =>
    runner.emitBeforeAgentStart({ messageType: "user", prompt: "test" }, { cwd });
  using refresh = vi.spyOn(registry, "refresh");
  const marker = basename(cwd);
  writeFileSync(auth, JSON.stringify({ xai: { type: "api_key", key: marker } }));
  await beforeTurn();
  expect(refresh).toHaveBeenCalledExactlyOnceWith({ allowNetwork: false });
  expect(registry.getProviderAuthStatus("xai")).toEqual({ configured: true, source: "stored" });
  expect(await registry.getApiKeyForProvider("xai")).toBe(marker);
  await beforeTurn();
  expect(refresh).toHaveBeenCalledTimes(1);
});

it("applies private project instructions to native Pi and resumed ACP system sections", async () => {
  const { base, manager, create } = setupProjects();
  const { project, lead } = create("project");
  const file = join(yaatLayout(base).projectDir(project.id), "AGENTS.md");
  const directive = "Private project directive";
  writeFileSync(file, directive);
  const set = manager.toolsFor(lead);

  const native = await fixture();
  native.send(panelToolset(1, set));
  const nativeOptions = { selectedTools: ["read"], sections: {} as Record<string, string> };
  await vi.waitFor(async () => {
    await native.run("before_agent_start", { systemPromptOptions: nativeOptions });
    expect(nativeOptions.sections.agent_team_panel).toContain(directive);
  });

  const home = sessionHome("yaat-acp-project-");
  const initial = SessionManager.create(lead.cwd, home);
  const user = (text: string): UserMessage => ({
    role: "user",
    content: [{ type: "text", text }],
    timestamp: 1,
  });
  initial.appendMessage(user("previous request"));
  const session = SessionManager.open(initial.getSessionFile()!);
  const h = await fixture(undefined, home, { provider: "antigravity-acp" }, [], session);
  h.send(panelToolset(1, set));
  const options = { selectedTools: ["read"], sections: {} as Record<string, string> };
  const prompt = "continuing request";
  const before = (value: string) =>
    h.run("before_agent_start", {
      messageType: "user",
      prompt: value,
      systemPromptOptions: options,
    });
  await vi.waitFor(async () => {
    await before(prompt);
    expect(options.sections.agent_team_panel).toContain(directive);
  });
  expect(h.run("message_end", { message: user(prompt) })).toBeUndefined();
});

it("keeps images and paired report content stable through recovery and reload", async () => {
  const dir = sessionHome("yaat-paired-");
  let session = SessionManager.create(dir, dir),
    hooks = await fixture(undefined, dir);
  const text = "identical request",
    provider = "antigravity-acp";
  const image = { type: "image", mimeType: "image/png", data: "AA==" } as const;
  const user = (value: string) => ({
    role: "user" as const,
    content: [{ type: "text" as const, text: value }, image],
    timestamp: 1,
  });
  const options = { selectedTools: [], sections: {} as Record<string, string> };
  const ctx = () => ({ sessionManager: session, model: { provider } });
  const before = (prompt = text, model = provider) =>
    hooks.run(
      "before_agent_start",
      { messageType: "user", prompt, systemPromptOptions: options },
      { ...ctx(), model: { provider: model } },
    );
  const end = (message: UserMessage) =>
    (hooks.run("message_end", { message }) as { message: UserMessage } | undefined)?.message;
  const project = () => {
    const messages = structuredClone(session.buildSessionContext().messages);
    const result = hooks.run("context", { messages }, ctx()) as
      { messages: typeof messages } | undefined;
    const copy = result?.messages ?? messages;
    return convertToLlm(copy).flatMap((m) => (m.role === "user" ? [m.content] : []));
  };
  const native = { id: session.getSessionId(), file: session.getSessionFile()! };
  const receipt = dispatchAttempt({ inputId: "manual", text }, 0, native, dir);
  await before(text, "openai-codex");
  expect(end(user(text))).toBeUndefined();
  await before();
  expect(end(user(text))).toBeUndefined();
  await before();
  session.appendMessage(user(text));
  expect(persistedInput(receipt, dir, text)).toBe(true);
  await before();
  expect(end(user(text))).toBeUndefined();
  session.appendMessage(user(text));
  const baseline = project();
  expect(baseline).toEqual([user(text).content, user(text).content]);
  session = SessionManager.open(native.file);
  hooks = await fixture(undefined, dir);
  await before();
  expect(end(user(text))).toBeUndefined();
  expect(JSON.stringify(project())).toBe(JSON.stringify(baseline));

  hooks.send(panelToolset(1, { instructions: "replacement role", tools: [] }));
  await vi.waitFor(async () => {
    await before();
    expect(options.sections.agent_team_panel).toBe("replacement role");
  });
  const staleHistory = [user(text).content, user(text).content];
  expect(project()).toEqual(staleHistory);

  const signed = (id: string, supersedes: string[]) =>
    signPiRecoveryPrompt(
      {
        inputId: id,
        text: id,
        recovery: { outageId: "outage", supersedes },
      },
      "offline",
    );
  const failed = signed("failed", []);
  await before(failed);
  const failedInput = end(user(failed))!;

  session.appendMessage(failedInput);
  const failure = piFrames("messages/retry-failed").find(
    (f) => f.type === "message_end" && f.message?.stopReason === "error",
  );
  session.appendMessage(failure!.message as unknown as AssistantMessage);

  const retry = signed("recovered", ["failed"]);
  const pair = { userText: retry, panelContext: "worker reports", reportId: "report-1" };
  hooks.run("input", { source: "rpc", text: encodePiPairedPrompt(pair, "offline") });
  const { message } = (await before(retry)) as {
    message: { customType: string; content: string; display: boolean; details: unknown };
  };
  expect(message).toMatchObject({
    customType: PI_PANEL_CONTEXT_TYPE,
    details: { reportId: pair.reportId },
  });
  const report = dispatchAttempt(
    { inputId: "report", text: "recovered", reportId: pair.reportId },
    1,
    native,
    dir,
  );
  const recovered = end(user(retry))!;

  session.appendMessage(recovered);
  session.appendCustomMessageEntry(
    message.customType,
    message.content,
    message.display,
    message.details,
  );
  expect(hasPersistedPiReport(report, dir)).toBe(true);
  const projected = project();
  expect(projected.slice(0, -1)).toEqual([...staleHistory, user("recovered").content]);
  expect(projected.at(-1)).toEqual([{ type: "text", text: pair.panelContext }]);
  session = SessionManager.open(native.file);
  expect(project()).toEqual(projected);
});
it("rejects invalid raw panel values before Pi can coerce them to null", async () => {
  const h = await fixture();
  const set = leadToolset({} as PanelApi, { id: "p", name: "P" } as Project, "notes", []);
  h.send(panelToolset(1, set));
  await vi.waitFor(() => expect(h.registered.has("write_item")).toBe(true));
  const prepare = (name: string, args: object) => {
    const tool = h.registered.get(name) as Parameters<ExtensionAPI["registerTool"]>[0];
    return tool.prepareArguments?.(args);
  };
  const add = { action: "add", objective_id: "a/b", tasks: ["t"] };
  const note = { slug: "design", content: "v1" };
  for (const value of ["", false, 0]) {
    expect(() => prepare("write_item", { ...add, task_state: value })).toThrow(/task_state/);
    expect(() => prepare("write_item", { ...add, decisions: value })).toThrow(/decisions/);
    expect(() => prepare("write_note", { ...note, expected_version: value })).toThrow(
      /expected_version/,
    );
  }
  const padded = { ...add, task_state: null, remove: false, text: "", decisions: [] };
  expect(prepare("write_item", padded)).toEqual(padded);
});

it("normalizes only missed transient backend-unavailable errors via a pure message_end hook", () => {
  const mk = (errorMessage: string, stopReason = "error") =>
    ({ role: "assistant", content: [], stopReason, errorMessage }) as unknown as AssistantMessage;
  for (const text of [
    "The backend is temporarily unavailable. Please retry.",
    "Upstream error: The backend is temporarily unavailable.",
    "backend_unavailable: try again shortly",
    '{"code":"backend_unavailable","message":"try again shortly"}',
    "JSON error injected into SSE stream",
  ]) {
    const msg = mk(text);
    expect(isRetryableAssistantError(msg)).toBe(false);
    const next = normalizeTransientBackendError(msg);
    expect(next?.errorMessage).toBe(`${text} (service temporarily unavailable)`);
    expect(isRetryableAssistantError(next!)).toBe(true);
  }
  for (const text of [
    "",
    "The service is temporarily unavailable. Please retry.",
    "503 backend_unavailable",
    "temporarily unavailable",
    "account temporarily unavailable",
    "model temporarily unavailable. Please retry.",
    "Invalid request: backend_unavailable is not a valid model",
    "backend_unavailable: out of budget",
    "backend_unavailable: available balance is zero",
    "401 Unauthorized: backend temporarily unavailable",
    "404 backend_unavailable",
    "insufficient_quota: backend_unavailable",
    "input exceeds the context window: backend_unavailable",
  ])
    expect(normalizeTransientBackendError(mk(text))).toBeUndefined();
  expect(
    normalizeTransientBackendError(mk("The backend is temporarily unavailable.", "stop")),
  ).toBeUndefined();
  expect(
    normalizeTransientBackendError({
      role: "user",
      errorMessage: "backend_unavailable: x",
    }),
  ).toBeUndefined();
});

it("injects parent-only principle-based subagent delegation policy and omits it for children, read-only, and manual+scripts-enabled sessions", async () => {
  const runBefore = async (
    env: Record<string, string | undefined>,
    selectedTools: string[],
    child?: "env" | "header",
  ) => {
    for (const [k, v] of Object.entries({
      YAAT_READ_ONLY: undefined,
      YAAT_PI_SUBAGENTS_DELEGATION: undefined,
      YAAT_PI_SUBAGENTS_WORKFLOW_SCRIPTS_DISABLED: undefined,
      ...env,
    }))
      vi.stubEnv(k, v);
    const h = await fixture(child);
    const options = { selectedTools: [...selectedTools], sections: {} as Record<string, string> };
    if (h.hooks.has("before_agent_start")) {
      await h.run("before_agent_start", { systemPromptOptions: options });
    }
    return options.sections.subagent_delegation;
  };

  const proactiveDisabled = await runBefore(
    {
      YAAT_PI_SUBAGENTS_DELEGATION: "proactive",
      YAAT_PI_SUBAGENTS_WORKFLOW_SCRIPTS_DISABLED: "1",
    },
    ["read", "subagent"],
  );
  expect(proactiveDisabled).toContain("STANDING DELEGATION POLICY (YAAT default):");
  expect(proactiveDisabled).toContain("worktree: true");
  expect(proactiveDisabled).toContain("options.chain");
  expect(proactiveDisabled).toContain("subagent_workflow");
  expect(proactiveDisabled).toContain("16 KiB");
  expect(proactiveDisabled).toContain("options.gate");
  expect(proactiveDisabled).not.toMatch(/<~20|>150k/i);

  const proactiveEnabled = await runBefore(
    {
      YAAT_PI_SUBAGENTS_DELEGATION: "proactive",
      YAAT_PI_SUBAGENTS_WORKFLOW_SCRIPTS_DISABLED: "0",
    },
    ["read", "subagent"],
  );
  expect(proactiveEnabled).toContain("STANDING DELEGATION POLICY (YAAT default):");
  expect(proactiveEnabled).not.toContain("`workflow-scripts` is disabled here.");
  expect(proactiveEnabled).toContain("16 KiB");

  const manualDisabled = await runBefore(
    {
      YAAT_PI_SUBAGENTS_DELEGATION: "manual",
      YAAT_PI_SUBAGENTS_WORKFLOW_SCRIPTS_DISABLED: "1",
    },
    ["read", "subagent"],
  );
  expect(manualDisabled).toContain("`workflow-scripts` is disabled here.");
  expect(manualDisabled).not.toContain("STANDING DELEGATION POLICY");

  expect(
    await runBefore(
      {
        YAAT_PI_SUBAGENTS_DELEGATION: "manual",
        YAAT_PI_SUBAGENTS_WORKFLOW_SCRIPTS_DISABLED: "0",
      },
      ["read", "subagent"],
    ),
  ).toBeUndefined();

  expect(
    await runBefore(
      {
        YAAT_PI_SUBAGENTS_DELEGATION: "proactive",
        YAAT_PI_SUBAGENTS_WORKFLOW_SCRIPTS_DISABLED: "1",
      },
      ["read"],
    ),
  ).toBeUndefined();

  expect(
    await runBefore(
      {
        YAAT_READ_ONLY: "1",
        YAAT_PI_SUBAGENTS_DELEGATION: "proactive",
        YAAT_PI_SUBAGENTS_WORKFLOW_SCRIPTS_DISABLED: "1",
      },
      ["read", "subagent"],
    ),
  ).toBeUndefined();

  for (const child of ["env", "header"] as const) {
    expect(
      await runBefore(
        {
          YAAT_PI_SUBAGENTS_DELEGATION: "proactive",
          YAAT_PI_SUBAGENTS_WORKFLOW_SCRIPTS_DISABLED: "1",
        },
        ["read", "subagent"],
        child,
      ),
    ).toBeUndefined();
  }
});

it("compares consecutive SDK request payload bytes and reports recorded usage via the owner bridge", async () => {
  const runtime = await offlineRuntime();
  const model = runtime.getModels("openai").find((m) => m.api === "openai-responses")!;
  const bridge = new PanelBridge();
  onTestFinished(() => bridge.close());
  const { port } = await bridge.listen();
  const state = {};
  const memory = new MemoryService(testDirectory("pi-memory-"), { sessionState: () => state });
  onTestFinished(() => memory.close());
  const [user, reply] = recordedMessages("extension-ui-dialog");
  if (user.role !== "user" || reply.role !== "assistant") throw Error("Missing recorded exchange");
  vi.stubEnv("YAAT_MEMORY_EMBED_API_KEY", undefined);
  // The second request outlives the vector wait but not the turn memo.
  let requests = 0;
  let completeLate!: () => void;
  let completed = false;
  const endpoint = createHttpServer((req, res) => {
    req.resume();
    if (++requests === 1) res.writeHead(400).end();
    else if (requests === 2) {
      completeLate = () => {
        res.once("finish", () => {
          completed = true;
        });
        res.end(JSON.stringify({ data: [{ embedding: [1, 0] }] }));
      };
    } else res.writeHead(400).end();
  });
  const embedPort = await listenOnLoopback(endpoint);
  onTestFinished(() => {
    endpoint.closeAllConnections();
    return closeLoopback(endpoint);
  });
  memory.createCard({ track: "behavior", content: "长期记忆", alwaysOnCore: true });
  const indexed = memory.createCard({
    track: "behavior",
    title: contentText(user.content),
    content: "Compute the answer and return a number.",
  });
  await memory.updateSettings({
    embedderMode: "openai-compatible",
    openaiCompatible: { baseUrl: `http://127.0.0.1:${embedPort}/v1`, model: "test" },
  });
  memory.store.upsertEmbeddingsBatch([
    {
      memoryId: indexed.id,
      modelId: memory.embedder.getActiveModelId()!,
      dimensions: 2,
      vector: Float32Array.of(1, 0),
      contentHash: cardContentHash(indexed),
    },
  ]);
  let turnId = 0;
  const tools = memory.recall.tools(
    "room",
    "owner",
    undefined,
    () => true,
    () => ({
      id: String(turnId),
      recentTurns: [contentText(user.content)],
    }),
  );
  const token = bridge.registerSession({
    agentId: "owner",
    getToolset: () => ({ ...tools, instructions: "" }),
  });
  vi.stubEnv("YAAT_PANEL_PORT", String(port));
  vi.stubEnv("YAAT_PANEL_TOKEN", token);
  vi.stubEnv("YAAT_PANEL_OWNER", undefined);
  vi.stubEnv("PI_SUBAGENT_CHILD", undefined);
  vi.stubEnv("YAAT_PI_SUBAGENTS_ROOT", undefined);
  const { session, sessionManager } = await compactionSession(runtime, model, piExtension, 1000);
  await bridge.waitForReady(token, 3000);
  const runner = session.extensionRunner;
  const payloads: Buffer[] = [];
  for (let i = 0; i < 2; i++) {
    turnId++;
    sessionManager.appendMessage(user);
    const messages = await runner.emitContext(sessionManager.buildSessionProjection().messages);
    // Let Pi build the provider body, stopping before the transport can run.
    await stream(
      { ...model, api: "openai-responses" },
      normalizeContext({ messages: convertToLlm(messages) }),
      {
        apiKey: "fixture",
        fetch: () => {
          throw Error("offline");
        },
        onPayload: async (payload) => {
          payloads.push(Buffer.from(JSON.stringify(payload)));
          await runner.emitBeforeProviderRequest(payload);
          throw Error("offline");
        },
      },
    ).result();
    expect(requests).toBe(i + 1);
    expect(payloads[i].toString().match(/长期记忆/g)).toHaveLength(1);
    expect(payloads[i].toString()).toContain(indexed.content);
    sessionManager.appendMessage(reply);
    await runner.emitMessageEnd({ type: "message_end", message: reply });
  }
  const turns = () => memory.recall.trace("room", "owner").turns;
  await vi.waitFor(() => expect(turns()).toHaveLength(2));
  completeLate();
  await vi.waitFor(() => expect(completed).toBe(true));
  await runner.emitContext(sessionManager.buildSessionProjection().messages);
  expect(requests).toBe(2);
  const [a, b] = payloads;
  const stable = a.findIndex((byte, i) => byte !== b[i]);
  expect(stable).toBeGreaterThan(0);
  expect(turns()[1]).toMatchObject({
    vectorFallback: "unavailable",
    stablePrefixBytes: null,
    entries: [
      { action: "injected", content: "长期记忆" },
      { action: "injected", content: indexed.content },
    ],
  });
  expect(turns()[0]).toMatchObject({
    vectorFallback: "timeout",
    entries: [
      { action: "injected", content: "长期记忆" },
      { action: "injected", content: indexed.content },
    ],
    stablePrefixBytes: stable,
    cacheRead: reply.usage.cacheRead,
    input: reply.usage.input,
  });
  expect(JSON.stringify(sessionManager.getBranch())).not.toContain("长期记忆");
  expect(JSON.stringify(sessionManager.getBranch())).not.toContain(indexed.content);
});
