import { execFileSync } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { createConnection } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { WebSocket } from "ws";
import { expect, it, vi } from "vitest";
import { trackAcceptanceProcesses } from "../../../scripts/capture-child";
import {
  TRACE_MAX_BYTES,
  TRACE_MAX_EVENTS,
  traceBytes,
  type TracePage,
} from "../../../shared/subagent-trace";
import { lsofBinary } from "../lsof";
import type { ProjectManager } from "../../src/project/manager";
import { ReportJournalStore } from "../../src/project/report-journal";
import type { Project } from "../../src/project/store";
import { Server } from "../../src/server/server";
import { LocalHost } from "../../src/session/host";
import { PanelBridge } from "../../src/session/panel-bridge";
import { PiRpcClient } from "../../src/session/pi-rpc";
import { PiSession } from "../../src/session/pi";
import { discoverLocalPiPackages } from "../../src/session/pi-agent-home";
import { prepareControlledPiAgentHome } from "../../../scripts/fixtures/pi-test-home";
import type { StreamEvent, UiDialogRequest } from "../../src/session/types";
import { HistoryService } from "../../src/workspace/history-service";
import { historyFile, historyIndexFile } from "../../src/workspace/state";
import type { Message, Workspace, WorkspaceInfo } from "../../src/workspace/workspace";
import { localPiBinary, localPiSdkAnchor } from "../local-pi";

const model = "pi-e2e/scenario";
const markerA = "e2ealphaneedle";
const markerB = "e2ebetaneedle";
const foregroundA = "e2eforegroundalpha";
const foregroundB = "e2eforegroundbeta";
const note = { slug: "design", content: "pi-e2e note body", expected_version: null };

