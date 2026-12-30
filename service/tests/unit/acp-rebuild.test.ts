import {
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
} from "@earendil-works/pi-ai";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { setupProjects } from "./projectHarness";
import { FALLBACK_MODELS } from "../../src/acp-provider/primitives/models";
import { transcriptPreview } from "../../src/acp-provider/primitives/prompt";
import { PanelBridge, type PanelSessionRegistration } from "../../src/session/panel-bridge";
import piExtension from "../../src/session/pi-extension";
import { acpCompactionSettings } from "../../src/session/acp/capabilities";
import { performance } from "node:perf_hooks";
import { AntigravityAcpConnection } from "../../src/acp-provider/acp/connection";
import { AcpSessionStore } from "../../src/acp-provider/acp/session-store";
import { proxyFixture, postOp } from "./helpers/ccpa-proxy";
import { registerAntigravityAcp } from "../../src/acp-provider/extension";
import { buildPromptParts, MAX_PROMPT_BYTES } from "../../src/acp-provider/stream/context";
import snap from "../snap/agy-fork.json";
import { createPiBranchedSession } from "../../src/session/pi-storage";
import { AgyReplay, forkDatabase, model, REPLAY_TIMEOUT_MS } from "./helpers/agy-replay";
import { recordedBranch, recordedMessages } from "./helpers/pi-recordings";

vi.setConfig({ testTimeout: REPLAY_TIMEOUT_MS });

type Input = Parameters<SessionManager["appendMessage"]>[0];
const summary = snap.chunk.params.update.content.text;
const checkpoint = `<summary>\n${summary}\n</summary>`;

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
    tools: ["read", "antigravity_acp_permission"],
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
    checkReplay: (text: string, timeoutMs?: number) => {
      pending = [text];
      return bridge.request(
        token,
        {
          kind: "replay_check",
          target: `${session.model!.provider}/${session.model!.id}`,
          pending,
          ...(timeoutMs !== undefined && { timeoutMs }),
        },
        30_000,
      );
    },
  };
}

it.each(["breaker", "retired"])(
  "uses bounded Pi recovery only for an empty ACP catalog: %s",
  async (mode) => {
    const { session, tape, attempts } = await openSession();
    let time = 0,
      calls = 0;
    using _clock = vi.spyOn(performance, "now").mockImplementation(() => time);
    const { proxy } = await proxyFixture(
      (req, res) => {
        if (++calls <= 2) req.socket.destroy();
        else res.end("{}");
      },
      { retryBackoffMs: [0, 0] },
    );
    const statuses: number[] = [],
      delays: number[] = [];
    // oxlint-disable-next-line typescript/unbound-method -- apply below supplies each new connection as receiver.
    const original = AntigravityAcpConnection.prototype.newSession;
    // Inject missing *decoded* inventory into the recorded session, not synthetic ACP frames.
    using _open = vi
      .spyOn(AntigravityAcpConnection.prototype, "newSession")
      .mockImplementation(async function (this: AntigravityAcpConnection, ...args) {
        const state = await original.apply(this, args);
        if (mode === "breaker") {
          const response = await postOp(proxy.url, "fetchAvailableModels");
          statuses.push(response.status);
          await response.text();
          if (response.ok) return state;
        }
        for (const option of state.configOptions ?? []) {
          if (option.id !== "model" || option.type !== "select") continue;
          if (mode === "retired") option.options = [{ value: "other", name: "Other" }];
          else option.options = [];
        }
        return state;
      });
    session.subscribe((event) => {
      if (event.type !== "auto_retry_start") return;
      delays.push(event.delayMs);
      time += event.delayMs;
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      queueMicrotask(() => {
        vi.advanceTimersByTime(event.delayMs);
        vi.useRealTimers();
      });
    });
    try {
      await session.prompt("offline request");
    } finally {
      vi.useRealTimers();
    }
    if (mode === "retired") {
      expect(delays).toEqual([]);
      expect(attempts[0].diagnostics?.[0].error?.code).toBe("model");
    } else {
      expect(delays).toEqual([2000, 4000, 8000, 16000]);
      for (const attempt of attempts.filter((a) => a.stopReason === "error"))
        expect(attempt.diagnostics?.[0].details).toMatchObject({ reason: "empty_model_catalog" });
    }
    const recovered = mode === "breaker";
    if (recovered) expect(statuses).toEqual([502, 503, 503, 503, 200]);
    expect(attempts.at(-1)?.stopReason).toBe(recovered ? "stop" : "error");
    expect(tape.connections).toHaveLength(delays.length + 1);
    expect(tape.sessions).toHaveLength(delays.length + 1);
    expect(tape.prompts).toHaveLength(recovered ? 1 : 0);
  },
);

