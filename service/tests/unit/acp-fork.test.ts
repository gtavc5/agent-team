import {
  createModels,
  InMemoryCredentialStore,
  isRetryableAssistantError,
  type Message,
} from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { registerCompaction } from "../../src/acp-provider/compaction";
import { createAntigravityProvider } from "../../src/acp-provider/provider";
import { hostAgyOauthTokenPath } from "../../src/storage/host-paths";
import { classifyNetworkFailure } from "../../src/session/network-failure";
import { PiProviderAdapter } from "../../src/session/acp/adapter";
import { stubAgy } from "../agy-stub";
import type { PiMcpBridgeOptions } from "../../src/acp-provider/mcp/bridge";
import {
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
  unlinkSync,
  statSync,
  appendFileSync,
} from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import type { SessionEntry, SessionHeader } from "@earendil-works/pi-coding-agent";
import { AntigravityRuntime } from "../../src/acp-provider/runtime";
import { AntigravityAcpConnection } from "../../src/acp-provider/acp/connection";
import { decodeSessionState } from "../../src/acp-provider/acp/session-state";
import { AcpSessionStore } from "../../src/acp-provider/acp/session-store";
import { forkOrigin } from "../../src/acp-provider/acp/fork";
import { FALLBACK_MODELS } from "../../src/acp-provider/models";
import { yaatLayout } from "../../src/storage/layout";
import snap from "../snap/agy-fork.json";
import { testDirectory } from "./helpers/temp-directory";

const parent = snap.chunk.params.sessionId;
const child = snap.fork.result.sessionId;
const cwd = snap.request.params.cwd;
const model = {
  ...FALLBACK_MODELS[0],
  id: snap.fork.result.models.currentModelId,
  reasoning: false,
};
const author = "author";
const advisor = "advisor";
const user = { role: "user" as const, content: "author question", timestamp: 1 };
const question = { role: "user" as const, content: "advisor question", timestamp: 2 };
const piTool = (name: string) => ({ name, description: name, parameters: Type.Object({}) });

interface Request {
  id: number;
  method: string;
  params: { sessionId: string; prompt?: unknown };
}
let requests: Request[];
let flags: (string | undefined)[];
let scenario: string;

// agy acp 1.5.30 session/new, isolated expired consumer credentials.
// Both invalid_grant and refused HTTPS_PROXY returned this exact frame (no data).
const authFailure = {
  jsonrpc: "2.0",
  error: { code: -32000, message: "Authentication required" },
  id: 2,
};
let call: PiMcpBridgeOptions["onCall"];
let results: unknown[];
vi.mock("../../src/acp-provider/mcp/bridge", async (original) => {
  const bridge = await original<typeof import("../../src/acp-provider/mcp/bridge")>();
  return {
    ...bridge,
    PiMcpBridge: class extends bridge.PiMcpBridge {
      constructor(options: PiMcpBridgeOptions) {
        super(options);
        call = options.onCall;
      }
    },
  };
});

