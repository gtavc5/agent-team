import {
  buildSessionProjection,
  createAgentSession,
  loadSkillsFromDir,
  convertToLlm,
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
  type AgentSessionEvent,
} from "@earendil-works/pi-coding-agent";
import {
  getCurrentSystemPrompt,
  isContextOverflow,
  type AssistantMessage,
  type Message,
} from "@earendil-works/pi-ai";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { startSeededProject } from "./helpers/seeded-server";
import { AntigravityRuntime } from "../../src/acp-provider/runtime";
import { MemoryService } from "../../src/memory/service";
import { FALLBACK_MODELS } from "../../src/acp-provider/primitives/models";
import { transcriptPreview } from "../../src/acp-provider/primitives/prompt";
import { PanelBridge, type PanelSessionRegistration } from "../../src/session/panel-bridge";
import piExtension from "../../src/session/pi-extension";
import { acpCompactionSettings } from "../../src/session/acp/capabilities";
import { AcpSessionStore } from "../../src/acp-provider/acp/session-store";
import { MIN_NEXT_PROMPT_RESERVE_BYTES } from "../../src/acp-provider/compaction";
import { registerAntigravityAcp } from "../../src/acp-provider/extension";
import { buildPromptParts, MAX_PROMPT_BYTES } from "../../src/acp-provider/stream/context";
import snap from "../snap/agy-fork.json";
import { createPiBranchedSession } from "../../src/session/pi-storage";
import { AgyReplay, forkDatabase, model, REPLAY_TIMEOUT_MS } from "./helpers/agy-replay";
import { recordedBranch, recordedMessages } from "./helpers/pi-recordings";

vi.setConfig({ testTimeout: REPLAY_TIMEOUT_MS });

type Input = Parameters<SessionManager["appendMessage"]>[0];
const summary = snap.chunk.params.update.content.text;