it("budgets surviving ACP deltas after Stop and restores across restart before compacting", async () => {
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
  expect(await first.checkReplay(next)).toBe(false);
  await first.session.prompt(next);
  expect(first.attempts.at(-1)?.stopReason).toBe("stop");
  expect(first.tape.prompts.join("").split(next)).toHaveLength(2);
  expect(first.tape.prompts.at(-1)).not.toContain(prime);
  expect(first.checkpoints()).toHaveLength(0);
  const latest = first.session.sessionManager.getLeafId()!;
  for (const message of recordedMessages("basic-turn"))
    first.session.sessionManager.appendMessage(message);
  expect(await first.checkReplay("return from another provider")).toBe(true);
  first.session.sessionManager.branch(beforeNext);
  expect(await first.checkReplay("earlier branch")).toBe(true);
  first.session.sessionManager.branch(latest);
  const { sessionFile, tape } = first;
  await first.shutdown();

  // Reopen the persisted transcript on a fresh runtime (server restart / idle_ttl respawn).
  const resumed = await openSession([], true, false, {
    tape,
    sessionFile,
    leafId: latest,
    persistentStore: true,
  });
  await resumed.session.setModel(neon);
  resumed.session.setThinkingLevel("high");
  const connectionsBefore = tape.connections.length;
  const sessionsBefore = tape.sessions.length;
  expect(await resumed.checkReplay("next after restart")).toBe(false);
  expect(tape.connections).toHaveLength(connectionsBefore + 1);
  expect(tape.sessions).toHaveLength(sessionsBefore);
  await resumed.session.prompt("next after restart");
  expect(resumed.attempts.at(-1)?.stopReason).toBe("stop");
  expect(tape.connections).toHaveLength(connectionsBefore + 1);
  expect(tape.sessions).toHaveLength(sessionsBefore);
  expect(tape.prompts.at(-1)).toContain("next after restart");
  expect(tape.prompts.at(-1)).not.toContain(prime);
  expect(resumed.checkpoints()).toHaveLength(0);
  await resumed.shutdown();

  // Transient transport failure and stalled restore must propagate (never force
  // compaction or discard the saved session), then succeed cleanly on retry.
  const transient = await openSession([], true, false, {
    tape,
    sessionFile,
    persistentStore: true,
  });
  await transient.session.setModel(neon);
  transient.session.setThinkingLevel("high");
  tape.replies["session/resume"] = ["exit"];
  await expect(transient.checkReplay("next after transient crash")).rejects.toThrow();
  tape.replies["session/resume"] = ["stall"];
  const stalledConnectionsBefore = tape.connections.length;
  await expect(transient.checkReplay("next after stalled restore", 250)).rejects.toThrow();
  await tape.connections[stalledConnectionsBefore].process.exited;
  expect(tape.connections[stalledConnectionsBefore].process.alive).toBe(false);
  expect(await transient.checkReplay("next after retry")).toBe(false);
  expect(transient.checkpoints()).toHaveLength(0);
  await transient.shutdown();

  // If agy actually evicted the saved session (-32002), restart must attempt
  // restore (no session/new) and still require compaction.
  tape.replies["session/resume"] = ["missingSession"];
  tape.replies["session/load"] = ["missingSession"];
  const evicted = await openSession([], true, false, {
    tape,
    sessionFile,
    persistentStore: true,
  });
  await evicted.session.setModel(neon);
  evicted.session.setThinkingLevel("high");
  const evictedConnectionsBefore = tape.connections.length;
  const evictedSessionsBefore = tape.sessions.length;
  const restoreRequestsBefore = tape.requests.filter(
    (r) => r.method === "session/resume" || r.method === "session/load",
  ).length;
  expect(await evicted.checkReplay("next after missing session")).toBe(true);
  expect(tape.connections).toHaveLength(evictedConnectionsBefore + 1);
  expect(tape.sessions).toHaveLength(evictedSessionsBefore);
  expect(
    tape.requests.filter((r) => r.method === "session/resume" || r.method === "session/load")
      .length,
  ).toBeGreaterThan(restoreRequestsBefore);
});