// Replay through the real SDK, connection, runtime and registry. Only the native
// process is substituted; response ids and session ids follow the live calls.
vi.mock("../../src/acp-provider/acp/process", async (original) => ({
  ...(await original<typeof import("../../src/acp-provider/acp/process")>()),
  AntigravityProcess: class {
    alive = true;
    exited =
      scenario === "early exit"
        ? Promise.resolve({ code: 1, signal: null, stderrTail: "" })
        : new Promise(() => {});
    stderrTail = "";
    onStderrLine() {}
    input: ReadableStream<Uint8Array>;
    output: WritableStream<Uint8Array>;
    constructor({ env }: { env: NodeJS.ProcessEnv }) {
      flags.push(env.YAAT_READ_ONLY);
      const pipe = new TransformStream<Uint8Array, Uint8Array>();
      this.input = pipe.readable;
      const writer = pipe.writable.getWriter();
      const send = (frame: unknown) => writer.write(Buffer.from(JSON.stringify(frame) + "\n"));
      this.output = new WritableStream({
        write: async (bytes) => {
          const request = JSON.parse(Buffer.from(bytes).toString()) as Request;
          requests.push(request);
          const { id, method, params } = request;
          switch (method) {
            case "initialize": {
              const result = structuredClone(snap.init.result);
              if (scenario === "unsupported")
                Reflect.deleteProperty(result.agentCapabilities.sessionCapabilities, "fork");
              return send({ ...snap.init, result, id });
            }
            case "session/new":
              if (scenario === "authentication") return send({ ...authFailure, id });
              return send({
                ...snap.fork,
                id,
                result: { ...snap.fork.result, sessionId: flags.length === 1 ? parent : child },
              });
            case "session/cancel":
              return;
            case "session/resume":
            case "session/load":
              return send({ ...authFailure, id });
            case "session/fork":
              if (scenario === "fork auth") return send({ ...authFailure, id });
              return send({ ...(scenario === "rejected" ? snap.error : snap.fork), id });
            case "session/prompt":
              if (
                scenario === "checkpoint auth" &&
                requests.filter((r) => r.method === method).length > 1
              )
                return send({ ...authFailure, id });
              if (scenario === "tools" && results.length === 0) {
                for (const toolId of ["first", "second"]) {
                  const result = await call({ id: toolId, name: "sample", arguments: {} });
                  results.push(result);
                  if (result.isError) break;
                }
              }
              if (scenario === "prompt error" && flags.length === 2)
                return send({ ...snap.error, id });
              await send({
                ...snap.chunk,
                params: { ...snap.chunk.params, sessionId: params.sessionId },
              });
              return send({ ...snap.end, id });
            default:
              throw Error(`Unexpected method ${method}`);
          }
        },
      });
    }
    close() {
      this.alive = false;
      return Promise.resolve();
    }
  },
}));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function bindingReasons(profile: string) {
  const dir = join(profile, "debug");
  return readdirSync(dir)
    .map((file) => {
      const log = readFileSync(join(dir, file), "utf8");
      expect(log).not.toContain(user.content);
      expect(log).not.toContain(parent);
      const bindings = log
        .trim()
        .split("\n")
        .map(
          (line) =>
            JSON.parse(line) as {
              event: string;
              reason: string;
              outcome: string;
              durationMs: number;
            },
        )
        .filter(({ event }) => event === "binding");
      expect(bindings).toHaveLength(1);
      const [record] = bindings;
      expect(record.durationMs).toBeGreaterThanOrEqual(0);
      return `${record.reason}:${record.outcome}`;
    })
    .sort();
}

