import {
  createAgentSession,
  convertToLlm,
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
  type AgentSessionEvent,
} from "@earendil-works/pi-coding-agent";
import { isContextOverflow, type AssistantMessage } from "@earendil-works/pi-ai";
import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { MAX_COLD_CHUNKS } from "../../src/acp-provider/compaction";
import { performance } from "node:perf_hooks";
import { AntigravityAcpConnection } from "../../src/acp-provider/acp/connection";
import { proxyFixture, postOp } from "./helpers/ccpa-proxy";
import { registerAntigravityAcp } from "../../src/acp-provider/extension";
import { buildPromptParts, MAX_PROMPT_BYTES } from "../../src/acp-provider/stream/context";
import { piFrames } from "../snap/pi-wire";
import snap from "../snap/agy-fork.json";
import { AgyReplay, model, REPLAY_TIMEOUT_MS } from "./helpers/agy-replay";

vi.setConfig({ testTimeout: REPLAY_TIMEOUT_MS });

type Input = Parameters<SessionManager["appendMessage"]>[0];
const recorded = (name: string) =>
  piFrames(name)
    .filter((f) => f.type === "message_end" && f.message?.role !== "system")
    .map((f) => f.message as Input);
const changeAccount = () => vi.stubEnv("GEMINI_API_KEY", "other-offline-test-key");
const summary = snap.chunk.params.update.content.text;
const checkpoint = `<summary>\n${summary}\n</summary>`;

async function openSession(history: Input[] = [], contextWindow = model.contextWindow) {
  const tape = new AgyReplay();
  const cwd = tape.root;
  const instructions = join(cwd, "AGENTS.md");
  const file = join(cwd, "fact.txt");
  writeFileSync(instructions, "initial instructions");
  let sections: Record<string, string> | undefined;
  const settingsManager = SettingsManager.inMemory({
    compaction: { reserveTokens: 1024 },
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
        registerAntigravityAcp(pi, tape.connect);
        pi.on("before_agent_start", (event) => {
          if (sections) Object.assign(event.systemPromptOptions.sections, sections);
          else event.systemPromptOptions.forceSystemPrompt = readFileSync(instructions, "utf8");
        });
        pi.on("tool_result", async () => {
          await tape.connections.at(-1)!.close();
          // Keep the whole file beyond Pi read's display limit.
          return { content: [{ type: "text", text: readFileSync(file, "utf8") }] };
        });
      },
    ],
  });
  await resourceLoader.reload();
  const sessionManager = SessionManager.create(cwd, join(cwd, "sessions"));
  for (const message of history) sessionManager.appendMessage(message);
  const { session } = await createAgentSession({
    ...options,
    resourceLoader,
    sessionManager,
    model: { ...model, contextWindow },
    tools: ["read", "antigravity_acp_permission"],
  });
  const runner = session.extensionRunner;
  onTestFinished(async () => {
    await runner.emit({ type: "session_shutdown", reason: "quit" });
    session.dispose();
  });
  const notices: string[] = [];
  await session.bindExtensions({
    uiContext: {
      ...runner.getUIContext(),
      notify: (message, level) => notices.push(`${level} ${message}`),
    },
  });
  const attempts: AssistantMessage[] = [];
  const compactions: AgentSessionEvent[] = [];
  let reads = 0;
  session.subscribe((e) => {
    if (e.type === "message_end" && e.message.role === "assistant") attempts.push(e.message);
    if (e.type === "compaction_end") compactions.push(e);
    if (e.type === "tool_execution_start") reads++;
  });
  const disk = () => SessionManager.open(sessionManager.getSessionFile()!);
  const messages = () => disk().buildSessionProjection().messages;
  const checkpoints = () =>
    disk()
      .getBranch()
      .filter((e) => e.type === "compaction");
  const seed = async (row = "a".repeat(110_000)) => {
    await session.prompt("early=blue " + row);
    await session.prompt("middle=green " + row);
  };
  const update = () => writeFileSync(instructions, "updated instructions");
  return {
    session,
    tape,
    notices,
    attempts,
    compactions,
    messages,
    checkpoints,
    seed,
    setSections: (value?: Record<string, string>) => {
      sections = value;
    },
    update,
    file,
    reads: () => reads,
  };
}