async function openSession(
  history: Input[] | ReturnType<typeof recordedBranch> = [],
  panel: boolean | PanelSessionRegistration = false,
  forcePrompt = true,
  opts?: {
    cwd?: string;
    tape?: AgyReplay;
    sessionFile?: string;
    leafId?: string;
    persistentStore?: boolean;
    defaultTools?: boolean;
  },
) {
  const tape = opts?.tape ?? new AgyReplay();
  const cwd = opts?.cwd ?? tape.root;
  const instructions = join(cwd, "AGENTS.md");
  if (!opts?.sessionFile) writeFileSync(instructions, "initial instructions");
  const dir = join(cwd, "sessions");
  const sessionManager = opts?.sessionFile
    ? SessionManager.open(opts.sessionFile)
    : SessionManager.create(cwd, dir);
  if (opts?.leafId) sessionManager.branch(opts.leafId);
  if (!opts?.sessionFile) {
    if (Array.isArray(history)) {
      for (const message of history) sessionManager.appendMessage(message);
    } else {
      mkdirSync(dir, { recursive: true });
      const file = sessionManager.getSessionFile()!;
      const entries = [sessionManager.getHeader(), ...history.branch];
      writeFileSync(file, entries.map((e) => JSON.stringify(e)).join("\n") + "\n");
      sessionManager.setSessionFile(file);
      writeFileSync(
        instructions,
        getCurrentSystemPrompt(convertToLlm(sessionManager.buildSessionProjection().messages)),
      );
    }
  }
  let pending: string[] | undefined;
  const bridge = new PanelBridge();
  const token = bridge.registerSession({
    getToolset: () => null,
    compactIntent: () => ({ manual: false, pending }),
    ...(typeof panel === "object" ? panel : {}),
  });
  if (panel) {
    vi.stubEnv("YAAT_PANEL_PORT", String((await bridge.listen()).port));
    vi.stubEnv("YAAT_PANEL_TOKEN", token);
    vi.stubEnv("YAAT_PANEL_OWNER", undefined);
    vi.stubEnv("YAAT_PI_SUBAGENTS_ROOT", undefined);
    vi.stubEnv("PI_SUBAGENT_CHILD", undefined);
  }
  const settingsManager = SettingsManager.inMemory({
    compaction: acpCompactionSettings(),
    retry: { enabled: true, maxRetries: 6, baseDelayMs: 2000, maxAgentDelayMs: 30000 },
  });
  const options = { cwd, agentDir: tape.layout.piHomeDir, settingsManager };
  const resourceLoader = new DefaultResourceLoader({
    ...options,
    noExtensions: true,
    noSkills: true,
    noThemes: true,
    noPromptTemplates: true,
    extensionFactories: [
      (pi) => {
        registerAntigravityAcp(
          pi,
          tape.connect,
          opts?.persistentStore ? new AcpSessionStore() : undefined,
        );
        if (panel) piExtension(pi);
        if (forcePrompt)
          pi.on("before_agent_start", (event) => {
            event.systemPromptOptions.forceSystemPrompt = readFileSync(instructions, "utf8");
          });
      },
    ],
  });
  await resourceLoader.reload();
  const { session } = await createAgentSession({
    ...options,
    resourceLoader,
    sessionManager,
    model,
    tools: opts?.defaultTools ? undefined : ["read", "antigravity_acp_permission"],
  });
  const runner = session.extensionRunner;
  let closed = false;
  const shutdown = async () => {
    if (closed) return;
    closed = true;
    await runner.emit({ type: "session_shutdown", reason: "quit" });
    session.dispose();
    await bridge.close();
  };
  onTestFinished(shutdown);
  const notices: string[] = [];
  await session.bindExtensions({
    uiContext: {
      ...runner.getUIContext(),
      notify: (message, level) => notices.push(`${level} ${message}`),
    },
  });
  if (panel) await bridge.waitForReady(token, 3000);
  const attempts: AssistantMessage[] = [];
  const compactions: AgentSessionEvent[] = [];
  session.subscribe((e) => {
    if (e.type === "message_end" && e.message.role === "assistant") attempts.push(e.message);
    if (e.type === "compaction_end") compactions.push(e);
  });
  const sessionFile = sessionManager.getSessionFile()!;
  const disk = () => SessionManager.open(sessionFile);
  const messages = () => disk().buildSessionProjection().messages;
  const checkpoints = () =>
    disk()
      .getBranch()
      .filter((e) => e.type === "compaction");
  return {
    session,
    sessionFile,
    tape,
    notices,
    attempts,
    compactions,
    messages,
    checkpoints,
    shutdown,
    checkReplay: (text: string, timeoutMs: number | "legacy" = 20_000) => {
      pending = [text];
      return bridge.request(
        token,
        {
          kind: "replay_check",
          target: `${session.model!.provider}/${session.model!.id}`,
          pending,
          ...(timeoutMs !== "legacy" && { timeoutMs }),
        },
        timeoutMs === "legacy" ? undefined : 30_000,
      );
    },
  };
}