it("records cold ACP setup once per process, including checkpoint replacements", async () => {
  scenario = "warm";
  requests = [];
  flags = [];
  const root = testDirectory("agy-diagnostics-");
  const layout = yaatLayout(root);
  const stub = stubAgy(root);
  vi.stubEnv("PI_CODING_AGENT_DIR", layout.piHomeDir);
  vi.stubEnv("PI_ANTIGRAVITY_ACP_DEBUG", "1");
  vi.stubEnv("YAAT_AGY_BIN", stub.YAAT_AGY_BIN);
  vi.stubEnv("GEMINI_API_KEY", stub.GEMINI_API_KEY);
  const runtime = new AntigravityRuntime(undefined, "yolo", new AcpSessionStore());
  const send = (messages: Message[]) =>
    runtime.stream(model, { messages }, { sessionId: author }).stream.result();
  try {
    runtime.setSessionCwd(author, cwd);
    const answer = await send([user]);
    expect(await compact(runtime, [user, answer])).toMatchObject({
      compaction: { details: { mode: "warm" } },
    });
    await runtime.discoverModels();
    await runtime.summarizeFreshSession(model, cwd, "checkpoint", new AbortController().signal);
    const next = await send([user]);
    expect(next.stopReason, next.errorMessage).toBe("stop");
    await runtime.invalidateSession(author);
    const replacement = await send([user]);
    const messages: Message[] = [user, replacement];
    // Exercise runtime restore selection with the recorded session state, not synthetic RPC frames.
    const proto = AntigravityAcpConnection.prototype;
    const state = decodeSessionState(snap.fork.result);
    vi.spyOn(proto, "getSessionState").mockReturnValue(state);
    vi.spyOn(proto, "resumeSession")
      .mockResolvedValueOnce(state)
      .mockRejectedValueOnce(Error("unsupported"));
    vi.spyOn(proto, "loadSession").mockResolvedValueOnce(state);
    for (let i = 0; i < 2; i++) {
      await runtime.closeSession(author);
      runtime.setSessionCwd(author, cwd);
      messages.push(question);
      const reply = await send(messages);
      expect(reply.stopReason, reply.errorMessage).toBe("stop");
      messages.push(reply);
    }
    scenario = "early exit";
    await expect(runtime.discoverModels()).rejects.toThrow();
    expect(bindingReasons(layout.acpProfileDir)).toEqual([
      "checkpoint:ok",
      "discovery:error",
      "discovery:ok",
      "load:ok",
      "new:ok",
      "post-compaction:ok",
      "post-compaction:ok",
      "resume:ok",
    ]);
  } finally {
    await runtime.close();
  }
});

it("launches ACP with a native read-only guard and rebuilds bindings when write/edit tools change", async () => {
  scenario = "warm";
  requests = [];
  flags = [];
  const root = testDirectory("agy-tool-catalog-");
  const layout = yaatLayout(root);
  const stub = stubAgy(root);
  vi.stubEnv("PI_CODING_AGENT_DIR", layout.piHomeDir);
  vi.stubEnv("YAAT_READ_ONLY", undefined);
  vi.stubEnv("YAAT_AGY_BIN", stub.YAAT_AGY_BIN);
  vi.stubEnv("GEMINI_API_KEY", stub.GEMINI_API_KEY);
  const runtime = new AntigravityRuntime(undefined, "yolo", new AcpSessionStore());
  const readTools = ["bash", "web_search", "fetch_content"];
  const cases = [
    { names: readTools, launches: 1, flag: "1" },
    { names: readTools, launches: 1, flag: "1" },
    { names: [...readTools, "write"], launches: 2, flag: undefined },
    { names: [...readTools, "edit"], launches: 3, flag: undefined },
    { names: [...readTools, "write", "edit"], launches: 4, flag: undefined },
    { names: readTools, launches: 5, flag: "1" },
    { names: [], launches: 6, flag: "1" },
  ];
  const messages: Message[] = [];
  try {
    runtime.setSessionCwd(author, cwd);
    for (const { names, launches, flag } of cases) {
      messages.push({ ...user, timestamp: messages.length });
      const answer = await runtime
        .stream(model, { messages, tools: names.map(piTool) }, { sessionId: author })
        .stream.result();
      expect(answer.stopReason, answer.errorMessage).toBe("stop");
      messages.push(answer);
      expect(flags).toHaveLength(launches);
      expect(flags.at(-1)).toBe(flag);
      expect(process.env.YAAT_READ_ONLY).toBeUndefined();
      expect(requests.filter(({ method }) => method === "session/new")).toHaveLength(launches);
    }
  } finally {
    await runtime.close();
  }
});