function writeScenario(file: string, gates: string, subagents: string) {
  const sdk = createRequire(localPiSdkAnchor!)
    .resolve.paths("@earendil-works/pi-ai")
    ?.map((dir) => path.join(dir, "@earendil-works/pi-ai", "package.json"))
    .find((file) => fs.existsSync(file));
  if (!sdk) throw new Error("The Pi installation does not contain @earendil-works/pi-ai");
  const pkg = JSON.parse(fs.readFileSync(sdk, "utf8")) as { exports: { ".": { import: string } } };
  const piAi = pathToFileURL(path.resolve(path.dirname(sdk), pkg.exports["."].import)).href;
  fs.writeFileSync(
    file,
    `import fs from "node:fs";
import path from "node:path";
import { createAssistantMessageEventStream } from ${JSON.stringify(piAi)};

const gates = ${JSON.stringify(gates)};
const modelId = ${JSON.stringify(model)};
const note = ${JSON.stringify(note)};
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const call = (name, args) => ({ name, args });
export default function (pi) {
  pi.registerTool({name:"hold_fixture",label:"Hold",description:"Wait for the offline test gate",parameters:{type:"object",properties:{gate:{type:"string"}},required:["gate"]},async execute(_id,{gate},signal){
    if(!["foregrounda","reconcilea"].includes(gate)) throw Error("Unexpected fixture gate");
    const deadline=Date.now()+45000;
    while(!signal?.aborted && !fs.existsSync(path.join(gates,gate)) && Date.now()<deadline) await pause(30);
    return {content:[{type:"text",text:"gate released"}],details:{}};
  }});
  let selected;
  if (!process.env.PI_SUBAGENT_CHILD) {
    let registration;
    pi.on("session_start", async (_event, ctx) => {
      const { registerRequiredChildExtensions } = await import(${JSON.stringify(pathToFileURL(path.join(subagents, "bundle/required-child-extensions.js")).href)});
      registration = registerRequiredChildExtensions({ sessionId: ctx.sessionManager.getSessionId(), extensions: [{ id:"pi-e2e", path:${JSON.stringify(file)} }] });
    });
    pi.on("session_shutdown", () => registration?.dispose());
  }
  pi.on("before_agent_start", async (event, ctx) => {
    const dialog = /pi-e2e-dialog-(click|timeout)/.exec(event.prompt)?.[1];
    if (dialog) selected = await ctx.ui.select(dialog, ["red", "blue"], { timeout: dialog === "click" ? 5000 : 400 });
  });
  pi.registerProvider("pi-e2e", {
    baseUrl: "http://127.0.0.1", apiKey: "fixture", api: "pi-e2e-api",
    models: [{ id: "scenario", name: "Pi E2E", reasoning: false, input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 4096 }],
    streamSimple(model, context, options) {
      const stream = createAssistantMessageEventStream();
      void Promise.resolve().then(async () => {
        const messages = context.messages;
        const text = (m) => typeof m.content === "string" ? m.content : (m.content ?? []).map((c) => c.text ?? "").join("\\n");
        // Pi can append user-role subagent notices after a real prompt in the same model call.
        // Do not hide that prompt, or replay it on a later notice-only wakeup.
        const completed = messages.findLastIndex((m) => m.role === "assistant" && m.stopReason === "stop");
        const last = messages.findLastIndex((m, i) => i > completed && m.role === "user" && !text(m).startsWith("<pi_subagents_notice "));
        const prompt = last < 0 ? "" : text(messages[last]);
        const count = messages.slice(last + 1).filter((m) => m.role === "toolResult").length;
        const child = /pi-e2e-child:(\\w+):(\\w+)/.exec(prompt);
        let step;
        let reply = "pi-e2e-ready";
        if (child) {
          const [, gate, marker] = child;
          const seenFile = path.join(gates, "seen-" + gate);
          if (!count) fs.appendFileSync(seenFile, marker + "\\n");
          if ((gate === "foregrounda" || gate === "reconcilea") && count === 0) {
            step = call("hold_fixture", { gate });
          } else {
            const deadline = Date.now() + 45000;
            if (gate === "Bunknown") pi.sendMessage({customType:"steer-test-notice",content:"background-notice-survived",display:true}, { triggerTurn:true });
            while (!options?.signal?.aborted && !fs.existsSync(path.join(gates, gate)) && Date.now() < deadline) await pause(30);
            reply = fs.existsSync(path.join(gates, gate)) ? marker : "gate-not-released";
          }
        } else if (prompt === "pi-e2e-hold-parent") {
          fs.writeFileSync(path.join(gates, "parent-started"), "");
          const deadline = Date.now() + 45000;
          while (!options?.signal?.aborted && !fs.existsSync(path.join(gates, "parent-release")) && Date.now() < deadline) await pause(30);
          reply = "pi-e2e-parent-released";
        } else if (messages.some((m) => text(m).includes("background-notice-survived")) && !fs.existsSync(path.join(gates,"notice-received"))) {
          fs.writeFileSync(path.join(gates,"notice-received"), "");
        } else if (prompt.includes("pi-e2e-lead-plan")) {
          const steps = [call("write_objective", {id:"pi-e2e/suite", title:"Pi E2E", goal:"run scenario"}),
            call("add_items", {objective_id:"pi-e2e/suite", tasks:["exercise Pi Worker"]}),
            call("start_session", {title:"Pi Worker", cwd:".", task:"pi-e2e-worker-notes", model:modelId, objective_id:"pi-e2e/suite", task_id:"t1"})];
          step = steps[count]; reply = "pi-e2e-lead-planned";
        } else if (prompt.includes("pi-e2e-worker-notes")) {
          const steps = [call("write_note", note), call("read_note", {slug:note.slug}), call("list_notes", {}),
            call("write_note", {...note, content:"stale write"})];
          step = steps[count]; reply = "pi-e2e-worker-noted";
        } else if (prompt.includes("pi-e2e-finish")) {
          if (!count) step = call("finish_task", {summary:"pi-e2e-worker-report", context:"reviewed by scenario"});
          reply = "pi-e2e-worker-finished";
        } else if (prompt.includes("pi-e2e-worker-report")) {
          reply = "pi-e2e-lead-acknowledged";
        } else if (prompt.includes("pi-e2e-dialog-")) {
          reply = "pi-e2e-selected:" + (selected ?? "cancelled");
        } else if (prompt.includes("pi-e2e-launch:")) {
          const mode = /pi-e2e-launch:(\\w+)/.exec(prompt)[1];
          const task = (suffix, marker) => ({ agent: "pi-e2e-child", task: "pi-e2e-child:" + mode + suffix + ":" + marker, model:modelId });
          if (!count) {
            const pair = mode === "foreground"
              ? [${JSON.stringify(foregroundA)}, ${JSON.stringify(foregroundB)}]
              : mode === "reconcile"
                ? [${JSON.stringify(markerA)}, ${JSON.stringify(markerB)}]
                : ["e2e" + mode + "alpha", "e2e" + mode + "beta"];
            const args = mode === "foreground" ? { async:false, tasks:[task("a", pair[0]), task("b", pair[1])] } :
              { async:true, tasks:[task("a", pair[0]), task("b", pair[1])] };
            step = call("subagent", args);
          }
          reply = "pi-e2e-launch-returned:" + mode;
        }
        const content = step ? [{type:"toolCall", id:crypto.randomUUID(), name:step.name, arguments:step.args}] : [{type:"text", text:reply}];
        const message = {role:"assistant", content, api:model.api, provider:model.provider, model:model.id,
          usage:{ input:0, output:0, cacheRead:0, cacheWrite:0, totalTokens:0, cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},
          stopReason:step ? "toolUse" : "stop", timestamp:Date.now()};
        stream.push({type:"start", partial:message});
        stream.push({type:"done", reason:message.stopReason, message});
        stream.end();
      });
      return stream;
    },
  });
}
`,
  );
}

interface Frame extends Partial<Pick<TracePage, "revision" | "prompt" | "result" | "unavailable">> {
  type: string;
  workspaceId?: string;
  agentId?: string;
  workspace?: WorkspaceInfo;
  project?: Project & { objectives: Array<{ tasks: Array<{ state: string }> }> };
  dialog?: UiDialogRequest;
  requestId?: string | number;
  messageId?: string;
  taskId?: string;
  events?: StreamEvent[];
  event?: StreamEvent;
  state?: string;
  status?: string;
  content?: string;
  message?: { id: string; content?: string; status?: string };
  messages?: Message[];
  models?: Array<{ id: string }>;
}

function listeningPorts() {
  try {
    return execFileSync(
      lsofBinary(),
      ["-nP", "-a", "-p", String(process.pid), "-iTCP", "-sTCP:LISTEN", "-Fn"],
      { encoding: "utf8", timeout: 1000 },
    )
      .split("\n")
      .flatMap((line) => (/^n.*:(\d+)$/.test(line) ? [Number(line.split(":").at(-1))] : []));
  } catch (error) {
    if ((error as { status?: number }).status === 1) return [];
    throw error;
  }
}

