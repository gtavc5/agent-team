import { once } from "node:events";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createServer, type AddressInfo } from "node:net";
import { PanelSocket, type ToHost } from "../../src/session/panel-socket";
import { convertToLlm, SessionManager, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { UserMessage } from "@earendil-works/pi-ai";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";
import piExtension from "../../src/session/pi-extension";
import {
  encodePiPairedPrompt,
  PI_PANEL_CONTEXT_TYPE,
  signPiRecoveryPrompt,
} from "../../src/session/pi-recovery";
import { acpProfileLayout } from "../../src/storage/layout";
import {
  dispatchAttempt,
  hasPersistedPiReport,
  persistedInput,
} from "../../src/session/pi-storage";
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
async function fixture(child?: "env" | "header", agentDir?: string) {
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
    PI_CODING_AGENT_DIR: agentDir,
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
  const refresh = vi.fn(async (_options: { allowNetwork: boolean }) => {});
  const modelRegistry = {
    getProvider: () => undefined,
    getProviderAuthStatus: () => ({}),
    refresh,
  };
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
    refresh,
    registered,
    frames,
    active: () => active,
    send: (f: object) => peer.send(f),
    end: () => peer.close(),
  };
}
it("adds the bash default and explains only its actual timeout status", async () => {
  const { run } = await fixture();
  const status = "Command timed out after 60 seconds";
  const background = `${status}. The shell exited with code 7 after 0.2 seconds, but background processes it started kept writing output until the timeout.`;
  const note =
    "YAAT applied its 60s default because no timeout was specified. For longer work, pass timeout explicitly.";
  const result = (text: string, timeout?: number, isError = true) => {
    const input = { command: "fixture", ...(timeout !== undefined && { timeout }) };
    const call = { toolName: "bash", input };
    run("tool_call", call);
    expect(input).toHaveProperty("timeout", timeout ?? 60);
    return run("tool_result", { ...call, isError, content: [{ type: "text", text }] });
  };
  for (const text of [status, `stdout\nstderr\n\n${background}`])
    expect(result(text)).toEqual({ content: [{ type: "text", text: `${text}\n\n${note}` }] });
  for (const timeout of [60, 0, -1]) expect(result(status, timeout)).toBeUndefined();
  expect(result(status, undefined, false)).toBeUndefined();
  for (const end of ["Command exited with code 1", "Command aborted"])
    expect(result(`${status}\n\n${end}`)).toBeUndefined();
});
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
it("applies standalone instructions to native Pi and ACP with the session question tool", async () => {
  const h = await fixture();
  const set = standaloneToolset("Icelandic");
  h.send(panelToolset(1, set));
  const options = { selectedTools: ["read"], sections: {} as Record<string, string> };
  const before = (provider: string) =>
    h.run("before_agent_start", { systemPromptOptions: options }, { model: { provider } });
  await vi.waitFor(async () => {
    await before("native");
    expect(options.sections.agent_team_panel).toBe(set.instructions);
  });
  expect(h.registered.has("ask_questions")).toBe(true);
  expect(h.active()).toEqual(["read", "ask_questions"]);

  h.send(panelToolset(2, tools("worker")));
  await vi.waitFor(() => expect(h.active()).toEqual(["read", "finish_task"]));
  h.send(panelToolset(3, set));
  await vi.waitFor(() => expect(h.active()).toEqual(["read", "ask_questions"]));
  await before("antigravity-acp");
  expect(options.selectedTools).toEqual(["read", "ask_questions"]);
  expect(options.sections.agent_team_panel).toBe(set.instructions);
  expect(options.sections.provider_panel).toContain("MUST NOT call `ask_question`");
  expect(options.sections.provider_panel).toContain("pi_ask_questions on the pi-bridge MCP server");
  expect(
    await dispatchPanelTool(
      set,
      { kind: "call", name: "finish_task", params: { summary: "done" }, callId: "one" },
      new AbortController().signal,
    ),
  ).toBeUndefined();
});
it("refreshes the registry offline on file changes and preserves paired context across a custom wake", async () => {
  const dir = mkdtempSync(join(tmpdir(), "yaat-pi-fingerprint-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const auth = join(dir, "auth.json");
  writeFileSync(auth, "{}");
  const h = await fixture(undefined, dir);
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
  expect(await before("custom", "wake")).toBeUndefined();
  expect(h.refresh).not.toHaveBeenCalled();

  writeFileSync(auth, '{"fixture":true}');
  let release!: () => void;
  h.refresh.mockReturnValueOnce(new Promise<void>((resolve) => (release = resolve)));
  const result = before("user", "user") as Promise<unknown>;
  const finished = vi.fn();
  void result.then(finished);
  await Promise.resolve();
  expect(h.refresh).toHaveBeenCalledExactlyOnceWith({ allowNetwork: false });
  expect(finished).not.toHaveBeenCalled();
  h.run("input", { source: "rpc", text: "queued input during refresh" });
  release();
  expect(await result).toMatchObject({
    message: { content: "context", details: { reportId: "r" } },
  });
  expect(await before("user", "user")).toBeUndefined();
  expect(h.refresh).toHaveBeenCalledTimes(1);

  const models = join(dir, "models.json");
  h.refresh.mockRejectedValueOnce(new Error("transient"));
  writeFileSync(models, "{");
  await before("user", "user");
  await before("user", "user");
  expect(h.refresh).toHaveBeenCalledTimes(2);
  writeFileSync(models, '{"providers":{}}');
  await before("user", "user");
  expect(h.refresh.mock.calls).toEqual(Array.from({ length: 3 }, () => [{ allowNetwork: false }]));
});
it("keeps checkpoint reminders on the exact ACP request across duplicates, retries and reload", async () => {
  const dir = mkdtempSync(join(tmpdir(), "yaat-acp-checkpoint-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  let sessionManager = SessionManager.create(dir, dir);
  const h = await fixture(undefined, dir);
  h.send(panelToolset(1, tools("worker")));
  await vi.waitFor(() => expect(h.active()).toContain("finish_task"));
  const { acpSessionRegistry, acpTranscriptFile } = acpProfileLayout(dir);
  const acpSessionId = "12345678-abcd-1234-1234-123456789abc";
  const file = acpTranscriptFile(acpSessionId);
  mkdirSync(dirname(file), { recursive: true });
  const binding = (id = acpSessionId) =>
    JSON.stringify([{ piSessionId: sessionManager.getSessionId(), acpSessionId: id }]);
  const request = "identical request";
  const user: UserMessage = {
    role: "user",
    content: [
      { type: "text", text: request },
      { type: "image", mimeType: "image/png", data: "AA==" },
    ],
    timestamp: 1,
  };
  const ctx = (provider: string) => ({ model: { provider }, sessionManager });
  let sections: Record<string, string>;
  const before = (provider = "antigravity-acp", hooks = h, prompt: string = request) =>
    hooks.run(
      "before_agent_start",
      {
        messageType: "user",
        prompt,
        systemPromptOptions: { selectedTools: [], sections: (sections = {}) },
      },
      ctx(provider),
    );
  const bindUser = (hooks = h, message = user) =>
    (hooks.run("message_end", { message }) as { message: typeof user } | undefined)?.message;
  const appendUser = (message = user) => sessionManager.appendMessage(structuredClone(message));
  const project = (hooks = h, provider = "antigravity-acp") => {
    const messages = structuredClone(sessionManager.buildSessionContext().messages);
    const result = hooks.run("context", { messages }, ctx(provider)) as
      { messages: typeof messages } | undefined;
    const system = {
      role: "system" as const,
      content: "",
      timestamp: 0,
      sections: Object.fromEntries(
        Object.entries(sections).map(([name, text]) => [name, `<${name}>\n${text}\n</${name}>`]),
      ),
    };
    const projected = [system, ...(result?.messages ?? messages)];
    // Pi restores system messages before running its second context phase.
    hooks.run("context_with_system", { messages: projected }, ctx(provider));
    for (const message of projected) {
      if (message.role === "user") expect(message).not.toHaveProperty("yaatAcpReminder");
      if (message.role === "custom") expect(message.details).not.toHaveProperty("yaatAcpReminder");
    }
    return convertToLlm(projected).flatMap((m) => (m.role === "user" ? [m.content] : []));
  };
  const checkpoint = '{"type":"CHECKPOINT"}\n';
  // Even if a transcript exists at the escaped path, the registry cannot address it.
  const escaped = acpTranscriptFile("../escape");
  mkdirSync(dirname(escaped), { recursive: true });
  writeFileSync(escaped, checkpoint);
  for (const registry of [undefined, "{", "{}", binding("../escape"), binding()]) {
    if (registry !== undefined) writeFileSync(acpSessionRegistry, registry);
    await before();
    expect(bindUser()).toBeUndefined();
  }
  writeFileSync(file, '{"type":"message","text":"CHECKPOINT"}\n{"type":"CHECKPOINT"\n');
  await before();
  expect(bindUser()).toBeUndefined();
  // Finish a torn line after a chunk boundary, without counting it in advance.
  appendFileSync(file, `{"padding":"${"é".repeat(34000)}","type":"CHECKPOINT"}`);
  await before();
  expect(bindUser()).toBeUndefined();
  appendFileSync(file, "\n");
  for (const provider of ["openai-codex", "kimi-for-coding"]) {
    await before(provider);
    expect(bindUser()).toBeUndefined();
  }
  await before();
  h.run("agent_settled", { aborted: true });
  expect(bindUser()).toBeUndefined();
  await before();
  const native = { id: sessionManager.getSessionId(), file: sessionManager.getSessionFile()! };
  const attempt = dispatchAttempt({ inputId: "manual", text: request }, 0, native, dir);
  const ordinary = bindUser();
  expect(ordinary).toMatchObject({ content: user.content, yaatAcpReminder: { checkpoints: 1 } });
  appendUser(ordinary);
  expect(persistedInput(attempt, dir, request)).toBe(true);
  const prefix = project();
  expect(prefix[0]).toEqual([
    {
      type: "text",
      text: expect.stringMatching(
        /session instructions \(reminder\)[\s\S]*panel[\s\S]*MUST NOT call `ask_question`/,
      ) as unknown,
    },
    ...user.content,
  ]);
  expect(project()).toEqual(prefix); // Retry projects the same prefix; it does not persist it.
  expect(project(h, "openai-codex")).toEqual([user.content]);
  await before();
  expect(bindUser()).toBeUndefined();
  appendUser();

  // The second checkpoint is first observed by a new Pi extension after retirement.
  appendFileSync(file, checkpoint);
  sessionManager = SessionManager.open(native.file);
  const resumed = await fixture(undefined, dir);
  resumed.send(panelToolset(1, { instructions: "current panel role", tools: [] }));
  await vi.waitFor(() => expect(resumed.frames.some((f) => f.kind === "ready")).toBe(true));
  const pair = { userText: request, panelContext: "worker reports", reportId: "report-1" };
  resumed.run("input", { source: "rpc", text: encodePiPairedPrompt(pair, "offline") });
  const { message: custom } = (await before("antigravity-acp", resumed)) as {
    message: { customType: string; content: string; display: boolean; details: unknown };
  };
  expect(bindUser(resumed)).toBeUndefined();
  expect(custom).toMatchObject({
    customType: PI_PANEL_CONTEXT_TYPE,
    details: { yaatAcpReminder: { checkpoints: 2 } },
  });
  const report = dispatchAttempt(
    { inputId: "report", text: request, reportId: pair.reportId },
    1,
    native,
    dir,
  );
  appendUser();
  sessionManager.appendCustomMessageEntry(
    custom.customType,
    custom.content,
    custom.display,
    custom.details,
  );
  expect(hasPersistedPiReport(report, dir)).toBe(true);
  const pairedPrefix = project(resumed);
  // ACP has not rebuilt or updated its registry yet. Only the current panel
  // reminder belongs in the request, not the old role in reconstructed history.
  expect(pairedPrefix.slice(0, -1)).toEqual([user.content, user.content, user.content]);
  expect(pairedPrefix.at(-1)).toEqual([
    {
      type: "text",
      text: expect.stringMatching(/current panel role[\s\S]*worker reports$/) as unknown,
    },
  ]);
  expect(sessionManager.buildSessionContext().messages.at(-1)).toMatchObject({
    content: pair.panelContext,
  });

  sessionManager = SessionManager.open(native.file);
  const reloaded = await fixture(undefined, dir);
  reloaded.send(panelToolset(1, { instructions: "current panel role", tools: [] }));
  await vi.waitFor(() => expect(reloaded.frames.some((f) => f.kind === "ready")).toBe(true));
  await before("antigravity-acp", reloaded);
  expect(bindUser(reloaded)).toBeUndefined();
  appendUser();
  // User fingerprints hash {role, content}, ignoring timestamp. Identical ordered
  // content is stronger than hash equality and includes the original image blocks.
  const baseline = [...pairedPrefix, user.content];
  expect(JSON.stringify(project(reloaded))).toBe(JSON.stringify(baseline));

  appendFileSync(file, checkpoint);
  const signed = (inputId: string, supersedes: string[]) =>
    signPiRecoveryPrompt(
      {
        inputId,
        text: inputId,
        recovery: { outageId: "outage", supersedes },
      },
      "offline",
    );
  const failed = signed("failed", []);
  await before("antigravity-acp", reloaded, failed);
  const failedInput = bindUser(reloaded, { ...user, content: [{ type: "text", text: failed }] });
  expect(failedInput).toMatchObject({ yaatAcpReminder: { checkpoints: 3 } });
  appendUser(failedInput);
  sessionManager.appendMessage({
    role: "assistant",
    api: "openai-responses",
    provider: "antigravity-acp",
    model: "test",
    content: [],
    stopReason: "error",
    timestamp: 2,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  });
  const recovered = signed("recovered", ["failed"]);
  reloaded.run("input", {
    source: "rpc",
    text: encodePiPairedPrompt({ ...pair, userText: recovered }, "offline"),
  });
  const retry = (await before("antigravity-acp", reloaded, recovered)) as {
    message: typeof custom;
  };
  expect(retry.message.details).toMatchObject({ yaatAcpReminder: { checkpoints: 3 } });
  appendUser(bindUser(reloaded, { ...user, content: [{ type: "text", text: recovered }] }));
  sessionManager.appendCustomMessageEntry(
    PI_PANEL_CONTEXT_TYPE,
    pair.panelContext,
    true,
    retry.message.details,
  );
  const recoveredContext = project(reloaded);
  expect(recoveredContext.slice(0, -1)).toEqual([
    ...baseline,
    [{ type: "text", text: "recovered" }],
  ]);
  const bare = [
    user.content,
    user.content,
    user.content,
    [{ type: "text", text: pair.panelContext }],
    user.content,
    [{ type: "text", text: "recovered" }],
    [{ type: "text", text: pair.panelContext }],
  ];
  expect(recoveredContext.at(-1)).not.toEqual(bare.at(-1));
  expect(project(reloaded, "openai-codex")).toEqual(bare);
  // Instructions did not change; the checkpoint bindings did.
  writeFileSync(acpSessionRegistry, binding("abcdef00-abcd-1234-1234-123456789abc"));
  expect(project(reloaded)).toEqual(bare);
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