it.each([
  "warm",
  "fork auth",
  "restore auth",
  "checkpoint auth",
  "rejected",
  "unsupported",
  "credential",
  "model",
  "cwd",
  "missing",
  "ambiguous",
  "edited",
  "unsettled",
  "writable",
  "wrong cut",
  "prompt error",
])("Aside fork: %s", async (which) => {
  scenario = which;
  requests = [];
  flags = [];
  const layout = yaatLayout(testDirectory("agy-fork-"));
  if (which === "warm" || which === "rejected") vi.stubEnv("PI_ANTIGRAVITY_ACP_DEBUG", "1");
  vi.stubEnv("PI_CODING_AGENT_DIR", layout.piHomeDir);
  vi.stubEnv("YAAT_READ_ONLY", undefined);
  mkdirSync(layout.acpConversationsDir, { recursive: true });
  mkdirSync(layout.acpProfileDir, { recursive: true });
  using db = new DatabaseSync(join(layout.acpConversationsDir, `${child}.db`));
  db.exec("CREATE TABLE steps(idx INTEGER); CREATE TABLE gen_metadata(idx INTEGER)");
  for (const step of snap.storage.steps) db.prepare("INSERT INTO steps VALUES (?)").run(step);
  for (const idx of snap.storage.gen_metadata)
    db.prepare("INSERT INTO gen_metadata VALUES (?)").run(idx);
  if (which === "wrong cut") db.exec("INSERT INTO steps VALUES (2)");
  const stub = stubAgy(layout.acpProfileDir);
  vi.stubEnv("YAAT_AGY_BIN", stub.YAAT_AGY_BIN);
  vi.stubEnv("GEMINI_API_KEY", stub.GEMINI_API_KEY);
  const store = new AcpSessionStore();
  const runtime = new AntigravityRuntime(undefined, "yolo", store);
  try {
    runtime.setSessionCwd(author, cwd);
    const answer = await runtime
      .stream(model, { messages: [user], tools: [piTool("write")] }, { sessionId: author })
      .stream.result();
    expect(answer.stopReason, answer.errorMessage).toBe("stop");
    if (which === "restore auth") {
      await runtime.closeSession(author);
      runtime.setSessionCwd(author, cwd);
      const next = await runtime
        .stream(model, { messages: [user, answer, question] }, { sessionId: author })
        .stream.result();
      expect(next.diagnostics?.[0].error?.code).toBe("auth");
      expect(requests.at(-1)?.method).toBe("session/resume");
      return;
    }
    if (which === "checkpoint auth") {
      expect(await compact(runtime, [user, answer])).toEqual({ cancel: true });
      expect(requests.filter((r) => r.method === "session/prompt")).toHaveLength(2);
      expect(flags).toHaveLength(1);
      return;
    }
    if (which !== "unsettled") runtime.settleForkAnchor(author, "leaf", answer);
    const saved = store.get(author)!;
    if (which !== "unsettled")
      expect(saved.anchors?.[0]).toMatchObject({ entryId: "leaf", messageId: "step-1" });
    if (which === "credential") saved.credentialId = "agy-cli:other";
    if (which === "model") saved.acpModelId = "other";
    if (which === "cwd") saved.cwd = "/elsewhere";
    if (which === "missing") delete saved.anchors;
    if (which === "ambiguous") saved.anchors!.push(saved.anchors![0]);
    store.save(saved);
    if (which !== "writable") vi.stubEnv("YAAT_READ_ONLY", "1");
    const header = {
      type: "session",
      version: 3,
      id: advisor,
      cwd,
      timestamp: "",
      yaatForkSourceId: author,
      yaatInheritedEndId: "label",
    } satisfies SessionHeader & Record<string, unknown>;
    const branch: SessionEntry[] = [
      { type: "message", id: "leaf", parentId: null, timestamp: "", message: answer },
      {
        type: "label",
        id: "label",
        parentId: "leaf",
        targetId: "leaf",
        label: "tag",
        timestamp: "",
      },
    ];
    runtime.setSessionCwd(
      advisor,
      cwd,
      forkOrigin({ getHeader: () => header, getBranch: () => branch }),
    );
    const send = () =>
      runtime
        .stream(
          model,
          {
            systemPrompt: "advisor instructions",
            tools: which === "writable" ? [piTool("edit")] : [],
            messages: [
              which === "edited" ? { ...user, content: "edited question" } : user,
              answer,
              question,
            ],
          },
          { sessionId: advisor },
        )
        .stream.result();
    if (which === "prompt error") {
      expect((await send()).stopReason).toBe("error");
      expect(JSON.stringify(requests.at(-1)?.params.prompt)).not.toContain("author question");
    }
    const result = await send();
    if (which === "fork auth") {
      expect(result.diagnostics?.[0].error?.code).toBe("auth");
      expect(requests.at(-1)?.method).toBe("session/fork");
      return;
    }
    expect(result.stopReason, result.errorMessage).toBe("stop");
    const forks = requests.filter((r) => r.method === "session/fork");
    expect(forks).toHaveLength(
      ["warm", "rejected", "wrong cut", "prompt error"].includes(which) ? 1 : 0,
    );
    if (forks.length) expect(forks[0].params).toMatchObject(snap.request.params);
    expect(requests.filter((r) => r.method === "session/new")).toHaveLength(
      which === "warm" ? 1 : 2,
    );
    const prompt = JSON.stringify(requests.at(-1)?.params.prompt);
    expect(prompt).toContain("advisor instructions");
    expect(prompt).toContain("advisor question");
    expect(prompt.includes(which === "edited" ? "edited question" : "author question")).toBe(
      which !== "warm",
    );
    expect(flags[0]).toBeUndefined();
    expect(flags.slice(1)).toEqual(
      Array(flags.length - 1).fill(which === "writable" ? undefined : "1"),
    );
    if (which === "warm")
      expect(bindingReasons(layout.acpProfileDir)).toEqual(["fork:ok", "new:ok"]);
    if (which === "rejected")
      expect(bindingReasons(layout.acpProfileDir)).toEqual(["fork:error", "new:ok", "new:ok"]);
    expect(store.get(advisor)?.inheritedThrough).toBe(which === "warm" ? 0 : undefined);
  } finally {
    await runtime.close();
  }
});