it("recovers model via Pi overflow", async () => {
  const run = await openSession();
  const { session, tape, attempts } = run;
  const row = "a".repeat(110_000);
  await session.prompt("early=blue " + row);
  await session.prompt("middle=green " + row);
  await session.prompt("late=orange " + "界".repeat(57_000));
  await session.setModel(session.modelRuntime.getModels("google")[0]);
  const content = "external " + "c".repeat(190_000) + "other-model-end";
  await session.sendCustomMessage({ customType: "note", display: true, content });
  await session.setModel(model);
  await session.prompt("continue now");
  expect(attempts.map((m) => m.stopReason)).toEqual(["stop", "stop", "stop", "error", "stop"]);
  expect(isContextOverflow(attempts[3])).toBe(true);
  expect(run.compactions).toMatchObject([
    { willRetry: true, reason: "overflow", result: { details: { mode: "cold" } } },
  ]);
  const chunks = tape.prompts.slice(3, -1);
  expect(chunks.length).toBeGreaterThan(1);
  expect(tape.sessions).toHaveLength(chunks.length + 2);
  for (const prompt of tape.prompts)
    expect(Buffer.byteLength(prompt)).toBeLessThanOrEqual(MAX_PROMPT_BYTES);
  for (const fact of ["early=blue", "middle=green", "late=orange"])
    expect(chunks.join("")).toContain(fact);
  expect(chunks.join("")).toContain("other-model-end");
  for (const chunk of chunks.slice(1)) expect(chunk).toContain(`<previous-summary>\n${summary}\n`);
  const totalTokens = chunks.length * snap.end.result.usage.totalTokens;
  expect(run.checkpoints()).toMatchObject([{ summary, usage: { totalTokens } }]);
  const retry = tape.prompts.at(-1)!;
  expect(retry).toContain("continue now");
  expect(retry).toContain(checkpoint);
  expect(run.notices).toEqual([]);
});

// Scale text volumes on the recorded four-tool turn without changing call order.
const turn = recordedMessages("tools-bash-edit").map((m) => {
  if (m.role === "user") return { ...m, content: "u".repeat(18_000) };
  if (m.role === "toolResult")
    return { ...m, content: [{ type: "text" as const, text: "界".repeat(16_000) }] };
  return m;
});

it("rejects aggregate tool overflow when individual results fit", () => {
  const messages = convertToLlm(turn.slice(0, -1));
  expect(() => buildPromptParts({ messages }, true)).toThrowError(
    expect.objectContaining({ code: "invalid_input" }),
  );
});

it("keeps the checkpoint when a background completion wakes a tool-heavy session", async () => {
  const run = await openSession([...recordedMessages("basic-turn"), ...turn]);
  const wake = recordedMessages("pi-subagents-async").find((m) => m.role === "custom")!;
  await run.session.sendCustomMessage(wake, { triggerTurn: true });
  expect(run.notices).toEqual([]);
  expect(run.messages().at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
  expect(run.tape.prompts.at(-1)).toContain(checkpoint);
  expect(run.tape.prompts.at(-1)).not.toContain("[truncated]");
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
  expect(chunks.length).toBeGreaterThan(0);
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
  const h = setupProjects();
  const { lead } = h.create("continuity");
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
  const page = await h.call(lead, "read_entry", { entry, limit: 2000 });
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