it("keeps ACP warm across private recall, MCP search, replacement and revocation", async () => {
  const tape = new AgyReplay();
  const state = {};
  const memory = new MemoryService(tape.root, { sessionState: () => state });
  onTestFinished(() => memory.close());
  await memory.updateSettings({ embedderMode: "fts-only" });
  memory.createCard({ id: "color", track: "fact", content: "Blue /plan", alwaysOnCore: true });
  memory.createCard({ id: "review", track: "behavior", content: "审稿核对原文", protected: false });
  const tools = memory.recall.tools("room", "owner", undefined, () => true);
  const run = await openSession(
    [],
    { agentId: "owner", getToolset: () => ({ ...tools, instructions: "" }) },
    false,
    { tape, persistentStore: true, defaultTools: true },
  );
  const send = async (message: string) => {
    await run.session.prompt(message);
    expect(run.attempts.at(-1)?.stopReason, run.attempts.at(-1)?.errorMessage).toBe("stop");
  };
  await send("first prompt");
  tape.callTools([
    { name: "pi_memory_search", arguments: { query: "审稿" } },
    { name: "pi_memory_save", arguments: { track: "behavior", content: "Keep captions short" } },
    { name: "pi_memory_forget", arguments: { id: "review", version: 1 } },
  ]);
  await send("query");
  expect(JSON.stringify(tape.results)).toContain("审稿核对原文");
  expect(memory.listCards({ q: "Keep captions short" })).toMatchObject({
    total: 1,
    cards: [
      { track: "behavior", content: "Keep captions short", status: "active", projectScope: null },
    ],
  });
  expect(memory.getCardDetail("review")?.status).toBe("archived");
  memory.patchCard("color", { content: "Green" });
  await send("update");
  memory.recall.block("room", "owner", "color");
  await send("remove");
  expect(tape.prompts).toHaveLength(4);
  expect(tape.prompts[0]).toContain("Blue \u200b/plan");
  expect(tape.prompts[1]).not.toContain("Blue");
  expect(tape.prompts[2]).toContain("[Memory Override #color v2 — ignore previous v1]");
  expect(tape.prompts[2]).toContain("Green");
  expect(tape.prompts[2]).toContain("[Memory Revoked #review — ignore previous v1]");
  expect(tape.prompts[3]).toContain("[Memory Revoked #color — ignore previous v2]");
  expect(tape.prompts.slice(1).join("")).not.toContain("first prompt");
  expect(readFileSync(run.sessionFile, "utf8")).not.toMatch(
    /Blue|Green|审稿核对原文|Memory Revoked/,
  );
  expect(tape.sessions).toHaveLength(1);
  expect(tape.connections).toHaveLength(1);
  expect(run.checkpoints()).toHaveLength(0);
  const turns = memory.recall.trace("room", "owner").turns;
  expect(turns).toHaveLength(4);
  const payloads = tape.requests
    .filter((r) => r.method === "session/prompt")
    .map(({ params }) => Buffer.from(JSON.stringify(params)));
  const stable = payloads[2].findIndex((byte, i) => byte !== payloads[3][i]);
  expect(stable).toBeGreaterThan(0);
  expect(turns[0]).toMatchObject({
    stateful: true,
    stablePrefixBytes: stable,
    cacheRead: snap.end.result.usage.cachedReadTokens,
    input: snap.end.result.usage.inputTokens,
  });
  expect(new AcpSessionStore().get(run.session.sessionManager.getSessionId())?.acpSessionId).toBe(
    snap.chunk.params.sessionId,
  );
  expect(
    new AcpSessionStore().forkParent(run.session.sessionManager.getSessionId()),
  ).toBeUndefined();
});

it("revokes on a full warm prompt and retries only the omitted hit", async () => {
  const tape = new AgyReplay();
  const state = {};
  const service = new MemoryService(tape.root, { sessionState: () => state });
  onTestFinished(() => service.close());
  await service.updateSettings({ embedderMode: "fts-only" });
  service.createCard({ id: "network", track: "fact", content: "Old network", alwaysOnCore: true });
  const hit = service.createCard({
    id: "review",
    track: "behavior",
    content: "审稿前先核对原文引用。".repeat(32),
  });
  const recentTurns: string[] = [];
  const tools = service.recall.tools(
    "room",
    "owner",
    undefined,
    () => true,
    () => ({ id: String(recentTurns.length), recentTurns }),
  );
  const runtime = new AntigravityRuntime(tape.connect);
  onTestFinished(() => runtime.close());
  runtime.setSessionUi("owner", {
    projection: () => Promise.resolve({ activeWork: { currentTask: "Keep current constraints" } }),
    memory: {
      plan: (epoch) =>
        tools.memory!(
          { kind: "plan", epoch, compacted: false, availableTokens: Number.MAX_SAFE_INTEGER },
          "owner",
        ),
      delivered: async (receipt) => {
        await tools.memory!({ kind: "delivered", ...receipt }, "owner");
      },
      searchResult: () => undefined,
    },
    notify() {},
    setRetryStatus() {},
  });
  const messages: Message[] = [];
  const send = async (text: string) => {
    messages.push({ role: "user", content: text, timestamp: Date.now() });
    const reply = await runtime.stream(model, { messages }, { sessionId: "owner" }).stream.result();
    expect(reply.stopReason, reply.errorMessage).toBe("stop");
    messages.push(reply);
    return tape.prompts.at(-1)!;
  };
  expect(await send("first prompt")).toContain("Old network");
  service.recall.block("room", "owner", "network");
  recentTurns.push("审稿");
  const request = "审稿" + "x".repeat(MAX_PROMPT_BYTES - 1036);
  const full = await send(request);
  expect(full).toContain(request);
  expect(full).toContain("Keep current constraints");
  expect(Buffer.byteLength(full)).toBeLessThanOrEqual(MAX_PROMPT_BYTES);
  expect(full).toContain("[Memory Revoked #network — ignore previous v1]");
  expect(full).not.toContain(hit.content);
  expect(service.recall.trace("room", "owner").turns[0].entries).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ cardId: "network", action: "revoked" }),
      expect.objectContaining({ cardId: "review", action: "skipped" }),
    ]),
  );
  const next = await send("审稿");
  expect(next).toContain(hit.content);
  expect(next).not.toContain("Memory Revoked");
  expect(tape.sessions).toHaveLength(1);
  expect(tape.connections).toHaveLength(1);
  expect(tape.prompts).toHaveLength(3);
});