it.each([
  "warm",
  "switch",
  "closed switch",
  "logout",
  "malformed",
  "authentication",
  "missing CLI",
])("ACP credential boundary: %s", async (which) => {
  scenario = which === "authentication" ? which : "tools";
  requests = [];
  flags = [];
  results = [];
  const root = testDirectory("acp-account-");
  const layout = yaatLayout(root);
  const { YAAT_AGY_BIN } = stubAgy(root);
  const launches = join(root, "launches");
  if (process.platform !== "win32")
    writeFileSync(YAAT_AGY_BIN, `#!/bin/sh\necho "$*" >> "${launches}"\necho 1.5.30\n`);
  vi.stubEnv("HOME", root);
  vi.stubEnv("USERPROFILE", root);
  vi.stubEnv("PI_CODING_AGENT_DIR", layout.piHomeDir);
  vi.stubEnv("YAAT_AGY_BIN", which === "missing CLI" ? join(root, "missing") : YAAT_AGY_BIN);
  vi.stubEnv("GEMINI_API_KEY", undefined);
  const host = hostAgyOauthTokenPath();
  mkdirSync(join(root, ".gemini", "antigravity-cli"), { recursive: true });
  const token = (email: string, access: string) =>
    JSON.stringify({
      id_token_email: email,
      token: { refresh_token: "fixture", access_token: access },
    });
  writeFileSync(host, token("a@example.test", "old"));
  const { runtime, provider } = createAntigravityProvider();
  const models = createModels({ credentials: new InMemoryCredentialStore() });
  models.setProvider(provider);
  const messages: Message[] = [user];
  const send = () =>
    models.completeSimple(
      model,
      {
        messages,
        tools: [{ name: "sample", description: "Sample", parameters: Type.Object({}) }],
      },
      { sessionId: author },
    );
  const failure = (message: Awaited<ReturnType<typeof send>>, code: string) => {
    expect(message).toMatchObject({
      stopReason: "error",
      diagnostics: [{ type: "antigravity-acp:error", error: { code } }],
    });
    expect(isRetryableAssistantError(message)).toBe(false);
    expect(
      classifyNetworkFailure({
        backend: "pi",
        errorMessage: message.errorMessage,
        diagnostics: message.diagnostics,
      }),
    ).toBe("not-transient");
  };
  try {
    const first = await send();
    if (which === "authentication" || which === "missing CLI") {
      failure(first, which === "authentication" ? "auth" : "spawn");
      if (which === "authentication") {
        const diagnosis = new PiProviderAdapter().diagnose(first.errorMessage!, first.diagnostics);
        expect(diagnosis.content).toContain(authFailure.error.message);
        expect(diagnosis.content).toContain("network");
      }
      return;
    }
    expect(first.stopReason, first.errorMessage).toBe("toolUse");
    const copy = join(layout.acpGeminiDir, "antigravity-acp", "antigravity-oauth-token");
    const refreshed = token("a@example.test", "refreshed");
    writeFileSync(copy, refreshed);
    const before = statSync(copy);
    if (which === "closed switch") await runtime.closeSession(author);
    if (which.endsWith("switch")) writeFileSync(host, token("b@example.test", "new"));
    if (which === "logout") unlinkSync(host);
    if (which === "malformed") writeFileSync(host, "{");
    if (process.platform !== "win32") appendFileSync(YAAT_AGY_BIN, "# changed\n");
    const resume = async (slice: typeof first, id: string) => {
      messages.push(slice, {
        role: "toolResult",
        toolCallId: id,
        toolName: "sample",
        content: [{ type: "text", text: id }],
        isError: false,
        timestamp: 2,
      });
      if (which.endsWith("switch")) {
        expect(await compact(runtime, messages)).toEqual({ cancel: true });
        expect(await compact(runtime, messages, "overflow")).toEqual({ cancel: true });
      }
      return send();
    };
    const second = await resume(first, "first");
    if (which === "warm") {
      expect(second.stopReason, second.errorMessage).toBe("toolUse");
      const last = await resume(second, "second");
      expect(last.stopReason, last.errorMessage).toBe("stop");
      messages.push(last, question);
      expect((await send()).stopReason).toBe("stop");
      expect(results).toMatchObject(["first", "second"].map((text) => ({ content: [{ text }] })));
    } else {
      failure(second, "auth");
      expect(second.errorMessage).toContain(
        which.endsWith("switch") ? "account changed" : "Run agy login",
      );
      expect(results).toMatchObject([{ isError: true }]);
      if (which !== "closed switch") expect(runtime.getActiveAcpSessionId(author)).toBeUndefined();
      expect(requests.filter((r) => r.method === "session/prompt")).toHaveLength(1);
    }
    expect(flags).toHaveLength(1);
    expect(readFileSync(copy, "utf8")).toBe(refreshed);
    expect(statSync(copy)).toMatchObject({ ino: before.ino, mtimeMs: before.mtimeMs });
    if (process.platform !== "win32") expect(readFileSync(launches, "utf8")).toBe("--version\n");
  } finally {
    await runtime.close();
  }
});

function compact(runtime: AntigravityRuntime, messages: Message[], reason = "threshold") {
  let hook!: (event: unknown, ctx: unknown) => Promise<unknown>;
  registerCompaction(
    {
      on(name: string, handler: typeof hook) {
        if (name === "session_before_compact") hook = handler;
      },
    } as never,
    runtime,
  );
  const branchEntries = messages.map((message, index) => ({
    type: "message",
    id: String(index),
    parentId: index ? String(index - 1) : null,
    message,
  }));
  return hook(
    {
      reason,
      signal: new AbortController().signal,
      branchEntries,
      preparation: {
        firstKeptEntryId: "1",
        tokensBefore: 100,
        fileOps: { read: [], written: [], edited: [] },
      },
    },
    { model, cwd, sessionManager: { getSessionId: () => author }, ui: { notify: vi.fn() } },
  );
}
