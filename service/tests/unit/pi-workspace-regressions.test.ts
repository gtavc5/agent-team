import { stubAgy } from "../agy-stub";
import { deferred } from "./helpers/async";
import { proxyFixture, postOp } from "./helpers/ccpa-proxy";
import { RecordingSession } from "./fakes";
import { execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { expect, it, vi } from "vitest";
import { type PiSession } from "../../src/session/pi";
import { PiProviderAdapter } from "../../src/session/acp/adapter";
import {
  AcpProcessStillRunningError,
  type AcpProcessTarget,
} from "../../src/session/acp/process-exit";
import type { StreamEvent } from "../../src/session/types";
import type { SessionEventMeta } from "../../src/session/handle";
import { PiRpcClient } from "../../src/session/pi-rpc";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { ccpaObservation, type ProxyFailure } from "../../src/acp-proxy/limit-evidence";
import { LocalHost } from "../../src/session/host";
import { saveWorkspace, saveIndex, closeHistory, historyOf } from "../../src/workspace/state";
import { connectClient, startSeededServer } from "./helpers/seeded-server";
import { workspaceCallbacks } from "./helpers/workspace-fixture";
import type { Message } from "../../src/workspace/types";
import { summarizeEvent } from "../../src/workspace/summary";
import { ScheduleStore } from "../../src/workspace/schedule-store";
import { Workspace, type WorkspaceCallbacks } from "../../src/workspace/workspace";
import { piFrame, piFrames, piReply } from "../snap/pi-wire";
import {
  capturedUserEnd,
  piSessionTestFiles,
  stubLocalRegistry,
} from "./helpers/pi-test-scenarios";
import { piHarness, privateAcpRoute } from "./helpers/pi-session-harness";
import { setupProjects } from "./projectHarness";
const files = piSessionTestFiles("pi-workspace-");
function makeWorkspace(
  callbacks: Partial<WorkspaceCallbacks> = {},
  pi?: PiSession,
  model = "mock/test",
) {
  const session = new RecordingSession({ backend: "pi", cwd: "." });
  session.sessionId = "fixture";
  const registry = stubLocalRegistry("local", {
    createSession: () => pi ?? session,
    restoreSession: () => session,
  });
  const ws = new Workspace("ws", "Lead", "proj", "local", files.tempDir(), registry, {
    ...workspaceCallbacks,
    ...callbacks,
  });
  const agent = ws.addAgent("A", model, "", "", { backend: "pi" });
  return { ws, agent };
}

function report(ws: Workspace, agentId: string, text: string) {
  const envelope = { inputId: "input", text, reportId: "r1" };
  const worker = { workspaceId: "worker", name: "Worker", role: "worker" } as const;
  return ws.ensureReportQueued(envelope.inputId, agentId, envelope, worker, text);
}

// Pi append times pace the replay. They cannot establish RPC start times.
it("drains queued reports once without recycling Pi during preflight", async () => {
  // [milliseconds from first persisted report, final line UTF-16 length, multi-byte characters].
  const attempts = [
    [0, 307, 0],
    [439511, 345, 0],
    [498434, 1390, 0],
    [532053, 170, 0],
    [564048, 191, 0],
    [594944, 172, 0],
    [625754, 989, 8],
  ] as const;
  const [start, end] = fs
    .readFileSync(path.join(__dirname, "fixtures/pi-compact-overflow.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { type: string })
    .filter((frame) => frame.type.startsWith("compaction_"));
  const h = piHarness(files, { holdPromptReply: true });
  const { ws, agent } = makeWorkspace({}, h.session);
  await h.session.ensureStarted();
  const client = h.clients[0];
  const prompts = () => client.wire.filter((f) => f.type === "prompt");
  const rows: Message[] = [];
  vi.useFakeTimers();
  try {
    let previous = 0;
    for (const [offset, length, wide] of attempts) {
      await vi.advanceTimersByTimeAsync(offset - previous);
      previous = offset;
      const id = String(rows.length + 1).padStart(36, "0");
      const text = [
        `[agent-team:report:${id}]`,
        "x".repeat(70),
        "",
        "x".repeat(9),
        "",
        "界".repeat(wide).padEnd(length, "x"),
      ].join("\n");
      rows.push(
        ws.ensureReportQueued(
          id,
          agent.id,
          { inputId: id, text, reportId: id },
          { workspaceId: "worker", name: "Worker", role: "worker" },
          text,
        ),
      );
      if (rows.length === 1) {
        ws.dequeueNext(agent.id);
        await vi.waitFor(() => expect(prompts()).toHaveLength(1));
        client.event(start);
      }
    }
    await vi.advanceTimersByTimeAsync(739271 - previous);
    expect(rows.map((r) => r.status)).toEqual(["dispatching", ...Array<string>(6).fill("queued")]);
    client.event(end);
    for (const [index, row] of rows.entries()) {
      await vi.waitFor(() => expect(prompts()).toHaveLength(index + 1));
      const prompt = prompts()[index];
      expect(prompt.message).toContain(row.content);
      client.event({ ...piReply("prompt"), id: prompt.id });
      client.event(piFrame("agent_start"));
      client.event(capturedUserEnd(prompt.message));
      client.event(piFrame("agent_settled"));
      expect(row.status).toBe("done");
    }
    expect(h.clients).toHaveLength(1);
    expect(prompts()).toHaveLength(7);
  } finally {
    vi.useRealTimers();
  }
});

it.each(["before write", "busy", "started"] as const)(
  "isolates a native wake from a worker report (%s)",
  async (receipt) => {
    const h = piHarness(files, { holdPromptReply: true });
    const states: string[] = [];
    const { ws, agent } = makeWorkspace(
      { onReportDeliveryState: (_, state) => states.push(state) },
      h.session,
    );
    const text = "[agent-team:report:r1]\nFinished: worker report";
    const row = report(ws, agent.id, text);
    await h.session.ensureStarted();
    ws.dequeueNext(agent.id);
    const c = h.clients[0];
    const prompts = () => c.wire.filter((f) => f.type === "prompt");
    const written = receipt !== "before write";
    if (written) await vi.waitFor(() => expect(prompts()).toHaveLength(1));
    const wake = piFrames("pi-subagents-async");
    for (const frame of wake.slice(wake.map((f) => f.type).lastIndexOf("agent_start"))) {
      if (frame.type === "response") continue;
      if (frame.type === "agent_settled" && receipt === "busy")
        c.event({
          ...piReply("prompt"),
          id: prompts()[0].id,
          success: false,
          error:
            "Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.",
        });
      c.event(frame);
    }
    expect(row.status).toBe(written ? "dispatching" : "starting");
    expect(states).toEqual(written ? ["dispatching"] : []);
    await vi.waitFor(() => expect(prompts()).toHaveLength(receipt === "busy" ? 2 : 1));
    c.event({ ...piReply("prompt"), id: prompts().at(-1)!.id });
    c.event(piFrame("agent_start"));
    c.event(capturedUserEnd(text));
    c.event(piFrame("agent_settled"));
    expect(row.status).toBe("done");
    expect(states).toEqual([
      ...(written ? ["dispatching"] : []),
      ...(receipt !== "started" ? ["enqueued", "dispatching"] : []),
      "sent_to_pi",
      "settled",
    ]);
  },
);

function makeLead(session: PiSession) {
  const { registry, create } = setupProjects();
  vi.spyOn(registry.get("local")!, "createSession").mockReturnValue(session);
  const { lead: ws } = create("Lead");
  return { ws, agentId: [...ws.agents.keys()][0] };
}

const failedRetry = piFrames("messages/retry-failed");
const failedAssistant = failedRetry.find(
  (f) => f.type === "message_end" && f.message?.stopReason === "error",
)!;
function acpHarness(provider: PiProviderAdapter) {
  const startupModel = { provider: "antigravity-acp", id: "gemini-4-neon" };
  return piHarness(files, {
    startupModel,
    models: [startupModel],
    options: { provider, env: { ...stubAgy(files.tempDir()), AGY_ACP_CCPA_BASE_URL: undefined } },
  });
}

const stream = "streamGenerateContent";
const gate = `${stream} failed: HTTP 502`;
const transportFailure: ProxyFailure = {
  kind: "proxy_error",
  operation: stream,
  model: "gemini-4-neon",
  status: 502,
  attempts: 2,
  errorClass: "pre_header_eof",
};
const failedMessage = {
  ...failedAssistant,
  message: {
    ...failedAssistant.message,
    provider: "antigravity-acp",
    model: transportFailure.model,
    errorMessage: gate,
  },
};
const retryFrame = (type: string) => failedRetry.find((f) => f.type === type)!;

it.each(["confirmed", "unclassified", "stopped"])(
  "updates the Lead outage after an ACP failure (%s)",
  async (mode) => {
    const { provider, observe } = privateAcpRoute();
    const { session, emit, done } = acpHarness(provider);
    const { ws, agentId } = makeLead(session);
    await ws.sendMessage("work");
    emit(piFrame("agent_start"));
    emit(capturedUserEnd("work"));
    emit(failedMessage);
    emit(retryFrame("agent_end"));
    emit(retryFrame("auto_retry_start"));
    emit(piFrame("agent_start"));
    observe(stream)({
      ...transportFailure,
      errorClass: mode === "unclassified" ? "upstream_error" : "pre_header_eof",
    });
    emit(failedMessage);
    emit({ ...retryFrame("auto_retry_end"), finalError: gate });
    const stopping = mode === "stopped" && ws.interruptAgent(agentId);
    emit(
      mode === "stopped"
        ? piFrames("interrupt-abort").find((f) => f.type === "agent_settled")!
        : retryFrame("agent_settled"),
    );
    await stopping;
    expect(ws.isNetworkWaiting(agentId)).toBe(mode === "confirmed");
    expect(ws.leadOutage?.phase).toBe(mode === "confirmed" ? "waiting" : undefined);
    const terminal = done.mock.lastCall?.[0];
    if (mode === "confirmed") expect(terminal).toHaveProperty("networkFailure", true);
    else expect(terminal).not.toHaveProperty("networkFailure");
    if (mode === "stopped") {
      expect(terminal).toMatchObject({ kind: "result", interrupted: true });
      emit(piFrame("agent_start"));
      emit(failedMessage);
      emit(retryFrame("agent_settled"));
      expect(done.mock.lastCall?.[0]).toMatchObject({ kind: "error", content: gate });
      expect(ws.leadOutage).toBeUndefined();
    } else {
      expect(terminal?.kind).toBe("error");
      expect(terminal?.content).toContain("YAAT");
    }
  },
);

const acpFrames = piFrames("antigravity-acp-turn");
const acpFinal = acpFrames.find(
  (f) => f.type === "message_end" && f.message?.stopReason === "stop",
)!;
const refusal = "Request contains an invalid argument.";

const acpRoles = ["pi", "sup", "wrapper", "leaf"] as const;

function spawnLeadAcpTree(cwd: string, agy: string, lateExit: boolean) {
  const worker = path.join(cwd, "tree-role.cjs");
  const supervisor = path.join(cwd, "agy-acp-supervisor.mjs");
  fs.writeFileSync(supervisor, `import './tree-role.cjs';`);
  // The attached root has the normal supervisor argv. Only the late case lets
  // EOF reap the wrapper before the detached leaf is released by the test.
  fs.writeFileSync(
    worker,
    `
const fs = require('node:fs'), cp = require('node:child_process');
const role = process.argv[2] === '--command' ? 'sup' : process.argv[2];
const late = ${lateExit};
const spawnRole = (args, detached = true) =>
  cp.spawn(process.execPath, args, { cwd: __dirname, detached, stdio: 'ignore' });
const exitWith = child => child.once('exit', code => process.exit(code ?? 1));
const wait = (file, done) => {
  const timer = setInterval(() => {
    if (fs.existsSync(file)) { clearInterval(timer); done(); }
  }, 20);
};
fs.writeFileSync(role + '.pid.tmp', String(process.pid));
fs.renameSync(role + '.pid.tmp', role + '.pid');
setTimeout(() => process.exit(1), 60000);
if (role === 'pi') {
  const sup = spawnRole([${JSON.stringify(supervisor)}, '--command', ${JSON.stringify(agy)}]);
  let eof = false, code;
  sup.once('exit', status => {
    code = status ?? 1;
    if (eof) process.exit(code);
  });
  process.stdin.resume().once('end', () => {
    eof = true;
    if (late) fs.writeFileSync('eof', '');
    if (code !== undefined) process.exit(code);
  });
} else if (role === 'sup') {
  exitWith(spawnRole([__filename, 'wrapper']));
} else if (role === 'wrapper') {
  const leaf = spawnRole([__filename, 'leaf'], late || process.platform === 'win32');
  if (late) {
    leaf.unref();
    wait('leaf.pid', () => wait('eof', () => process.exit(0)));
  } else exitWith(leaf);
} else {
  wait('release', () => process.exit(0));
}
`,
  );
  return spawn(process.execPath, [worker, "pi"], {
    cwd,
    detached: true,
    stdio: ["pipe", "ignore", "ignore"],
    windowsHide: true,
  });
}

const expectPidGone = (pid: number) => {
  try {
    process.kill(pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return;
    throw error;
  }
  if (process.platform === "win32") {
    throw new Error(`PID ${pid} is still running`);
  }
  // POSIX containers without a reaping PID 1 can retain an exited orphan as a zombie.
  const rows = execFileSync("ps", ["-axo", "pid=,stat="], { encoding: "utf8", timeout: 1000 });
  expect(rows, `PID ${pid} should have exited`).not.toMatch(new RegExp(`^ *${pid} +[^Z\\s]`, "m"));
};

it.each([
  {
    timing: "before capture",
    lateExit: false,
    error: "Could not identify the attached ACP harness",
  },
  { timing: "after timeout", lateExit: true, error: "ACP process tree still running" },
])(
  "recovers Lead dispatch once the ACP subtree vanishes $timing",
  async ({ lateExit, error }) => {
    const dir = files.tempDir();
    const env = stubAgy(dir);
    const proc = spawnLeadAcpTree(dir, env.YAAT_AGY_BIN, lateExit);
    const release = () => fs.writeFileSync(path.join(dir, "release"), "");
    const readPid = (role: string) =>
      Number(fs.readFileSync(path.join(dir, `${role}.pid`), "utf8"));
    try {
      const pids = await vi.waitFor(() => acpRoles.map(readPid), { timeout: 5000 });
      const route = privateAcpRoute();
      const startupModel = { provider: "antigravity-acp", id: "gemini-4-neon" };
      let connections = 0;
      const h = piHarness(files, {
        startupModel,
        models: [startupModel],
        holdPromptReply: true,
        config: { piAntigravityEntryPath: path.join(dir, "agy-acp-supervisor.mjs") },
        options: {
          provider: route.provider,
          env: { ...env, AGY_ACP_CCPA_BASE_URL: undefined },
        },
        connectRpc(transport) {
          if (connections++ > 0) return new PiRpcClient(transport, { requestTimeoutMs: 1500 });
          transport.stdin.once("finish", () => proc.stdin.end());
          // PiSession resolves the actual target. Supply only the test's shorter deadline.
          return new (class extends PiRpcClient {
            override isolateAcp(target?: AcpProcessTarget) {
              return super.isolateAcp(lateExit ? { ...target, timeoutMs: 300 } : target);
            }
          })({ ...transport, child: proc }, { requestTimeoutMs: 1500 });
        },
      });
      const { ws, agent } = makeWorkspace({}, h.session, "antigravity-acp/gemini-4-neon");
      ws.projectLink = { projectId: "proj-repro", role: "lead" };
      const original = "Read fixture.ts with the read tool and quote the value in it.";
      const followUp = "Follow-up message while Lead queue is held";
      await h.session.ensureStarted();
      const client = h.clients[0];
      const prompts = () =>
        h.clients.flatMap((c) => c.wire.filter((frame) => frame.type === "prompt"));
      const sending = ws.sendMessage(original);
      await vi.waitFor(() => expect(prompts().map((f) => f.message)).toEqual([original]));
      const settled = acpFrames.findIndex((frame) => frame.type === "agent_settled");
      for (const frame of acpFrames.slice(0, settled))
        client.event(frame.type === "response" ? { ...frame, id: prompts()[0].id } : frame);
      await sending;
      expect(h.session.dispatchBlocked).toBe(false);
      const [pi, ...subtree] = pids;
      if (!lateExit) {
        release();
        await vi.waitFor(() => subtree.forEach(expectPidGone), { timeout: 5000 });
        expect(process.kill(pi, 0)).toBe(true);
      }
      let isolated: Promise<void> | undefined;
      h.session.on("event", (_event, meta?: SessionEventMeta) => {
        if (meta?.isolation) isolated = meta.isolation.isolated;
      });
      route.observe(stream)({ kind: "interrupted", model: startupModel.id });
      client.event(acpFrames[settled]);
      expect(isolated).toBeDefined();
      await expect(isolated!).rejects.toThrow(error);
      expect(ws.messages.filter((m) => m.kind === "system").at(-1)?.content).toBe(
        "⚠ **A**: ACP process shutdown could not be confirmed. The queue is held; no prompt was sent.",
      );
      const expectHeld = (statuses: string[]) => {
        expect(h.session.runState).toBe("idle");
        expect(h.session.dispatchBlocked).toBe(true);
        expect(ws.messages.filter((m) => m.kind === "user").map((m) => m.status)).toEqual(statuses);
        expect(prompts().map((f) => f.message)).toEqual([original]);
        expect(h.factory).toHaveBeenCalledTimes(1);
      };
      expectHeld(["done"]);
      await expect(h.session.ensureStarted()).rejects.toThrow(
        "ACP process isolation was not confirmed",
      );
      if (lateExit) {
        // While the tracked leaf is still alive, manual follow-ups and Stop must stay held.
        expect(process.kill(pids[3], 0)).toBe(true);
        await ws.sendMessage(followUp);
        expectHeld(["done", "queued"]);
        ws.dequeueNext(agent.id);
        await ws.interruptAll();
        expectHeld(["done", "queued"]);
        release();
        await vi.waitFor(
          () => {
            pids.forEach(expectPidGone);
            expect(proc.exitCode).toBe(0);
          },
          { timeout: 5000 },
        );
        // Once the tracked tree exits, the queued follow-up dispatches on a fresh process.
        await vi.waitFor(
          () => expect(prompts().map((f) => f.message)).toEqual([original, followUp]),
          {
            timeout: 5000,
          },
        );
      } else {
        await vi.waitFor(
          () => {
            pids.forEach(expectPidGone);
            expect(proc.exitCode).toBe(0);
          },
          { timeout: 5000 },
        );
        // Unattended dequeue and Stop preserve the unverified fence; manual send clears it.
        ws.dequeueNext(agent.id);
        await ws.interruptAll();
        expectHeld(["done"]);
        const resending = ws.sendMessage(followUp);
        await vi.waitFor(
          () => expect(prompts().map((f) => f.message)).toEqual([original, followUp]),
          { timeout: 5000 },
        );
        const fresh = h.clients[1];
        for (const frame of acpFrames.slice(0, settled + 1))
          fresh.event(frame.type === "response" ? { ...frame, id: prompts()[1].id } : frame);
        await resending;
      }
      if (lateExit) {
        const fresh = h.clients[1];
        for (const frame of acpFrames.slice(0, settled + 1))
          fresh.event(frame.type === "response" ? { ...frame, id: prompts()[1].id } : frame);
      }
      await vi.waitFor(() =>
        expect(ws.messages.filter((m) => m.kind === "user").map((m) => m.status)).toEqual([
          "done",
          "done",
        ]),
      );
      expect(h.session.dispatchBlocked).toBe(false);
      expect(h.session.runState).toBe("idle");
      expect(h.factory).toHaveBeenCalledTimes(2);
    } finally {
      release();
      proc.stdin.end();
      await vi.waitFor(
        () => {
          expect(proc.exitCode ?? proc.signalCode).not.toBeNull();
          for (const role of acpRoles)
            if (fs.existsSync(path.join(dir, `${role}.pid`))) expectPidGone(readPid(role));
        },
        { timeout: 5000 },
      );
    }
  },
  45000,
);

it("transitions an uncaptured live-Pi fence to unverified on exit without auto-waking queued work", async () => {
  const route = privateAcpRoute();
  const h = acpTurn(route.provider);
  const { ws, agent } = makeWorkspace({}, h.session, "antigravity-acp/gemini-4-neon");
  let piExited = false;
  await ws.sendMessage("A");
  h.ready("A");
  vi.spyOn(h.clients[0].rpc, "isolateAcp").mockImplementationOnce(async () => {
    await h.clients[0].rpc.shutdown();
    throw new AcpProcessStillRunningError(
      () => Promise.resolve(piExited),
      "Pi process did not exit",
      true,
    );
  });
  await ws.sendMessage("B");
  route.observe(stream)({ kind: "interrupted", model: "gemini-4-neon" });
  h.answer("");
  h.settle();
  await vi.waitFor(() =>
    expect(ws.messages.filter((m) => m.kind === "system").at(-1)?.content).toContain(
      "process shutdown could not be confirmed",
    ),
  );
  // While Pi itself is still alive, even manual send must stay held.
  await ws.sendMessage("C");
  expect(h.session.dispatchBlocked).toBe(true);
  expect(h.prompts()).toEqual(["A"]);
  // Once Pi exits without a captured ACP tree, transition to unverified — never auto-wake B/C.
  piExited = true;
  expect(await h.session.recheckIsolation()).toBe(false);
  expect(h.session.dispatchBlocked).toBe(true);
  ws.dequeueNext(agent.id);
  expect(h.prompts()).toEqual(["A"]);
  // An explicit user send now clears the unverified hold and preserves FIFO order (B first).
  await ws.sendMessage("D");
  await vi.waitFor(() => expect(h.prompts()).toEqual(["A", "B"]));
  expect(h.session.dispatchBlocked).toBe(false);
});

function acpTurn(provider: PiProviderAdapter) {
  const h = acpHarness(provider);
  const prompts = () =>
    h.clients.flatMap((c) =>
      c.wire.filter((f) => f.type === "prompt").map((f) => String(f.message)),
    );
  const tool = acpFrames.find((f) => f.type === "tool_execution_start")!;
  const ready = (text: string, progress?: "tool" | "completed") => {
    const { event } = h.clients.at(-1)!;
    event(piFrame("agent_start"));
    event(capturedUserEnd(text));
    if (progress === "tool") event(tool);
    if (progress === "completed") {
      const start = acpFrames.findIndex(
        (f) => f.type === "message_start" && f.message?.role === "assistant",
      );
      acpFrames.slice(start, acpFrames.findIndex((f) => f.type === "turn_end") + 1).forEach(event);
      event(piFrame("message_start", { role: "assistant" }));
    }
  };
  const answer = (text: string) =>
    h.clients.at(-1)!.event({
      ...acpFinal,
      message: { ...acpFinal.message, content: [{ type: "text", text }] },
    });
  const settle = () => h.clients.at(-1)!.event(piFrame("agent_settled"));
  const queueBehind = async (ws: Workspace, text: string, progress?: "tool" | "completed") => {
    ready(text, progress);
    const rpc = h.clients[0].rpc;
    const exited = deferred();
    vi.spyOn(rpc, "isolateAcp").mockImplementation(async () => {
      await exited.promise;
      await rpc.shutdown();
    });
    await ws.sendMessage("B");
    return exited;
  };
  return { ...h, prompts, ready, answer, settle, queueBehind, tool };
}

it("defers ACP settlement until a pending rejection has decoded", async () => {
  const route = privateAcpRoute();
  const h = acpTurn(route.provider);
  const model = "gemini-4-neon";
  await h.session.send("A");
  h.ready("A");
  const current = route.observe(stream);
  const decoded = deferred();
  current({ kind: "decoding", model, drained: decoded.promise });
  h.answer(refusal);
  h.settle();
  expect(h.done).not.toHaveBeenCalled();
  current({ kind: "rejected", model, status: 400, streamMessage: refusal });
  decoded.resolve();
  await vi.waitFor(() => expect(h.done).toHaveBeenCalledOnce());
  expect(h.done.mock.lastCall?.[0]).toMatchObject({
    kind: "error",
    content: "Antigravity ACP stream interrupted (API 400 inside HTTP 200).",
  });
});

function acpQueue(callbacks: Partial<WorkspaceCallbacks> = {}) {
  const route = privateAcpRoute();
  const h = acpTurn(route.provider);
  const { ws, agent } = makeWorkspace(callbacks, h.session, "antigravity-acp/gemini-4-neon");
  const cut = (text = "") => {
    route.observe(stream)({ kind: "interrupted", model: "gemini-4-neon" });
    h.answer(text);
  };
  return { ...h, ws, agent, cut, observe: route.observe };
}

it.each(["reload", "send"])("keeps queued work isolated after a failed %s", async (action) => {
  let rejectSave = false;
  const h = acpQueue({
    onSaveNow() {
      if (rejectSave) throw Error("save failed");
    },
  });
  await h.ws.sendMessage("A");
  const exit = await h.queueBehind(h.ws, "A");
  h.cut();
  h.settle();
  exit.reject(Error("Could not identify the attached ACP harness"));
  await vi.waitFor(() =>
    expect(h.ws.messages.at(-1)?.content).toContain("process shutdown could not be confirmed"),
  );
  if (action === "reload") {
    await expect(h.session.reload()).rejects.toThrow("Pi reload is unavailable");
  } else {
    rejectSave = true;
    await expect(h.ws.sendMessage("C")).rejects.toThrow("save failed");
    rejectSave = false;
  }
  h.ws.dequeueNext(h.agent.id);
  expect(h.session.dispatchBlocked).toBe(true);
  expect(h.ws.messages.filter((m) => m.kind === "user").map((m) => m.status)).toEqual([
    "done",
    "queued",
  ]);
  expect(h.prompts()).toEqual(["A"]);
});

it("replays a refused scheduled input once and automatically releases B after an empty cut", async () => {
  let now = Date.now();
  const schedules = new ScheduleStore(files.tempDir(), { now: () => now, onWake() {} });
  files.cleanup.push(() => schedules.close());
  const h = acpQueue({ schedules });
  schedules.create({
    workspaceId: h.ws.id,
    text: "A",
    trigger: { kind: "once", runAt: now + 1 },
    createdBy: "user",
  });
  now++;
  h.ws.dequeueNext(h.agent.id);
  const original = "[Scheduled follow-up]\nA";
  await vi.waitFor(() => expect(h.prompts()).toEqual([original]));
  const exited = await h.queueBehind(h.ws, original);
  h.observe(stream)({
    kind: "rejected",
    model: "gemini-4-neon",
    status: 400,
    streamMessage: refusal,
  });
  h.answer(refusal);
  h.settle();
  expect(h.ws.messages.find((m) => m.status === "error")?.content).toBe(refusal);
  expect(h.done.mock.lastCall?.[0]).not.toHaveProperty("networkFailure");
  expect(h.ws.messages.some((m) => m.kind === "system" && /limit|quota/i.test(m.content))).toBe(
    false,
  );
  expect(h.ws.pendingRetryCount).toBe(0);
  expect(h.prompts()).toEqual([original]);
  exited.resolve();
  await vi.waitFor(() => expect(h.prompts()).toEqual([original, original]));
  expect(h.ws.messages.find((m) => m.content === "B")?.status).toBe("queued");
  h.ready(original);
  h.cut();
  h.settle();
  expect(h.ws.messages.filter((m) => m.status === "error").at(-1)?.content).toBe("");
  await vi.waitFor(() => expect(h.prompts()).toEqual([original, original, "B"]));
  expect(
    h.ws.messages
      .flatMap((m) => m.events ?? [])
      .some((e) => e.content.includes("no further retry")),
  ).toBe(true);
});

it("dispatches B after the ACP process exits without retrying the unfinished tool", async () => {
  const h = acpQueue();
  await h.ws.sendMessage("A");
  const exit = await h.queueBehind(h.ws, "A", "tool");
  h.cut(refusal);
  h.settle();
  const failed = h.ws.messages.find((m) => m.status === "error")!;
  expect(failed.content).toContain(refusal);
  expect(failed.events?.find((e) => e.kind === "error")?.content).toContain("Verify its effects");
  expect(failed.events?.filter((e) => e.kind === "tool_use").map((e) => e.toolResult)).toEqual([
    undefined,
  ]);
  h.ws.dequeueNext(h.agent.id);
  expect(h.prompts()).toEqual(["A"]);
  exit.resolve();
  await vi.waitFor(() => expect(h.prompts()).toEqual(["A", "B"]));
});

it("publishes and persists an interrupted stream before continuing on a fresh process", async () => {
  const base = files.tempDir();
  fs.writeFileSync(path.join(base, "config.toml"), "");
  vi.stubEnv("HOME", base);
  const partial = "The first half of the reply";
  const received = deferred();
  const bytes = `data: ${JSON.stringify({ response: { candidates: [{ content: { parts: [{ text: partial, thoughtSignature: "x".repeat(145000) }] } }] } })}\n\n`;
  const { proxy } = await proxyFixture(
    (_req, res) => {
      res.write(bytes);
      void received.promise.then(() => res.destroy());
    },
    { baseDir: base },
  );
  const h = acpTurn(new PiProviderAdapter(proxy));
  vi.spyOn(LocalHost.prototype, "restoreSession").mockReturnValue(h.session);
  vi.spyOn(LocalHost.prototype, "discoverPiModels").mockResolvedValue([]);
  const state = makeWorkspace().ws.getState();
  saveWorkspace(base, state);
  saveIndex(base, [state.id]);
  closeHistory(base);
  await using live = await startSeededServer(base);
  const ws = live.server["registry"].root(state.id)!;
  live.send({ type: "load_messages", workspaceId: ws.id });
  await live.next("workspace_messages");
  await ws.sendMessage("A");
  const first = h.clients[0];
  const exit = await h.queueBehind(ws, "A", "completed");
  const url = h.factory.mock.calls[0][0].env!.YAAT_CCPA_ROUTE_URL!;
  const reader = (await postOp(url, stream, { model: "gemini-4-neon" })).body!.getReader();
  let size = 0;
  while (size < bytes.length) size += (await reader.read()).value!.length;
  received.resolve();
  await expect(reader.read()).rejects.toThrow();
  h.answer(partial);
  h.settle();
  expect((await postOp(url, stream, { model: "gemini-4-neon" })).status).toBe(410);
  const fresh = await connectClient(live.port);
  const snapshot = async () => {
    fresh.send({ type: "load_messages", workspaceId: ws.id });
    return (await fresh.next("workspace_messages")).messages as Message[];
  };
  const rows = await snapshot();
  const a = rows.find((m) => m.status === "error")!,
    b = rows.find((m) => m.content === "B")!;
  expect(b.status).toBe("queued");
  expect(a.content).toContain(partial);
  expect(a.events?.filter((e) => e.kind === "tool_use")).toHaveLength(1);
  const banner = a.events!.find((e) => e.kind === "error")!;
  // The snapshot reply and the live frames travel on separate sockets.
  await vi.waitFor(() => {
    expect(live.all("new_message").map((f) => f.message)).toContainEqual(
      expect.objectContaining({ id: b.id, status: b.status, queuedFor: b.queuedFor }),
    );
    const terminal = live.all("message_done").filter((f) => f.messageId === a.id);
    expect(terminal).toHaveLength(1);
    expect(terminal[0]).toMatchObject({ status: a.status, content: a.content });
    expect((terminal[0].events as NonNullable<Message["events"]>).map(summarizeEvent)).toEqual(
      a.events,
    );
    expect(
      live
        .all("stream_event")
        .filter((f) => f.messageId === a.id)
        .map((f) => f.event),
    ).toContainEqual(expect.objectContaining({ kind: "error", content: banner.content }));
  });
  expect(h.prompts()).toEqual(["A"]);
  exit.resolve();
  await vi.waitFor(() => expect(h.prompts()).toHaveLength(2));
  const retry = h.prompts()[1];
  expect(retry).toContain("Do not repeat completed actions");
  const resuming = await snapshot();
  expect(resuming.find((m) => m.id === b.id)?.status).toBe("queued");
  const notice = resuming.find((m) => m.content.startsWith("↻"))!;
  await vi.waitFor(() =>
    expect(live.all("new_message").map((f) => f.message)).toContainEqual(notice),
  );
  // The pong fences earlier frames on the live socket before checking for absence.
  live.send({ type: "ping" });
  await live.next("pong");
  expect(live.all("message_done").some((f) => f.messageId === b.id)).toBe(false);
  h.ready(retry);
  h.answer("done");
  h.settle();
  await vi.waitFor(() => expect(h.prompts()).toEqual(["A", retry, "B"]));
  first.rpc.emit(
    "event",
    acpFrames.find((f) => f.type === "tool_execution_end")!,
  );
  first.rpc.emit("event", h.tool);
  h.ready("B");
  h.answer("done");
  h.settle();
  const ended = await snapshot();
  expect(ended.find((m) => m.id === a.id)).toEqual(a);
  expect(
    ended
      .filter((m) => m.replyTo === b.id)
      .map((m) => m.events?.filter((e) => e.kind === "tool_use" || e.kind === "tool_result")),
  ).toEqual([[]]);
  expect(
    historyOf(base)
      .load(ws.id)
      .find((m) => m.id === a.id),
  ).toMatchObject({ content: a.content, status: a.status });
});

it.each([404, 504])("preserves the primary ACP HTTP %s after cumulative tool usage", (code) => {
  const { provider, observe } = privateAcpRoute();
  const model = "gemini-4-neon";
  const variant = model + "-high";
  provider.bind({});
  provider.begin("antigravity-acp", model, [variant]);
  observe(stream)(ccpaObservation(stream, variant, code, {}));
  observe(stream)(ccpaObservation(stream, "gemini-2.5-flash-lite", 200, {}));
  const recorded = acpFinal.message as unknown as AssistantMessage;
  expect(
    provider.classify({
      ...recorded,
      model,
      content: [{ type: "text", text: refusal }],
      usage: { ...recorded.usage, input: 47079, output: 11606, totalTokens: 58685 },
    }),
  ).toEqual({ error: `Antigravity ACP request failed (HTTP ${code}).`, refusalText: refusal });
});

it("persists one threshold budget failure across tool steps and reports overflow and manual attempts", async () => {
  const base = files.tempDir();
  fs.writeFileSync(path.join(base, "config.toml"), "");
  const h = piHarness(files);
  vi.spyOn(LocalHost.prototype, "restoreSession").mockReturnValue(h.session);
  vi.spyOn(LocalHost.prototype, "discoverPiModels").mockResolvedValue([]);
  const state = makeWorkspace().ws.getState();
  saveWorkspace(base, state);
  saveIndex(base, [state.id]);
  closeHistory(base);
  await using live = await startSeededServer(base);
  const ws = live.server["registry"].root(state.id)!;
  const load = { type: "load_messages", workspaceId: ws.id } as const;
  live.send(load);
  await live.next("workspace_messages");
  await ws.sendMessage("A");
  h.emit(piFrame("agent_start"));
  h.emit(capturedUserEnd("A"));
  const frames = fs
    .readFileSync(path.join(__dirname, "fixtures/pi-compact-budget.jsonl"), "utf8")
    .trim()
    .split("\n");
  for (const frame of frames) h.emit(JSON.parse(frame) as object);
  h.emit(piFrame("agent_settled"));
  await live.next("message_done");
  const fresh = await connectClient(live.port);
  fresh.send(load);
  const rows = (await fresh.next("workspace_messages")).messages as Message[];
  const banners = rows.flatMap((m) => m.events ?? []).filter((e) => e.kind === "compact");
  const failed = banners.filter((e) => e.phase === "failed");
  expect(failed).toHaveLength(3);
  for (const [i, reason] of ["threshold", "overflow", "manual"].entries()) {
    expect(failed[i].content).toContain(reason);
    expect(failed[i].content).toContain("ACP replay budget");
  }
  expect(banners.filter((e) => e.phase === "started")).toHaveLength(3);
  expect(
    live
      .all("stream_event")
      .map((f) => f.event as StreamEvent)
      .filter((e) => e.kind === "compact")
      .map(summarizeEvent),
    "live",
  ).toEqual(banners);
  live.server["residency"].flush(ws.id);
  expect(
    historyOf(base)
      .load(ws.id)
      .flatMap((m) => m.events ?? [])
      .filter((e) => e.kind === "compact")
      .map(summarizeEvent),
    "disk",
  ).toEqual(banners);
});