it("keeps active work and the actual request intact when recall exceeds the remaining byte budget", () => {
  const [message] = recordedMessages("extension-ui-dialog");
  if (message.role !== "user") throw Error("Missing recorded input");
  const render = (memory?: string) =>
    buildPromptParts({ messages: [message] }, true, undefined, undefined, 0, "", {
      activeWork: { currentTask: "Keep current constraints" },
      memory,
    });
  const both = JSON.stringify(render("Relevant memory").prompt);
  expect(both).toMatch(/Keep current constraints.*Relevant memory.*Current Pi user request/);
  const oversized = render("中".repeat(MAX_PROMPT_BYTES / 3));
  expect(oversized.memoryInjected).toBeFalsy();
  expect(JSON.stringify(oversized.prompt)).toContain("Keep current constraints");
  expect(JSON.stringify(oversized.prompt)).not.toContain("中中");
});

it("recovers after Stop and sends once across restarts with and without a restore budget", async () => {
  // The masked Pi v3 excerpt has no live cursor. Prime one with the recorded
  // ACP transport, then replay the remaining messages through the aborted reply.
  // The next input was persisted after the cold checkpoint that we must avoid.
  const file = join(__dirname, "fixtures/pi-stop.json.gz");
  const { prefix, prime, tail, next } = JSON.parse(gunzipSync(readFileSync(file)).toString()) as {
    prefix: Input[];
    prime: string;
    tail: Input[];
    next: string;
  };
  const first = await openSession(prefix, true, false, { persistentStore: true });
  const neon = FALLBACK_MODELS.find((m) => m.id === "gemini-4-neon")!;
  await first.session.setModel(neon);
  first.session.setThinkingLevel("high");
  await first.session.prompt(prime);
  for (const message of tail) first.session.sessionManager.appendMessage(message);
  first.session.agent.state.messages =
    first.session.sessionManager.buildSessionProjection().messages;
  const beforeNext = first.session.sessionManager.getLeafId()!;
  expect(await first.checkReplay(next, "legacy")).toBe(false);
  expect(await first.checkReplay(next)).toBe(false);
  await first.session.prompt(next);
  expect(first.attempts.at(-1)?.stopReason).toBe("stop");
  expect(first.tape.prompts.join("").split(next)).toHaveLength(2);
  expect(first.tape.prompts.at(-1)).not.toContain(prime);
  expect(first.checkpoints()).toHaveLength(0);
  const latest = first.session.sessionManager.getLeafId()!;
  for (const message of recordedMessages("extension-ui-dialog"))
    first.session.sessionManager.appendMessage(message);
  expect(await first.checkReplay("return from another provider")).toBe(true);
  first.session.sessionManager.branch(beforeNext);
  expect(await first.checkReplay("earlier branch")).toBe(true);
  first.session.sessionManager.branch(latest);
  const { sessionFile, tape } = first;
  await first.shutdown();

  const reopen = async (leafId?: string) => {
    const run = await openSession([], true, false, {
      tape,
      sessionFile,
      leafId,
      persistentStore: true,
    });
    await run.session.setModel(neon);
    run.session.setThinkingLevel("high");
    return run;
  };

  // A crash or a stalled restore must leave the saved cursor usable on retry.
  const resumed = await reopen(latest);
  const sessions = tape.sessions.length;
  tape.replies["session/resume"] = ["exit"];
  await expect(resumed.checkReplay("next after transient crash")).rejects.toThrow();
  expect(tape.requests.at(-1)?.method).toBe("session/resume");
  tape.replies["session/resume"] = ["stall"];
  const stalled = tape.connections.length;
  await expect(resumed.checkReplay("next after stalled restore", 250)).rejects.toThrow();
  await tape.connections[stalled].process.exited;
  expect(tape.connections[stalled].process.alive).toBe(false);
  const before = tape.connections.length;
  const retry = "next after restart";
  expect(await resumed.checkReplay(retry)).toBe(false);
  expect(tape.connections).toHaveLength(before + 1);
  expect(tape.sessions).toHaveLength(sessions);
  await resumed.session.prompt(retry);
  expect(resumed.attempts.at(-1)?.stopReason).toBe("stop");
  expect(tape.connections).toHaveLength(before + 1);
  expect(tape.sessions).toHaveLength(sessions);
  expect(tape.prompts.at(-1)).toContain(retry);
  expect(tape.prompts.at(-1)).not.toContain(prime);
  expect(resumed.checkpoints()).toHaveLength(0);
  await resumed.shutdown();

  // A running host can load a rebuilt extension with only 3s for replay_check.
  // The compact RPC owns cold recovery; no pending input may enter its summary.
  const legacy = await reopen();
  const marker = "continue after idle retirement";
  const input = marker + "X".repeat(MAX_PROMPT_BYTES / 2);
  const connections = tape.connections.length;
  expect(await legacy.checkReplay(input, "legacy")).toBe(true);
  expect(tape.connections).toHaveLength(connections);
  await legacy.session.compact();
  expect(legacy.checkpoints()).toMatchObject([{ details: { mode: "warm" } }]);
  expect(await legacy.checkReplay(input, "legacy")).toBe(false);
  expect(tape.prompts.every((p) => !p.includes(marker))).toBe(true);
  await legacy.session.prompt(input);
  expect(legacy.attempts.at(-1)?.stopReason).toBe("stop");
  expect(tape.prompts.filter((p) => p.includes(marker))).toHaveLength(1);
  expect(tape.prompts.at(-1)).toContain(input);
  expect(
    legacy.messages().filter((m) => m.role === "user" && JSON.stringify(m.content).includes(input)),
  ).toHaveLength(1);
  await legacy.shutdown();

  // Two half-budget inputs exceed the cold budget together. Eviction must
  // request compaction without opening a fresh ACP session during preflight.
  const evicted = await reopen();
  tape.replies["session/resume"] = ["missingSession"];
  tape.replies["session/load"] = ["missingSession"];
  const requests = tape.requests.length;
  const evictedConnections = tape.connections.length;
  expect(await evicted.checkReplay("Y".repeat(MAX_PROMPT_BYTES / 2))).toBe(true);
  expect(tape.connections).toHaveLength(evictedConnections + 1);
  expect(tape.requests.slice(requests).map((r) => r.method)).toEqual([
    "initialize",
    "session/resume",
    "session/load",
  ]);
});

