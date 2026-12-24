import { once } from "node:events";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createServer, type AddressInfo } from "node:net";
import { PanelSocket, type ToHost } from "../../src/session/panel-socket";
import {
  convertToLlm,
  createToolSearchExtension,
  SessionManager,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { piFrames } from "../snap/pi-wire";
import {
  isRetryableAssistantError,
  type AssistantMessage,
  type UserMessage,
} from "@earendil-works/pi-ai";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";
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
  standaloneToolset,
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
  child?: "env" | "header",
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
    YAAT_PANEL_KEY: "test",
    YAAT_PANEL_TOKEN: "offline",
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
  if (!child)
    await vi.waitFor(() =>
      expect(frames[0]).toEqual({ kind: "auth", key: "test", token: "offline" }),
    );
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
it("uses low for Pi summaries without taking over ACP or losing prior files", async () => {
  const { run, ctx } = await fixture();
  const signal = new AbortController().signal;
  const notify = vi.fn();
  const levels: (string | undefined)[] = [];
  const modelRegistry = {
    streamSimple(_model: unknown, _context: unknown, options: { reasoning?: string }) {
      levels.push(options.reasoning);
      return {
        result: () => ({
          stopReason: "stop",
          content: [{ type: "text", text: "summary" }],
          usage: { totalTokens: 17 },
        }),
      };
    },
  };
  const summarize = (reason: string, model: object, previous?: { summary: string }) =>
    run(
      "session_before_compact",
      {
        reason,
        signal,
        branchEntries: previous ? [{ ...previous, type: "compaction", fromHook: true }] : [],
        preparation: {
          firstKeptEntryId: "tail",
          tokensBefore: 4000,
          messagesToSummarize: [{ role: "user", content: "Keep the decision", timestamp: 1 }],
          previousSummary: previous?.summary,
          fileOps: {
            read: new Set(previous ? [] : ["README.md"]),
            edited: new Set(),
            written: new Set(),
          },
        },
      },
      { ...ctx, model, modelRegistry, ui: { notify } },
    );
  expect(await summarize("manual", { provider: ACP, reasoning: true })).toBeUndefined();
  const first = (await summarize("manual", {
    reasoning: true,
    contextWindow: 131_072,
    maxTokens: 131_072,
  })) as {
    compaction: { summary: string };
  };
  expect(first.compaction).toMatchObject({
    firstKeptEntryId: "tail",
    usage: { totalTokens: 17 },
  });
  const next = await summarize("threshold", { reasoning: true }, first.compaction);
  expect(next).toMatchObject({ compaction: { details: { readFiles: ["README.md"] } } });
  await summarize("overflow", {
    reasoning: true,
    thinkingLevelMap: { low: null, minimal: null },
  });
  await summarize("manual", { reasoning: false });
  expect(levels).toEqual(["low", "low", "medium", undefined]);
  expect(notify).not.toHaveBeenCalled();

  modelRegistry.streamSimple = () => {
    throw new Error("offline");
  };
  expect(await summarize("manual", { reasoning: true })).toEqual({ cancel: true });
  expect(notify).toHaveBeenCalledWith(expect.stringContaining("offline"), "error");
});

it.each(["complete", "abort", "error"] as const)(
  "handles oversized rolling Pi summaries through %s",
  async (outcome) => {
    const { run, ctx } = await fixture();
    const controller = new AbortController();
    const notify = vi.fn();
    const calls: { payload: string; summary: string; tokens: number }[] = [];
    const prefix = "Current turn prefix";
    const history = ["<segment-a>", "<segment-b>", "<segment-c>"];
    const usage = {
      input: 11,
      output: 2,
      cacheRead: 3,
      cacheWrite: 0,
      totalTokens: 16,
      reasoning: 1,
      cost: { input: 1, output: 2, cacheRead: 3, cacheWrite: 0, total: 6 },
    };
    const model = { contextWindow: 7000, maxTokens: 1000, reasoning: true };
    const modelRegistry = {
      streamSimple(
        _model: unknown,
        context: { messages: UserMessage[] },
        options: { reasoning?: string; maxTokens?: number },
      ) {
        expect(options.reasoning).toBe("low");
        const message = context.messages.at(-1)!;
        const payload =
          typeof message.content === "string"
            ? message.content
            : message.content
                .flatMap((block) => (block.type === "text" ? [block.text] : []))
                .join("");
        const summary = `[checkpoint-${calls.length + 1}]`;
        // The fixture model counts one token per three UTF-8 bytes, including its system prompt.
        const input = Math.ceil(Buffer.byteLength(JSON.stringify(context)) / 3);
        calls.push({ payload, summary, tokens: input + (options.maxTokens ?? model.maxTokens) });
        if (calls.length === 2 && outcome === "abort") controller.abort();
        return {
          result: () =>
            calls.length === 2 && outcome === "error"
              ? { stopReason: "error", errorMessage: "invalid request", content: [], usage }
              : {
                  stopReason: "stop",
                  content: [{ type: "text", text: summary }],
                  usage,
                },
        };
      },
    };
    const checkpoint = "Earlier checkpoint";
    const user = (content: string) => ({ role: "user", content, timestamp: 1 });
    const result = await run(
      "session_before_compact",
      {
        customInstructions: "Keep the decisions",
        signal: controller.signal,
        branchEntries: [
          {
            type: "compaction",
            summary: checkpoint,
            fromHook: true,
            details: { readFiles: ["README.md"] },
          },
        ],
        preparation: {
          firstKeptEntryId: "tail",
          tokensBefore: 8300,
          messagesToSummarize: history.map((name) => user(name + "诊断".repeat(1700))),
          previousSummary: checkpoint,
          fileOps: { read: new Set(), edited: new Set(["file.ts"]), written: new Set() },
          isSplitTurn: true,
          turnPrefixMessages: [user(prefix)],
        },
      },
      { ...ctx, model, modelRegistry, ui: { notify } },
    );
    const chunks = calls.filter(({ payload }) => history.some((id) => payload.includes(id)));
    expect(chunks.length).toBeGreaterThan(1);
    for (const [i, { payload }] of chunks.entries()) {
      expect(payload).toContain(i === 0 ? checkpoint : chunks[i - 1].summary);
    }
    for (const call of calls) {
      expect(call.tokens).toBeLessThanOrEqual(model.contextWindow);
      expect(call.payload).toContain("Keep the decisions");
    }
    if (outcome !== "complete") {
      expect(result).toEqual({ cancel: true });
      expect(calls).toHaveLength(2);
      if (outcome === "abort") expect(notify).not.toHaveBeenCalled();
      else expect(notify).toHaveBeenCalledWith(expect.stringContaining("invalid request"), "error");
      return;
    }
    expect(chunks.flatMap(({ payload }) => payload.match(/<segment-[abc]>/g) ?? [])).toEqual(
      history,
    );
    const turnPrefix = calls.find(({ payload }) => payload.includes(prefix));
    expect(turnPrefix).toBeDefined();
    for (const { summary } of [chunks.at(-1)!, turnPrefix!]) {
      expect(result).toMatchObject({
        compaction: { summary: expect.stringContaining(summary) as unknown },
      });
    }
    const n = calls.length;
    expect(result).toMatchObject({
      compaction: {
        firstKeptEntryId: "tail",
        tokensBefore: 8300,
        details: { readFiles: ["README.md"], modifiedFiles: ["file.ts"] },
        usage: {
          input: usage.input * n,
          output: usage.output * n,
          cacheRead: usage.cacheRead * n,
          cacheWrite: usage.cacheWrite * n,
          totalTokens: usage.totalTokens * n,
          reasoning: usage.reasoning * n,
          cost: {
            input: usage.cost.input * n,
            output: usage.cost.output * n,
            cacheRead: usage.cost.cacheRead * n,
            cacheWrite: usage.cost.cacheWrite * n,
            total: usage.cost.total * n,
          },
        },
      },
    });
  },
);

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
  h.send(panelToolset(2, standaloneToolset()));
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
it.each(["env", "header"] as const)("never connects from a child marked by %s", async (child) => {
  const connect = vi.spyOn(PanelSocket, "connect");
  try {
    await fixture(child);
    expect(connect).not.toHaveBeenCalled();
  } finally {
    connect.mockRestore();
  }
});
it("starts a real branched Pi session: header has no parentSession, verifies, auths and readies", async () => {
  const dir = testDirectory("yaat-pi-branched-");
  const sourceFile = join(dir, "source.jsonl");
  const entry = (id: string, parentId: string | null, role: string, text: string) => ({
    type: "message",
    id,
    parentId,
    timestamp: "2026-01-01T00:00:00.000Z",
    message: { role, content: [{ type: "text", text }] },
  });
  writeFileSync(
    sourceFile,
    [
      {
        type: "session",
        version: 3,
        id: "source-session",
        timestamp: "2026-01-01T00:00:00.000Z",
        cwd: dir,
      },
      entry("u1", null, "user", "question"),
      entry("a1", "u1", "assistant", "answer"),
    ]
      .map((record) => JSON.stringify(record))
      .join("\n") + "\n",
  );
  const branched = createPiBranchedSession({
    source: { file: sourceFile, id: "source-session" },
    cwd: dir,
    leafId: "a1",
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
    yaatInheritedEndId: "a1",
  });
  expect(header).not.toHaveProperty("parentSession");
  expect(verifiesPiSession(branched.file, branched.id)).toBe(true);
  // Open the branched file through Pi's real SessionManager rather than a
  // stub header: it must expose the inherited history, and its real
  // getHeader() (no parentSession child marker) must let the extension
  // connect/auth and complete ready on the toolset frame.
  const session = SessionManager.open(branched.file);
  expect(session.getSessionId()).toBe(branched.id);
  expect(session.getHeader()).toMatchObject({
    id: branched.id,
    yaatInheritedEndId: "a1",
  });
  expect(session.getHeader()).not.toHaveProperty("parentSession");
  const inherited = session.buildSessionContext().messages;
  expect(inherited).toHaveLength(2);
  expect(inherited[0]).toMatchObject({
    role: "user",
    content: [{ type: "text", text: "question" }],
  });
  expect(inherited[1]).toMatchObject({
    role: "assistant",
    content: [{ type: "text", text: "answer" }],
  });
  const h = await fixture(undefined, undefined, undefined, [], session);
  expect(h.frames[0]).toEqual({ kind: "auth", key: "test", token: "offline" });
  h.send(panelToolset(1, tools("branched")));
  await vi.waitFor(() => expect(h.frames.some((frame) => frame.kind === "ready")).toBe(true));
  // Round-trip through the real manager: appending a new message must
  // preserve the fork header (including yaatInheritedEndId) on disk.
  session.appendMessage({
    role: "user",
    content: [{ type: "text", text: "follow-up" }],
    timestamp: 2,
  });
  const diskHeader = JSON.parse(readFileSync(branched.file, "utf8").split("\n")[0]) as Record<
    string,
    unknown
  >;
  expect(diskHeader).toMatchObject({ id: branched.id, yaatInheritedEndId: "a1" });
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
it("ignores Pi rate-limit evidence for ACP even when ACP boundary steering is enabled", async () => {
  vi.stubEnv("YAAT_PI_ACP_BOUNDARY_STEER", "1");
  const h = await fixture();
  h.run("after_provider_response", { status: 429, headers: { "retry-after": "60" } });
  expect(
    h.run("message_end", {
      message: {
        role: "assistant",
        provider: "antigravity-acp",
        stopReason: "error",
        errorMessage: "429 too many requests",
      },
    }),
  ).toBeUndefined();
});

it("carries an exact Ultra allowance reset, not a per-minute hint", async () => {
  const h = await fixture();
  const model = { provider: "google-ai-ultra", id: "gemini-4-neon", api: "google-interactions" };
  const at = 1_800_000_000;
  vi.spyOn(Date, "now").mockReturnValue(at * 1000);
  const fail = (errorMessage: string, id = model.id) =>
    h.run("message_end", {
      message: { ...model, model: id, role: "assistant", stopReason: "error", errorMessage },
    });
  const http429 = (seconds: number) =>
    h.run(
      "after_provider_response",
      { status: 429, headers: { "retry-after": String(seconds) } },
      { model },
    );
  const allowance =
    "429 You've reached your monthly Google AI Ultra allowance in third-party apps. Resets in 2h 2m. Learn more: https://ai.dev/connect";
  http429(7301);
  expect(fail(allowance)).toMatchObject({ message: { yaatLimitReset: at + 7301 } });
  expect(fail(allowance)).toBeUndefined();
  http429(7301);
  expect(fail(allowance, "gemini-4-carbon")).toBeUndefined();
  http429(30);
  expect(fail("429 Rate limit exceeded (requests per minute)")).toBeUndefined();
});

it("distinguishes subsecond reset evidence from a queue-only 429", async () => {
  const h = await fixture();
  const failure = piFrames("messages/retry-failed").find(
    (f) => f.type === "message_end" && f.message?.stopReason === "error",
  )!;
  const message = { ...failure.message, errorMessage: "429 usage_limit_reached: model_cooldown" };
  const now = Date.now();
  vi.setSystemTime(now);
  try {
    h.run("after_provider_response", {
      status: 429,
      headers: { "retry-after-ms": "250", "retry-after": "1" },
    });
    expect(h.run("message_end", { message })).toMatchObject({
      message: { yaatLimitReset: now / 1000 + 0.25 },
    });
    h.run("after_provider_response", { status: 429, headers: {} });
    expect(h.run("message_end", failure)).toMatchObject({ message: { yaatRateLimited: true } });
    expect(h.run("message_end", failure)).toBeUndefined();
  } finally {
    vi.useRealTimers();
  }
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