async function verifyPortClosed(port: number) {
  await new Promise<void>((resolve, reject) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    socket.setTimeout(500, () => {
      socket.destroy();
      reject(new Error(`Port ${port} probe timed out`));
    });
    socket.once("connect", () => {
      socket.destroy();
      reject(new Error(`Port ${port} still accepts connections`));
    });
    socket.once("error", (error: NodeJS.ErrnoException) =>
      error.code === "ECONNREFUSED" ? resolve() : reject(error),
    );
  });
}

const subagents = localPiBinary && discoverLocalPiPackages().piSubagentsRoot;

it.skipIf(!process.env.CI && !process.env.PI_BINARY && !subagents)(
  "runs a deterministic scenario against real WebSocket, Pi RPC and pi-subagents",
  runDeterministicPiScenario,
  180_000,
);

async function runDeterministicPiScenario() {
  if (!localPiBinary)
    throw new Error("Pi E2E requires the pi binary (@earendil-works/pi-coding-agent) on PATH");
  if (!subagents) throw new Error("Pi E2E requires a local pi-subagents installation");
  const bridgeExtension = fs.realpathSync(
    path.resolve(__dirname, "../../../dist/pi-extension.mjs"),
  );
  const basePorts = listeningPorts();
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "yaat-pi-e2e-")));
  const home = prepareControlledPiAgentHome({
    mode: "test-synthetic",
    sourceAgentDir: root,
    packages: [subagents],
  });
  const dirs = [root, home.piAgentDir, home.geminiHome!, home.env.PI_SUBAGENTS_TEMP_ROOT];
  const tracker = trackAcceptanceProcesses(dirs);
  const ports = new Set<number>();
  let server: Server | undefined;
  let ws: WebSocket | undefined;
  const searches: Array<{ session: string; marker: string; taskId: string }> = [];
  const failures: unknown[] = [];
  let jobsChanged = 0;
  let muteJobsChanged = false;
  let reconnect: (() => Promise<void>) | undefined;
  const captureDir = process.env.PI_CAPTURE_SCENARIO;
  const capturePanel = (entry: object) => {
    if (captureDir)
      fs.appendFileSync(path.join(captureDir, "panel.ndjson"), JSON.stringify(entry) + "\n", {
        mode: 0o600,
      });
  };
  const collectFailure = async (run: () => unknown) => {
    try {
      await run();
    } catch (error) {
      failures.push(error);
    }
  };
  try {
    const data = path.join(root, "data");
    const plain = path.join(root, "plain");
    const repo = path.join(root, "repo");
    const gates = path.join(root, "gates");
    for (const dir of [data, plain, repo, gates]) fs.mkdirSync(dir);
    execFileSync("git", ["init", "-q", repo], {
      env: {
        ...process.env,
        HOME: root,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
      },
    });
    const extension = path.join(home.piAgentDir, "extensions", "scenario.ts");
    fs.mkdirSync(path.dirname(extension));
    writeScenario(extension, gates, subagents);
    const subagentConfig = path.join(home.piAgentDir, "extensions", "subagent");
    fs.mkdirSync(subagentConfig);
    fs.writeFileSync(
      path.join(subagentConfig, "config.json"),
      JSON.stringify({
        asyncByDefault: false,
        disabledFeatures: ["workflow-scripts"],
        toolActivation: "eager",
      }),
    );
    fs.writeFileSync(
      home.settingsPath,
      JSON.stringify({
        packages: [subagents],
        defaultProvider: "pi-e2e",
        defaultModel: "scenario",
        defaultProjectTrust: "always",
        enabledModels: [model],
      }),
    );
    const agentDir = path.join(home.piAgentDir, "agents");
    fs.mkdirSync(agentDir);
    fs.writeFileSync(
      path.join(agentDir, "pi-e2e-child.md"),
      `---\nname: pi-e2e-child\ndescription: Deterministic Pi test child\nextensions: []\ntools: read, hold_fixture\n---\nFollow the acceptance scenario.\n`,
    );
    fs.writeFileSync(
      path.join(data, "config.toml"),
      `[pi]\noffline = true\npackages = [${JSON.stringify(subagents)}]\ndefault_model = "${model}"\n`,
    );
    vi.stubEnv("AGENT_TEAM_HOST", "127.0.0.1");
    vi.stubEnv("GIT_CONFIG_GLOBAL", "/dev/null");
    vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
    const spawn = PiRpcClient.spawn.bind(PiRpcClient);
    vi.spyOn(PiRpcClient, "spawn").mockImplementation((options) => {
      const rpc = spawn({
        ...options,
        env: {
          ...options?.env,
          ...home.env,
          HOME: root,
          XDG_CONFIG_HOME: path.join(root, "config"),
          XDG_CACHE_HOME: path.join(root, "cache"),
          XDG_DATA_HOME: path.join(root, "share"),
          XDG_STATE_HOME: path.join(root, "state"),
          TMPDIR: root,
        },
      });
      const emit = rpc.emit.bind(rpc);
      // A missed native notice must not hide completion when the v1 status is fetched.
      vi.spyOn(rpc, "emit").mockImplementation((name, ...args: unknown[]) => {
        const event = args[0] as { message?: { customType?: string } } | undefined;
        if (muteJobsChanged && name === "event" && event?.message?.customType === "subagent-notify")
          return true;
        return emit(name, ...args);
      });
      rpc.on("stderr", (text: string) => {
        if (!text.startsWith("Warning: No project session found with id")) console.error(text);
      });
      expect(options?.args).toContain(bridgeExtension);
      rpc.on("event", (event: { type?: string; toolName?: string }) => {
        if (captureDir && event.toolName === "subagent") capturePanel({ frame: event });
        if (event.type === "extension_error") console.error(event);
      });
      return rpc;
    });
    const isolate = {
      piBinary: localPiBinary,
      piArgs: ["-e", extension],
      piAgentDir: home.piAgentDir,
      piBridgeExtensionPath: bridgeExtension,
    };
    // The production LocalHost constructs every PiSession; inject only the test home.
    // Preserve the actual receiver when calling the original methods below.
    // eslint-disable-next-line @typescript-eslint/unbound-method
    const discover = LocalHost.prototype.discoverPiModels;
    vi.spyOn(LocalHost.prototype, "discoverPiModels").mockImplementation(function (
      this: LocalHost,
      config,
    ) {
      return discover.call(this, { ...config, ...isolate });
    });
    // eslint-disable-next-line @typescript-eslint/unbound-method
    const create = LocalHost.prototype.createSession;
    vi.spyOn(LocalHost.prototype, "createSession").mockImplementation(function (
      this: LocalHost,
      id,
      config,
    ) {
      expect(config.backend).toBe("pi");
      return create.call(this, id, { ...config, ...isolate });
    });
    // Observe the actual authenticated stream and RPC operations; keep the extension real.
    // eslint-disable-next-line @typescript-eslint/unbound-method
    const listen = PanelBridge.prototype.listen;
    vi.spyOn(PanelBridge.prototype, "listen").mockImplementation(async function (
      this: PanelBridge,
    ) {
      const address = await listen.call(this);
      ports.add(address.port);
      return address;
    });
    // eslint-disable-next-line @typescript-eslint/unbound-method
    const register = PanelBridge.prototype.registerSession;
    vi.spyOn(PanelBridge.prototype, "registerSession").mockImplementation(function (
      this: PanelBridge,
      options,
    ) {
      return register.call(this, {
        ...options,
        onOp(op) {
          if (op.kind === "jobs_changed") {
            capturePanel(op);
            jobsChanged++;
            if (muteJobsChanged && op.completion) {
              reconnect = options.onReconnect;
              return;
            }
          }
          return options.onOp?.(op);
        },
      });
    });
    const request = vi.spyOn(PanelBridge.prototype, "request");
    const requestsSince = (since: number, method: string) =>
      request.mock.calls
        .slice(since)
        .filter(([, call]) => call.kind === "subagents" && call.method === method);
    const statusSince = async (since: number) => {
      const statuses = request.mock.calls.flatMap(([, call], index) =>
        index >= since && call.kind === "subagents" && call.method === "status"
          ? [request.mock.results[index].value as Promise<unknown>]
          : [],
      );
      const replies = await Promise.all(statuses);
      expect(replies).toContainEqual(
        expect.objectContaining({
          asyncSnapshot: expect.objectContaining({
            kind: "pi-subagents.async-status-snapshot",
            version: 1,
          }) as unknown,
        }),
      );
      for (const result of replies) capturePanel({ kind: "status", result });
    };
    server = new Server(0, data, data);
    const port = await server.listening;
    ports.add(port);
    const frames: Frame[] = [];
    const connect = async () => {
      ws = new WebSocket(`ws://127.0.0.1:${port}`);
      ws.on("message", (raw: Buffer) => frames.push(JSON.parse(raw.toString()) as Frame));
      await once(ws, "open");
    };
    await connect();
    const wire = (payload: object) => ws!.send(JSON.stringify(payload));
    const seen = (type: string, predicate: (f: Frame) => boolean = () => true, since = 0) =>
      vi.waitFor(
        () => {
          const frame = frames.slice(since).find((f) => f.type === type && predicate(f));
          if (!frame)
            throw new Error(
              `Missing ${type}; recent frames: ${JSON.stringify(frames.slice(-8)).slice(-3000)}`,
            );
          return frame;
        },
        { timeout: 20000, interval: 25 },
      );
    expect(
      (await seen("init")).models?.some((entry) => entry.id === model),
      "synthetic model was not discovered",
    ).toBe(true);
    wire({ type: "create_project", name: "Plain Pi E2E", root: null, cwd: plain, model });
    wire({ type: "create_project", name: "Git Pi E2E", root: repo, model });
    const plainProject = (await seen("project_updated", (f) => f.project?.name === "Plain Pi E2E"))
      .project!;
    const gitProject = (await seen("project_updated", (f) => f.project?.name === "Git Pi E2E"))
      .project!;
    expect(plainProject.root).toBeNull();
    expect(gitProject.root).toBe(repo);
    expect(plainProject.id).not.toBe(gitProject.id);
    expect(plainProject.leadWorkspaceId).not.toBe(gitProject.leadWorkspaceId);
    const lead = plainProject.leadWorkspaceId!;
    const internal = server as unknown as {
      workspaces: Map<string, Workspace>;
      projects: ProjectManager;
    };
    const workspace = (id: string) => internal.workspaces.get(id)!;
    const session = (id: string) => workspace(id).resolveAgent()!.session as PiSession;
    const prompt = (id: string, content: string) =>
      wire({ type: "send_message", workspaceId: id, content });
    const done = (id: string, content: string) =>
      seen("message_done", (f) => f.workspaceId === id && f.content?.includes(content) === true);
    prompt(gitProject.leadWorkspaceId!, "pi-e2e-git-ready");
    await done(gitProject.leadWorkspaceId!, "pi-e2e-ready");
    prompt(lead, "pi-e2e-lead-plan");
    await done(lead, "pi-e2e-lead-planned");
    const worker = [...internal.workspaces.values()].find(
      (w) => w.projectLink?.projectId === plainProject.id && w.projectLink.role === "worker",
    )!.id;
    await done(worker, "pi-e2e-worker-noted");
    const results = frames
      .filter((f) => f.workspaceId === worker && f.event?.kind === "tool_result")
      .map((f) => f.event!);
    const writes = results.filter((r) => r.toolName?.includes("write_note"));
    expect(writes.map(({ isError }) => isError)).toEqual([false, true]);
    expect(writes[0].content).toMatch(/[a-f0-9]{16}/);
    expect(writes[1].content).toMatch(/version conflict/i);
    expect(results.find((r) => r.toolName?.includes("read_note"))?.content).toContain(note.content);
    expect(results.find((r) => r.toolName?.includes("list_notes"))?.content).toContain(note.slug);
    await seen(
      "workspace_updated",
      (f) => f.workspace?.id === worker && f.workspace.awaitsUser === true,
    );
    console.log("Pi E2E: separate Git/no-Git projects, real Worker, versioned notes passed");
    for (const kind of ["click", "timeout"]) {
      const offset = frames.length;
      const piResolution = once(session(lead), "ui_dialog_resolved");
      prompt(lead, `pi-e2e-dialog-${kind}`);
      const dialog = (await seen("ui_dialog_request", (f) => f.dialog?.title === kind, offset))
        .dialog!;
      expect(dialog.options).toEqual(["red", "blue"]);
      await seen(
        "workspace_updated",
        (f) => f.workspace?.id === lead && f.workspace.awaitsUser === true,
        offset,
      );
      if (kind === "click") wire({ type: "ui_dialog_response", ...dialog, value: "blue" });
      await seen("ui_dialog_resolved", (f) => f.requestId === dialog.requestId, offset);
      expect(await piResolution).toEqual([
        expect.objectContaining({ requestId: dialog.requestId, cancelled: kind === "timeout" }),
      ]);
      await done(lead, `pi-e2e-selected:${kind === "click" ? "blue" : "cancelled"}`);
      expect(session(lead).pendingUiDialogs).toEqual([]);
    }
    console.log("Pi E2E: blocking select click and timeout passed");
    const openGate = (...names: string[]) => {
      for (const name of names) fs.writeFileSync(path.join(gates, name), "");
    };
    const waitForFiles = (names: string[], timeout?: number) =>
      vi.waitFor(
        () => {
          for (const name of names) expect(fs.existsSync(path.join(gates, name)), name).toBe(true);
        },
        timeout === undefined ? undefined : { timeout },
      );
    const queuedMessage = async (content: string, since: number) =>
      (
        await seen(
          "new_message",
          (f) => f.message?.content === content && f.message.status === "queued",
          since,
        )
      ).message!;
    const replyDone = (content: string, since: number) =>
      seen("message_done", (f) => f.workspaceId === lead && f.content === content, since);
    const gateEntered = (gate: string) => waitForFiles([`seen-${gate}`], 8000);
    for (const outcome of ["delivered", "preclaim", "unknown"]) {
      const since = frames.length;
      const before = session(lead).usage.turns;
      prompt(lead, `pi-e2e-child:A${outcome}:initial`);
      await gateEntered(`A${outcome}`);
      // The provider gate is still held. Verify the native append without a panel-side checkpoint.
      const state = session(lead).getState();
      const native = fs
        .readFileSync(state.sessionFile!, "utf8")
        .trim()
        .split("\n")
        .map(
          (line) =>
            JSON.parse(line) as {
              type: string;
              id: string;
              message?: { role: string; content: unknown };
            },
        );
      expect(native[0]).toMatchObject({ type: "session", id: state.sessionId });
      expect(
        native.some(
          (e) =>
            e.message?.role === "user" &&
            JSON.stringify(e.message.content).includes(`pi-e2e-child:A${outcome}:initial`),
        ),
      ).toBe(true);
      const follow = `pi-e2e-child:B${outcome}:reply${outcome}`;
      prompt(lead, follow);
      const queued = await queuedMessage(follow, since);
      if (outcome === "delivered") {
        prompt(lead, "pi-e2e-child:Cdelivered:thirdreply");
        await queuedMessage("pi-e2e-child:Cdelivered:thirdreply", since);
      }
      if (outcome === "preclaim") wire({ type: "interrupt", workspaceId: lead });
      else openGate(`A${outcome}`);
      await gateEntered(`B${outcome}`);
      if (outcome === "unknown") {
        wire({ type: "interrupt", workspaceId: lead });
        await seen(
          "message_done",
          (f) => f.messageId === queued.id && f.status === "outcome_unknown",
          since,
        );
        const previous = ws!;
        previous.close();
        await once(previous, "close");
        await connect();
        const reopened = frames.length;
        wire({ type: "open_workspace", workspaceId: lead });
        const page = await seen("workspace_messages", (f) => f.workspaceId === lead, reopened);
        expect(page.messages).toContainEqual(
          expect.objectContaining({ id: queued.id, status: "outcome_unknown" }),
        );
        prompt(lead, "check retained notices");
        await waitForFiles(["notice-received"], 8000);
        await vi.waitFor(() => expect(session(lead).isRunning).toBe(false));
      } else {
        openGate(`B${outcome}`);
        if (outcome === "delivered") {
          await gateEntered("Cdelivered");
          openGate("Cdelivered");
        }
        await replyDone(`reply${outcome}`, since);
        if (outcome === "delivered") await replyDone("thirdreply", since);
        expect(session(lead).usage.turns - before).toBe(outcome === "preclaim" ? 2 : 1);
      }
      expect(fs.readFileSync(path.join(gates, `seen-B${outcome}`), "utf8").trim()).toBe(
        `reply${outcome}`,
      );
    }
    const childDone = (since: number, taskId: string) =>
      frames
        .slice(since)
        .some(({ event }) => event?.kind === "subagent_done" && event.subagent?.taskId === taskId);
    const child = async (kind: string, since: number, taskId?: string) =>
      (
        await seen(
          "stream_event",
          (f) =>
            f.workspaceId === lead &&
            f.event?.kind === kind &&
            (!taskId || f.event.subagent?.taskId === taskId),
          since,
        )
      ).event!.subagent!;
    const siblings = async (since: number) => {
      const first = await child("subagent_start", since);
      const second = await seen(
        "stream_event",
        (f) =>
          f.workspaceId === lead &&
          f.event?.kind === "subagent_start" &&
          f.event.subagent?.taskId !== first.taskId,
        since,
      );
      return [first, second.event!.subagent!].sort((a, b) => a.taskId.localeCompare(b.taskId));
    };
    const childToolSummary = async (taskId: string, since: number) => {
      const frame = await seen(
        "stream_event",
        (f) =>
          f.workspaceId === lead &&
          f.event?.kind === "subagent_enrichment" &&
          f.event.subagent?.taskId === taskId &&
          !!f.event.subagent.lastTool,
        since,
      );
      expect(frame.event!.subagent!.transcriptRevision).toBeGreaterThan(0);
      expect(frame.event!.subagent).not.toHaveProperty("_innerEvent");
      expect(frame.event!.subagent).not.toHaveProperty("events");
    };
    const childTrace = async (taskId: string, since: number) => {
      const owner = frames
        .slice(since)
        .find((f) => f.event?.kind === "subagent_start" && f.event.subagent?.taskId === taskId);
      const requestedAt = frames.length;
      wire({
        type: "load_subagent_trace",
        requestId: requestedAt,
        workspaceId: lead,
        messageId: owner?.messageId,
        taskId,
      });
      const reply = await seen(
        "subagent_trace_page",
        (f) => f.requestId === requestedAt,
        requestedAt,
      );
      expect(reply.unavailable).toBeUndefined();
      expect(reply.events!.length).toBeLessThanOrEqual(TRACE_MAX_EVENTS);
      expect(traceBytes(reply)).toBeLessThanOrEqual(TRACE_MAX_BYTES);
      return reply;
    };
    const traceText = (trace: Frame) => trace.events?.map((event) => event.content).join("\n");
    const childEvents = async (taskId: string, since: number) =>
      traceText(await childTrace(taskId, since));
    let offset = frames.length;
    prompt(lead, "pi-e2e-launch:foreground");
    try {
      const [a, b] = await siblings(offset);
      await childToolSummary(a.taskId, offset);
      const activeTrace = await childTrace(a.taskId, offset);
      expect(traceText(activeTrace)).toContain("hold_fixture");
      expect(childDone(offset, a.taskId)).toBe(false);
      openGate("foregrounda", "foregroundb");
      await done(lead, "pi-e2e-launch-returned:foreground");
      for (const [taskId, marker] of [
        [a.taskId, foregroundA],
        [b.taskId, foregroundB],
      ]) {
        expect((await child("subagent_done", offset, taskId)).status).toBe("completed");
        const completedTrace = await childTrace(taskId, offset);
        expect(traceText(completedTrace)).toContain(marker);
        if (taskId === a.taskId)
          expect(completedTrace.revision).toBeGreaterThan(activeTrace.revision!);
        searches.push({ session: lead, marker, taskId });
      }
      console.log("Pi E2E: foreground siblings completed with separate transcripts");
    } catch (error) {
      failures.push(new Error("Foreground sibling execution", { cause: error }));
    } finally {
      openGate("foregrounda", "foregroundb");
      await collectFailure(() => done(lead, "pi-e2e-launch-returned:foreground"));
    }

    const leadSession = session(lead);
    for (const mode of ["reconcile", "rpcstop", "busy"]) {
      const beforeLaunch = request.mock.calls.length;
      offset = frames.length;
      prompt(lead, `pi-e2e-launch:${mode}`);
      try {
        const [a, b] = await siblings(offset);
        expect(a.taskId).not.toBe(b.taskId);
        await done(lead, `pi-e2e-launch-returned:${mode}`);
        await seen("agent_state", (f) => f.workspaceId === lead && f.state === "waiting", offset);
        expect(leadSession.backgroundTaskList).toHaveLength(2);
        expect(leadSession.getState().asyncTasks).toHaveLength(2);
        await waitForFiles([`seen-${mode}a`, `seen-${mode}b`], 15000);
        const calls = request.mock.calls.length;
        if (mode === "reconcile") {
          await childToolSummary(a.taskId, offset);
          expect(await childEvents(a.taskId, offset)).toContain("hold_fixture");
          expect(childDone(offset, a.taskId)).toBe(false);
          await statusSince(beforeLaunch);
          const baseline = jobsChanged;
          muteJobsChanged = true;
          try {
            openGate(`${mode}a`, `${mode}b`);
            await vi.waitFor(() => expect(jobsChanged).toBeGreaterThan(baseline), {
              timeout: 15000,
            });
            await vi.waitFor(
              async () => {
                await reconnect?.();
                expect(childDone(offset, a.taskId) && childDone(offset, b.taskId)).toBe(true);
              },
              { timeout: 15000, interval: 150 },
            );
            await statusSince(calls);
          } finally {
            muteJobsChanged = false;
          }
          searches.push(
            { session: lead, marker: markerA, taskId: a.taskId },
            { session: lead, marker: markerB, taskId: b.taskId },
          );
        } else if (mode === "rpcstop") {
          wire({
            type: "cancel_subagent",
            workspaceId: lead,
            agentId: workspace(lead).resolveAgent()!.info.id,
            taskId: a.taskId,
          });
          await vi.waitFor(() => expect(requestsSince(calls, "stop")).toHaveLength(1));
          const stops = requestsSince(calls, "stop");
          expect(stops[0][1]).toMatchObject({ params: { childId: expect.any(String) as unknown } });
          expect((await child("subagent_done", offset, a.taskId)).status).toBe("stopped");
          expect(fs.existsSync(path.join(gates, `${mode}a`)), "Stop did not release the gate").toBe(
            false,
          );
          expect(leadSession.backgroundTaskList).toEqual([
            expect.objectContaining({ id: b.taskId }),
          ]);
          openGate(`${mode}b`);
        } else {
          prompt(lead, "pi-e2e-hold-parent");
          await waitForFiles(["parent-started"]);
          const jobsBeforeRelease = jobsChanged;
          const callsBeforeRelease = request.mock.calls.length;
          openGate(`${mode}a`, `${mode}b`);
          expect((await child("subagent_done", offset, a.taskId)).status).toBe("completed");
          expect((await child("subagent_done", offset, b.taskId)).status).toBe("completed");
          expect(jobsChanged).toBeGreaterThan(jobsBeforeRelease);
          await statusSince(callsBeforeRelease);
          expect(leadSession.runState).toBe("working");
          openGate("parent-release");
          await done(lead, "pi-e2e-parent-released");
        }
        const finalA = await child("subagent_done", offset, a.taskId);
        const finalB = await child("subagent_done", offset, b.taskId);
        expect(finalA.status).toBe(mode === "rpcstop" ? "stopped" : "completed");
        expect(finalB.status).toBe("completed");
        await seen("agent_state", (f) => f.workspaceId === lead && f.state === "idle", offset);
        expect(leadSession.backgroundTaskList).toEqual([]);
        const expectedB = mode === "reconcile" ? markerB : `e2e${mode}beta`;
        expect(await childEvents(b.taskId, offset), `${mode} sibling B transcript`).toContain(
          expectedB,
        );
        if (mode === "reconcile")
          expect(await childEvents(a.taskId, offset), "reconcile sibling A transcript").toContain(
            markerA,
          );

        // A replacement WebSocket must recover both card statuses and the same child detail.
        const previous = ws!;
        previous.close();
        await once(previous, "close");
        await connect();
        const reopened = frames.length;
        wire({ type: "open_workspace", workspaceId: lead });
        const page = await seen("workspace_messages", (f) => f.workspaceId === lead, reopened);
        const cards = page
          .messages!.flatMap((message) => message.events ?? [])
          .filter((event) => event.kind === "subagent_start");
        for (const { taskId, status } of [finalA, finalB])
          expect(cards.find((event) => event.subagent?.taskId === taskId)?.subagent?.status).toBe(
            status,
          );
        expect(
          await childEvents(b.taskId, offset),
          `${mode} reconnected sibling B transcript`,
        ).toContain(expectedB);
        console.log(`Pi E2E: ${mode} live and reconnected child cards passed`);
      } catch (error) {
        failures.push(new Error(`Async subagent ${mode}`, { cause: error }));
      } finally {
        muteJobsChanged = false;
        openGate(`${mode}a`, `${mode}b`, ...(mode === "busy" ? ["parent-release"] : []));
        try {
          await vi.waitFor(
            () => {
              expect(leadSession.backgroundTaskList).toEqual([]);
            },
            { timeout: 12000, interval: 200 },
          );
        } catch (error) {
          failures.push(new Error(`Draining async children after ${mode}`, { cause: error }));
        }
      }
    }

    // Finish and seal the plain project after the real worker's report reached Pi.
    prompt(worker, "pi-e2e-finish");
    await done(worker, "pi-e2e-worker-finished");
    await done(lead, "pi-e2e-lead-acknowledged");
    await seen(
      "project_updated",
      (f) =>
        f.project?.id === plainProject.id && f.project.objectives[0]?.tasks[0]?.state === "review",
    );
    const directory = path.join(data, "projects", plainProject.id);
    const inbox = path.join(directory, "inbox.json");
    await vi.waitFor(() => {
      const journal = new ReportJournalStore().load(directory);
      expect(journal).toHaveLength(1);
      expect(journal[0].boardState).toBe("applied");
      expect(journal[0].leadDelivery.state).toBe("settled");
    });
    expect(fs.readFileSync(inbox, "utf8")).not.toContain("pi-e2e-worker-report");
    expect(internal.projects.awaitsUser(workspace(lead))).toBe(false);
    expect(internal.projects.awaitsUser(workspace(worker))).toBe(false);
    console.log("Pi E2E: finish_task journal settled, review board updated and awaitsUser reset");
    const tool = (id: string, name: string) =>
      internal.projects.toolsFor(workspace(id))!.tools.find((t) => t.name === name)!.handler;
    const staleWrite = tool(lead, "write_note");
    const staleObjective = tool(lead, "write_objective");
    const staleFinish = tool(worker, "finish_task");
    const readNote = tool(lead, "read_note");
    const search = tool(lead, "search_history");
    try {
      await vi.waitFor(
        async () =>
          expect(await search({ query: foregroundA, depth: "subagents", session: lead })).toContain(
            foregroundA,
          ),
        { timeout: 5000 },
      );
    } catch (error) {
      failures.push(new Error("Panel search_history foreground marker", { cause: error }));
    }
    wire({ type: "seal_project", projectId: plainProject.id, reason: "Pi E2E complete" });
    const sealed = (
      await seen(
        "project_updated",
        (f) => f.project?.id === plainProject.id && f.project.status === "sealed",
      )
    ).project!;
    expect(sealed.objectives[0].tasks[0].state).toBe("review");
    const inboxFrozen = fs.readFileSync(inbox, "utf8");
    await expect(staleWrite(note)).rejects.toThrow(/sealed/i);
    await expect(staleObjective({ id: "pi-e2e/suite", title: "reject" })).rejects.toThrow(
      /sealed/i,
    );
    await expect(staleFinish({ summary: "reject" }, undefined, "after-seal")).rejects.toThrow(
      /sealed/i,
    );
    expect(fs.readFileSync(inbox, "utf8")).toBe(inboxFrozen);
    expect(await readNote({ slug: note.slug })).toContain(note.content);
    wire({ type: "open_workspace", workspaceId: lead });
    expect(
      (await seen("workspace_messages", (f) => f.workspaceId === lead)).messages?.length,
    ).toBeGreaterThan(0);
    console.log("Pi E2E: seal fences writes and keeps historical reads available");
    const gitLead = gitProject.leadWorkspaceId!;
    offset = frames.length;
    prompt(gitLead, "pi-e2e-launch:shutdown");
    await done(gitLead, "pi-e2e-launch-returned:shutdown");
    await seen("agent_state", (f) => f.workspaceId === gitLead && f.state === "waiting", offset);
    expect(session(gitLead).backgroundTaskList).toHaveLength(2);
  } catch (error) {
    failures.push(error);
  } finally {
    const started = Date.now();
    await collectFailure(() => tracker.capture());
    ws?.terminate();
    await collectFailure(() => server?.close());
    const closedIn = Date.now() - started;
    await collectFailure(async () => {
      expect(await tracker.release(started + 10_000)).toEqual([]);
      expect(tracker.observed().length).toBeGreaterThan(0);
      expect(ports.size).toBe(2);
      await Promise.all([...ports].map(verifyPortClosed));
      expect(listeningPorts().sort()).toEqual(basePorts.sort());
      console.log(
        `Pi E2E shutdown: ${closedIn}ms; ${tracker.observed().length} observed PIDs gone; both ports released`,
      );
    });
    await collectFailure(async () => {
      const data = path.join(root, "data");
      const offline = new HistoryService(historyIndexFile(data), historyFile(data));
      try {
        for (const { session, marker, taskId } of searches)
          await collectFailure(async () => {
            const hits = (
              await offline.search({
                terms: [marker],
                kinds: ["said"],
                sessions: [session],
                depth: "subagents",
                limit: 30,
              })
            ).hits;
            expect(hits.length, `offline child marker ${marker}`).toBeGreaterThan(0);
            expect(
              hits.every((hit) => hit.subagentTaskId === taskId),
              `offline sibling attribution for ${marker}`,
            ).toBe(true);
            console.log(`Pi E2E: offline child marker ${marker} attributed to ${taskId}`);
          });
        if (searches.length)
          await collectFailure(() => {
            const db = new DatabaseSync(historyIndexFile(data), { readOnly: true });
            try {
              expect(db.prepare("pragma user_version").get()).toMatchObject({ user_version: 5 });
            } finally {
              db.close();
            }
          });
      } finally {
        await offline.close();
      }
    });
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    for (const dir of dirs)
      await collectFailure(() => {
        fs.rmSync(dir, { recursive: true, force: true });
        expect(fs.existsSync(dir)).toBe(false);
      });
    if (failures.length === 1) throw failures[0];
    if (failures.length) throw new AggregateError(failures, "Pi E2E scenario or cleanup failed");
  }
}