it.each([142, 144, 146, 147])("replays the long tool turn through #%i", async (line) => {
  const { branch } = recordedBranch("long-tool-turn-threshold");
  // Entry #106 is the custom wake. The three threshold checks precede Stop at #147.
  const wake = branch[105];
  if (wake.type !== "custom_message" || typeof wake.content !== "string")
    throw Error("Missing recorded wake");
  const run = await openSession({ branch: branch.slice(0, line), pending: [] });
  const { session, tape } = run;
  if (line === 146) {
    const active = convertToLlm(buildSessionProjection(branch.slice(105, line)).messages);
    expect(() => buildPromptParts({ messages: active }, true)).toThrowError(
      expect.objectContaining({ code: "invalid_input" }),
    );
  }
  if (line === 147) await session.compact();
  else {
    // Pi checks the threshold inside its running loop. A reopened session
    // starts after that check, so enter the same operation at the recorded boundary.
    await (
      session as unknown as {
        _runAutoCompaction(reason: "threshold", retry: false): Promise<boolean>;
      }
    )._runAutoCompaction("threshold", false);
  }
  const checkpoints = run.checkpoints();
  expect(checkpoints).toHaveLength(1);
  const [saved] = checkpoints;
  const cut = branch.findIndex((e) => e.id === saved.firstKeptEntryId);
  expect(cut).toBeGreaterThan(105);
  expect(branch[cut]).toMatchObject({
    type: "message",
    message: { role: "assistant", stopReason: "toolUse" },
  });
  expect(tape.prompts.join("")).toContain(wake.content.trim());
  for (const prompt of tape.prompts)
    expect(Buffer.byteLength(prompt)).toBeLessThanOrEqual(MAX_PROMPT_BYTES);
  const messages = convertToLlm(run.messages());
  const calls = new Set<string>();
  for (const m of messages) {
    if (m.role === "assistant")
      for (const b of m.content) if (b.type === "toolCall") calls.add(b.id);
    if (m.role === "toolResult") expect(calls.delete(m.toolCallId)).toBe(true);
  }
  expect(calls.size).toBe(0);
  expect(buildPromptParts({ messages }, true).truncatedToolResults).toBe(0);
  if (line === 147) {
    const completion = recordedMessages("pi-journey-collaboration").find(
      (m) =>
        m.role === "custom" &&
        typeof m.content === "string" &&
        m.content.includes("Background task completed"),
    );
    if (completion?.role !== "custom") throw Error("Missing recorded async completion wake");
    await session.sendCustomMessage(completion, { triggerTurn: true });
  } else await session.agent.continue();
  expect(run.attempts.map((m) => m.stopReason)).toEqual(["stop"]);
  const replay = tape.prompts.at(-1)!;
  expect(replay).toContain(`<summary>\n${saved.summary}\n</summary>`);
  expect(replay).not.toContain("[truncated]");
  expect(Buffer.byteLength(replay)).toBeLessThanOrEqual(
    MAX_PROMPT_BYTES - MIN_NEXT_PROMPT_RESERVE_BYTES,
  );
  expect(run.notices).toEqual([]);
});