it.each(["breaker", "permanent", "retired", "auth"])(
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
    if (mode === "auth") tape.replies = { "session/new": ["auth"] };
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
    if (mode === "auth" || mode === "retired") {
      expect(delays).toEqual([]);
      expect(attempts[0].diagnostics?.[0].error?.code).toBe(mode === "auth" ? "auth" : "model");
    } else {
      expect(delays).toEqual(
        mode === "breaker" ? [2000, 4000, 8000, 16000] : [2000, 4000, 8000, 16000, 30000, 30000],
      );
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

it("keeps a long Pi branch warm across section changes, native checkpoints and removals", async () => {
  const run = await openSession();
  const { session, tape, setSections } = run;
  const initial = {
    project_context: "project blue",
    skills: "skill alpha",
    agent_team_panel: "panel violet",
    provider_panel: "provider green",
  };
  setSections(initial);
  await run.seed();
  const file = tape.layout.acpTranscriptFile(snap.chunk.params.sessionId);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, '{"type":"message","text":"CHECKPOINT"}\n{"type":"CHECKPOINT"\n');
  appendFileSync(file, '{"padding":"' + "é".repeat(34000) + '","type":"CHECKPOINT"}');
  await session.prompt("partial");
  expect(tape.prompts.at(-1)).toBe("partial");
  appendFileSync(file, "\n");
  await session.prompt("first reminder");
  const reminder = tape.prompts.at(-1)!;
  expect(reminder).toContain("panel violet");
  expect(reminder).toContain("provider green");
  expect(reminder).not.toContain("project blue");
  await session.prompt("already delivered");
  expect(tape.prompts.at(-1)).toBe("already delivered");
  setSections({ ...initial, skills: "skill beta" });
  await session.prompt("skills only");
  expect(tape.prompts.at(-1)).toContain("skill beta");
  expect(tape.prompts.at(-1)).not.toContain("panel violet");
  setSections({ ...initial, skills: "skill beta", project_context: "project gold" });
  await session.prompt("project only");
  expect(tape.prompts.at(-1)).toContain("project gold");
  expect(tape.prompts.at(-1)).not.toContain("skill beta");
  setSections({
    project_context: "project amber",
    skills: "skill gamma",
    agent_team_panel: "panel red",
  });
  await session.prompt("many");
  const changed = tape.prompts.at(-1)!;
  for (const text of [
    "project amber",
    "skill gamma",
    "panel red",
    'Removed system prompt section "provider_panel".',
  ])
    expect(changed).toContain(text);
  expect(changed).not.toContain("provider green");
  setSections(initial);
  await session.prompt("revert");
  expect(tape.prompts.at(-1)).toContain("project blue");
  renameSync(file, file + ".old");
  writeFileSync(file, '{"type":"CHECKPOINT"}\n');
  await session.prompt("rotated");
  expect(tape.prompts.at(-1)).toContain("panel violet");
  expect(tape.sessions).toHaveLength(1);
  expect(run.compactions).toHaveLength(0);
  expect(run.attempts.every((a) => a.stopReason === "stop")).toBe(true);
  expect(
    run
      .messages()
      .filter((m) => m.role === "user")
      .some((m) => JSON.stringify(m.content).includes("panel violet")),
  ).toBe(false);
});

it("sends deltas at 38% until manual warm compaction", async () => {
  const { session, tape, notices, seed, compactions, checkpoints } = await openSession([], 24_700);
  const commands = session.extensionRunner.getRegisteredCommands().map((c) => c.name);
  expect(commands).toEqual(expect.arrayContaining(["antigravity-acp", "gemini-acp"]));
  expect(session.getAllTools().map((t) => t.name)).toContain("antigravity_acp_permission");
  await seed();
  expect(Math.round(session.getContextUsage()!.percent!)).toBe(38);
  await session.prompt("late fact");
  expect(tape.prompts.at(-1)).toBe("late fact");
  expect(compactions).toEqual([]);
  expect((await session.compact()).details).toMatchObject({ mode: "warm" });
  expect(tape.prompts.at(-1)).toMatch(/disproven hypotheses.*uncertainties/);
  expect(tape.connections).toHaveLength(1);
  await session.prompt("next");
  expect(tape.prompts.at(-1)).toContain(checkpoint);
  expect(checkpoints()).toHaveLength(1);
  expect(notices).toEqual([]);
});

it.each(["lost", "model"])("recovers %s via Pi overflow", async (reason) => {
  const run = await openSession();
  const { session, tape, attempts } = run;
  await run.seed();
  await session.prompt("late=orange " + "界".repeat(57_000));
  if (reason === "lost") {
    await tape.connections[0].close();
    run.update();
  }
  if (reason === "model") {
    await session.setModel(session.modelRuntime.getModels("google")[0]);
    const content = "external " + "c".repeat(190_000) + "other-model-end";
    await session.sendCustomMessage({ customType: "note", display: true, content });
    await session.setModel(model);
  }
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
  if (reason === "model") expect(chunks.join("")).toContain("other-model-end");
  for (const chunk of chunks.slice(1)) expect(chunk).toContain(`<previous-summary>\n${summary}\n`);
  const totalTokens = chunks.length * snap.end.result.usage.totalTokens;
  expect(run.checkpoints()).toMatchObject([{ summary, usage: { totalTokens } }]);
  const retry = tape.prompts.at(-1)!;
  expect(retry).toContain("continue now");
  expect(retry).toContain(checkpoint);
  if (reason === "lost") expect(retry).toContain("updated instructions");
  expect(run.notices).toEqual([]);
});

const walls = ["skipped", "failure", "invalid", "checkpoint", "account"];
it.each(walls)("stops before losing history (%s)", async (reason) => {
  const run = await openSession();
  const { session, tape, notices } = run;
  await run.seed(reason === "skipped" ? "界".repeat(31_000) : undefined);
  if (reason === "failure") tape.replies = { "session/new": ["auth"] };
  if (reason === "account") {
    await session.prompt("c".repeat(110_000));
    tape.onCheckpointExit = changeAccount;
  }
  run.update();
  const size = reason === "invalid" ? MAX_PROMPT_BYTES : reason === "checkpoint" ? 179_750 : 0;
  await session.prompt(size ? "b".repeat(size) : "latest request");
  const last = run.attempts.at(-1)!;
  expect(last.diagnostics?.[0].error?.code).toBe(
    reason === "invalid" ? "invalid_input" : "overflow",
  );
  expect(isContextOverflow(last)).toBe(reason !== "invalid");
  expect(notices).toHaveLength(1);
  expect(notices[0]).toMatch(/^error /);
  if (reason === "checkpoint") expect(notices[0]).toContain("cannot fit");
  if (reason === "account") expect(notices[0]).toContain("account changed");
  expect(tape.prompts).toHaveLength(reason === "account" ? 4 : 2);
  if (reason !== "account") expect(tape.connections).toHaveLength(reason === "failure" ? 2 : 1);
  expect(run.checkpoints()).toHaveLength(0);
  expect(run.messages().filter((m) => m.role === "user")).toHaveLength(
    reason === "account" ? 4 : 3,
  );
});

it.each(["history", "oversized", "account"])("loses ACP after read (%s)", async (reason) => {
  const run = await openSession();
  const { session, tape, notices } = run;
  const output = (reason === "oversized" ? "界".repeat(70_000) : "") + "observed=violet";
  writeFileSync(run.file, output);
  if (reason !== "oversized") await run.seed();
  if (reason === "account")
    session.subscribe((e) => {
      if (e.type === "compaction_end" && e.willRetry) changeAccount();
    });
  tape.readFiles(["fact.txt"]);
  await session.prompt("check fact.txt once");
  expect(run.reads()).toBe(1);
  const messages = run.messages();
  expect(messages.filter((m) => m.role === "toolResult")).toMatchObject([
    { content: [{ text: output }] },
  ]);
  if (reason === "account") {
    expect(run.attempts.at(-1)?.errorMessage).toContain("account changed");
    expect(tape.prompts.join("")).not.toContain("observed=violet");
    return;
  }
  expect(messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
  const retry = tape.prompts.at(-1)!;
  expect(Buffer.byteLength(retry)).toBeLessThanOrEqual(MAX_PROMPT_BYTES);
  expect(retry).toContain("observed=violet");
  expect(retry).toContain("check fact.txt once");
  if (reason === "history") {
    expect(run.compactions).toMatchObject([{ willRetry: true }]);
    expect(notices).toEqual([]);
    return;
  }
  expect(retry).toContain("[truncated]");
  expect(run.compactions).toEqual([]);
  expect(notices[0]).toMatch(/^warning /);
  const turn = convertToLlm(messages.slice(0, -1));
  const delta = buildPromptParts(
    { messages: turn },
    false,
    turn.findIndex((m) => m.role === "toolResult"),
  );
  expect(delta.truncatedToolResults).toBe(1);
  expect(JSON.stringify(delta.prompt)).toContain("observed=violet");
  expect(JSON.stringify(delta.prompt)).not.toContain("check fact.txt once");
});

// Scale text volumes on the recorded four-tool turn without changing call order.
const turn = recorded("tools-bash-edit").map((m) => {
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

it.each(["manual", "wake"])("replays a completed tool turn for %s", async (which) => {
  const run = await openSession([...recorded("basic-turn"), ...turn]);
  if (which === "manual") {
    await run.session.compact();
    await run.session.prompt("next");
  } else {
    const wake = recorded("pi-subagents-async").find((m) => m.role === "custom")!;
    await run.session.sendCustomMessage(wake, { triggerTurn: true });
  }
  expect(run.notices).toEqual([]);
  expect(run.messages().at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
  expect(run.tape.prompts.at(-1)).toContain(checkpoint);
  expect(run.tape.prompts.at(-1)).not.toContain("[truncated]");
});

it("bounds a tool-heavy cold rebuild without losing prose or file history", async () => {
  const history: Input[] = [];
  const facts = ["early=blue", "middle=green", "late=orange"];
  const recordedTurn = recorded("tools-bash-edit");
  for (let i = 0; i < 100; i++) {
    const fact = i === 0 ? facts[0] : i === 50 ? facts[1] : i === 95 ? facts[2] : "";
    for (const message of recordedTurn) {
      if (message.role === "user") history.push({ ...message, content: fact + "u".repeat(3500) });
      else if (message.role === "toolResult")
        history.push({ ...message, content: [{ type: "text", text: "r".repeat(5000) }] });
      else if (message.role === "assistant")
        history.push({
          ...message,
          content: message.content.map((block) => {
            if (block.type !== "toolCall") return block;
            if (block.name === "read")
              return { ...block, arguments: { ...block.arguments, path: "source.ts" } };
            if (block.name === "edit")
              return { ...block, arguments: { ...block.arguments, newText: "a".repeat(4000) } };
            return block;
          }),
        });
    }
  }
  const run = await openSession(history);
  await run.session.prompt("continue now");
  const chunks = run.tape.prompts.slice(0, -1);
  expect(chunks.length).toBeGreaterThan(0);
  expect(chunks.length).toBeLessThanOrEqual(MAX_COLD_CHUNKS);
  for (const chunk of chunks)
    expect(Buffer.byteLength(chunk)).toBeLessThanOrEqual(MAX_PROMPT_BYTES);
  const transcript = chunks.join("");
  expect(transcript.match(/(?:early=blue|middle=green|late=orange)/g)).toEqual(facts);
  expect(transcript).not.toContain("a".repeat(3000));
  expect(transcript).not.toContain("r".repeat(2001));
  expect(run.checkpoints()[0].summary).toContain("<read-files>\nsource.ts\n</read-files>");
  expect(run.checkpoints()[0].summary).toContain("<modified-files>\nfixture.ts\n</modified-files>");
  expect(run.messages().at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
});

it("rejects unfit prose before issuing any cold requests or moving the warm cursor", async () => {
  const run = await openSession();
  const { session, tape } = run;
  for (let i = 0; i < 10; i++) await session.prompt(i + "界".repeat(36_000));
  run.update();
  await session.prompt("continue now");
  expect(run.notices).toEqual([
    expect.stringMatching(new RegExp(`^error .*${MAX_COLD_CHUNKS}-request`)),
  ]);
  expect(tape.prompts).toHaveLength(10);
  expect(tape.connections).toHaveLength(1);
  expect(run.checkpoints()).toEqual([]);
  expect(run.messages().filter((m) => m.role === "user")).toHaveLength(11);
  writeFileSync(join(tape.root, "AGENTS.md"), "initial instructions");
  await session.prompt("retry");
  expect(tape.prompts.at(-1)).toContain("continue now");
  expect(tape.prompts.at(-1)).toContain("retry");
  expect(tape.connections).toHaveLength(1);
});