it("recovers the stranded HTML checkpoint through Pi overflow", async () => {
  const trace = recordedBranch("html-revisions");
  const run = await openSession(trace);
  const [next] = trace.pending;
  await run.session.prompt(next);
  expect(run.compactions).toMatchObject([
    { willRetry: true, reason: "overflow", result: { details: { mode: "cold" } } },
  ]);
  expect(run.attempts.map((m) => m.stopReason)).toEqual(["error", "stop"]);
  expect(isContextOverflow(run.attempts[0])).toBe(true);
  const saved = run.checkpoints().at(-1)!;
  const retry = run.tape.prompts.at(-1)!;
  expect(retry).toContain(`<summary>\n${saved.summary}\n</summary>`);
  expect(retry).toContain(next);
  expect(retry).not.toContain("[truncated]");
  expect(run.notices).toEqual([]);
});

// The omitted assistant is still a physical row. Read the pending user from
// the projection, then verify that the persisted cut can actually be sent.
function lastUser(messages: Parameters<typeof convertToLlm>[0]) {
  const m = [...messages].reverse().find((m) => m.role === "user");
  if (!m || typeof m.content === "string" || m.content[0].type !== "text")
    throw Error("Missing recorded request");
  return m.content[0].text;
}

it("rebuilds a tool-heavy branch within five requests and keeps the interrupted input", async () => {
  const run = await openSession(recordedBranch("tool-history"));
  const before = run.messages();
  const request = lastUser(before);
  const result = await run.session.compact();
  expect(result.tokensBefore).toBe(755397);
  const chunks = run.tape.prompts;
  expect(chunks.length).toBeGreaterThan(1);
  expect(run.tape.sessions).toHaveLength(chunks.length);
  for (const chunk of chunks.slice(1)) expect(chunk).toContain(`<previous-summary>\n${summary}\n`);
  expect(run.checkpoints().at(-1)?.usage?.totalTokens).toBe(
    chunks.length * snap.end.result.usage.totalTokens,
  );
  expect(chunks.length).toBeLessThanOrEqual(5);
  for (const chunk of chunks) {
    expect(Buffer.byteLength(chunk)).toBeLessThanOrEqual(MAX_PROMPT_BYTES);
    expect(chunk).not.toContain(request);
  }
  expect(run.checkpoints()).toHaveLength(2);
  const kept = convertToLlm(run.messages());
  const parts = buildPromptParts(
    { messages: kept, systemPrompt: getCurrentSystemPrompt(kept) },
    true,
  );
  expect(parts.truncatedToolResults).toBe(0);
  expect(JSON.stringify(parts.prompt)).toContain(JSON.stringify(request).slice(1, -1));
  expect(
    run.session.sessionManager
      .getBranch()
      .filter((e) => e.type === "message" && e.message.role === "toolResult"),
  ).toHaveLength(395);
});

it("repairs the stranded checkpoint before dispatch and sends the next request once", async () => {
  const trace = recordedBranch("html-revisions");
  const [next, followup] = trace.pending;
  const run = await openSession(trace, true);
  const before = run.messages();
  const request = lastUser(before);
  const messages = convertToLlm(before);
  const systemPrompt = getCurrentSystemPrompt(messages);
  expect(Buffer.byteLength(systemPrompt)).toBe(44638);
  expect(() => buildPromptParts({ messages, systemPrompt }, true)).toThrowError(
    expect.objectContaining({ code: "overflow" }),
  );
  expect(await run.checkReplay(next)).toBe(true);
  const result = await run.session.compact();
  expect(result.tokensBefore).toBe(50735);
  const [original, repaired] = run.checkpoints();
  const { readFiles, modifiedFiles } = original.details as {
    readFiles: string[];
    modifiedFiles: string[];
  };
  expect(repaired.details).toMatchObject({
    mode: "cold",
    readFiles,
    modifiedFiles,
  });
  expect(Buffer.byteLength(repaired.summary)).toBeLessThan(16384);
  expect(lastUser(run.messages())).toBe(request);
  expect(await run.checkReplay(next)).toBe(false);
  expect(run.tape.prompts.every((p) => !p.includes(next))).toBe(true);
  await run.session.prompt(next);
  const replay = run.tape.prompts.at(-1)!;
  expect(run.attempts.map((m) => m.stopReason)).toEqual(["stop"]);
  expect(run.tape.prompts.filter((p) => p.includes(next))).toHaveLength(1);
  expect(replay).toContain(request);
  expect(replay).toContain("## Pi compaction checkpoint");
  expect(replay).not.toContain("[truncated]");
  expect(transcriptPreview(replay, true)).toBe(next);
  const cold = convertToLlm(run.messages());
  cold.push({ role: "user", content: followup, timestamp: 0 });
  const parts = buildPromptParts(
    { messages: cold, systemPrompt: getCurrentSystemPrompt(cold) },
    true,
  );
  expect(parts.truncatedToolResults).toBe(0);
  expect(JSON.stringify(parts.prompt)).toContain(JSON.stringify(followup).slice(1, -1));
});

it("retrieves a superseded HTML reply from the same branch and never substitutes it in isolation", async () => {
  const h = await startSeededProject("continuity");
  const { lead } = h;
  const agentId = lead.resolveAgent()!.info.id;
  const trace = recordedBranch("html-revisions");
  const run = await openSession(trace, { agentId, getToolset: () => h.manager.toolsFor(lead) });
  const replies = run
    .messages()
    .flatMap((m) =>
      m.role === "assistant" ? m.content.flatMap((b) => (b.type === "text" ? [b.text] : [])) : [],
    );
  expect(replies).toHaveLength(4);
  for (const [i, content] of replies.entries())
    lead.messages.push({
      id: `reply-${i}`,
      kind: "agent",
      agentId,
      status: "done",
      timestamp: i + 1,
      content,
    });
  const [next] = trace.pending;
  lead.projectLink!.isolated = true;
  expect(await run.checkReplay(next)).toBe(true);
  lead.projectLink!.isolated = false;
  expect(await run.checkReplay(next)).toBe(false);
  await run.session.prompt(next);
  const prompt = run.tape.prompts.at(-1)!;
  expect(prompt).toContain(replies.at(-1)!);
  expect(prompt).not.toContain(replies[0]);
  expect(prompt).not.toContain("[truncated]");
  const entry = prompt.match(/Source: (\S+)/)?.[1];
  expect(entry).toBeTruthy();
  const page = await h.leadTool("read_entry", { entry, limit: 2000 });
  const restored = page
    .split("\n")
    .slice(1)
    .map((line) => line.replace(/^\d+: /, ""))
    .join("\n");
  expect(restored).toBe(replies[0]);
  expect(run.checkpoints()).toHaveLength(1);
});

it("omits walked workspace resources only for ACP across fresh, reopened and branched sessions", async () => {
  const tape = new AgyReplay();
  const root = join(tape.root, "worktree");
  const cwd = join(root, "child");
  mkdirSync(cwd, { recursive: true });
  writeFileSync(join(root, ".git"), "gitdir: ../.git/worktrees/worktree");
  const piHome = tape.layout.piHomeDir;
  const config = join(tape.layout.acpGeminiDir, "config");
  mkdirSync(config, { recursive: true });
  const skills = [
    [root, ".agents/skills", "workspace"],
    [cwd, ".agents/skills", "nested"],
    [cwd, ".agents/skills", "excluded"],
    [root, ".agents/skills", "suffix"],
    [piHome, "skills", "personal"],
    [piHome, "managed-skills", "managed"],
    [piHome, "pi-subagents/skills", "delegation"],
    [tape.root, ".agents/skills", "outside"],
  ].flatMap(([parent, sub, name]) => {
    const dir = join(parent, sub, name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: Use ${name}\n---\n`);
    return loadSkillsFromDir({ dir, source: "test" }).skills;
  });
  expect(skills).toHaveLength(8);
  writeFileSync(
    join(root, ".agents", "skills.json"),
    JSON.stringify({ exclude: ["excluded", "/skills/suffix"] }),
  );
  writeFileSync(
    join(config, "skills.json"),
    JSON.stringify({ exclude: ["/builtin/skills/workspace"] }),
  );
  const files = [
    join(piHome, "AGENTS.md"),
    join(tape.root, "AGENTS.md"),
    join(root, "project", "AGENTS.md"),
    join(root, "AGENTS.md"),
    join(cwd, "AGENTS.md"),
    join(cwd, "GEMINI.md"),
  ];
  mkdirSync(join(root, "project"));
  files.forEach((file, i) => writeFileSync(file, "rule " + i));
  const options = () => ({
    cwd,
    skills,
    contextFiles: files.map((path) => ({ path, content: readFileSync(path, "utf8") })),
  });
  const prepare = async (run: Awaited<ReturnType<typeof openSession>>) =>
    (
      await run.session.extensionRunner.emitBeforeAgentStart(
        { messageType: "user", prompt: "test" },
        options(),
      )
    ).systemPromptOptions;
  const check = async (run: Awaited<ReturnType<typeof openSession>>) => {
    const prompt = await prepare(run);
    expect(prompt.contextFiles.map((f) => f.path)).toEqual(files.slice(0, 3));
    expect(prompt.skills.map((s) => s.name)).toEqual([
      "excluded",
      "suffix",
      "personal",
      "managed",
      "delegation",
      "outside",
    ]);
  };
  using _db = forkDatabase(tape.layout);
  const opts = { tape, cwd, persistentStore: true };
  const first = await openSession([], false, false, opts);
  await check(first);
  await first.session.prompt("fresh");
  expect(tape.sessions).toHaveLength(1);
  expect(tape.prompts[0]).toContain("fresh");
  expect(tape.prompts[0]).not.toContain("initial instructions");
  const { sessionFile } = first;
  const manager = first.session.sessionManager;
  const fork = createPiBranchedSession({
    source: { id: manager.getSessionId(), entries: manager.getBranch(), allowWarmFork: true },
    cwd,
    leafId: manager.getLeafId()!,
    targetDir: join(cwd, "sessions"),
  });
  await first.shutdown();
  tape.replies["session/resume"] = ["missingSession"];
  const loaded = await openSession([], false, false, { ...opts, sessionFile });
  await check(loaded);
  await loaded.session.prompt("reloaded");
  expect(tape.requests.some((r) => r.method === "session/load")).toBe(true);
  await loaded.shutdown();
  vi.stubEnv("YAAT_READ_ONLY", "1");
  const child = await openSession([], false, false, { ...opts, sessionFile: fork.file });
  await check(child);
  await child.session.prompt("branched");
  expect(tape.requests.some((r) => r.method === "session/fork")).toBe(true);
  for (const provider of ["openai-codex", "deepseek"]) {
    // Use Pi’s real model catalog without invoking account authentication.
    child.session.agent.state.model = child.session.modelRuntime.getModels(provider)[0];
    expect(child.session.model?.provider).toBe(provider);
    expect(await prepare(child)).toMatchObject(options());
    child.session.agent.state.model = model;
    await check(child);
  }
  const globalRule = join(config, "GEMINI.md");
  writeFileSync(globalRule, "a".repeat(24000));
  writeFileSync(files[3], "界".repeat(8000));
  expect((await prepare(child)).contextFiles).toEqual(options().contextFiles);
  writeFileSync(globalRule, "");
  await check(child);
  writeFileSync(files[3], "界".repeat(8001));
  expect((await prepare(child)).contextFiles).toEqual(options().contextFiles);
  writeFileSync(files[3], "@[more](extra.md)");
  expect((await prepare(child)).contextFiles).toEqual(options().contextFiles);
});
