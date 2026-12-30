// Run a credential-free offline Pi + pi-subagents foreground child that times out
// after emitting live progress updates, capturing the real RPC frames where
// finalizeToolResult() throws and pi-agent-core emits tool_execution_end with details: {}.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { createRequire } from "node:module";
import { execFileSync, spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import { discoverLocalPiPackages } from "../../service/src/session/pi-agent-home.ts";
import { localPiBinary, localPiSdkAnchor } from "../../service/tests/local-pi.ts";
import { trackCaptureChild } from "./capture-child.ts";
import { jsonLine, parseJsonLine, writeJsonl } from "./capture-io.ts";
import { sanitizer } from "./capture-pi.ts";
import { prepareControlledPiAgentHome } from "./fixtures/pi-test-home.ts";

const MODEL = "pi-e2e/scenario";
const PROMPT = "pi-e2e-launch:foreground-timeout";
const CHILD_PROMPT = "pi-e2e-child:timeout";
const SLOTS =
  "step:0 pi-e2e-child pi-e2e/scenario single running queued pending complete completed failed stopped hold_fixture"
    .split(" ")
    .concat("[prompt redacted]");

function resolvePiAiImport() {
  const sdk = createRequire(localPiSdkAnchor)
    .resolve.paths("@earendil-works/pi-ai")
    ?.map((dir) => path.join(dir, "@earendil-works/pi-ai", "package.json"))
    .find((file) => fs.existsSync(file));
  if (!sdk) throw new Error("The Pi installation does not contain @earendil-works/pi-ai");
  const pkg = JSON.parse(fs.readFileSync(sdk, "utf8"));
  return pathToFileURL(path.resolve(path.dirname(sdk), pkg.exports["."].import)).href;
}

function writeOfflineScenario(file) {
  const piAi = resolvePiAiImport();
  fs.writeFileSync(
    file,
    `import crypto from "node:crypto";
import { createAssistantMessageEventStream } from ${JSON.stringify(piAi)};

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export default function (pi) {
  pi.registerTool({
    name: "hold_fixture",
    label: "Hold Fixture",
    description: "Wait until aborted by subagent timeout",
    parameters: { type: "object", properties: {} },
    async execute(_id, _params, signal) {
      const deadline = Date.now() + 20_000;
      while (!signal?.aborted && Date.now() < deadline) await pause(30);
      return { content: [{ type: "text", text: "aborted" }], details: {} };
    },
  });
  pi.registerProvider("pi-e2e", {
    baseUrl: "http://127.0.0.1",
    apiKey: "fixture",
    api: "pi-e2e-api",
    models: [{
      id: "scenario",
      name: "Pi E2E",
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 100000,
      maxTokens: 4096,
    }],
    streamSimple(model, context) {
      const stream = createAssistantMessageEventStream();
      void Promise.resolve().then(() => {
        const messages = context.messages;
        const text = (m) => typeof m.content === "string"
          ? m.content
          : (m.content ?? []).map((c) => c.text ?? "").join("\\n");
        const lastUser = messages.findLastIndex((m) => m.role === "user");
        const prompt = lastUser < 0 ? "" : text(messages[lastUser]);
        const toolResults = messages.slice(lastUser + 1).filter((m) => m.role === "toolResult").length;
        let step;
        let reply = "pi-e2e-ready";
        if (prompt.includes(${JSON.stringify(CHILD_PROMPT)})) {
          if (toolResults === 0) step = { name: "hold_fixture", args: {} };
          else reply = "child-finished";
        } else if (prompt.includes(${JSON.stringify(PROMPT)})) {
          if (toolResults === 0) {
            step = {
              name: "subagent",
              args: {
                agent: "pi-e2e-child",
                async: false,
                label: "pi-e2e-timeout-child",
                task: ${JSON.stringify(CHILD_PROMPT)},
                model: ${JSON.stringify(MODEL)},
                timeoutMs: 2500,
              },
            };
          } else {
            reply = "pi-e2e-launch-returned:foreground-timeout";
          }
        }
        const content = step
          ? [{ type: "toolCall", id: crypto.randomUUID(), name: step.name, arguments: step.args }]
          : [{ type: "text", text: reply }];
        const message = {
          role: "assistant",
          content,
          api: model.api,
          provider: model.provider,
          model: model.id,
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason: step ? "toolUse" : "stop",
          timestamp: Date.now(),
        };
        stream.push({ type: "start", partial: message });
        stream.push({ type: "done", reason: message.stopReason, message });
        stream.end();
      });
      return stream;
    },
  });
}
`,
  );
}

const KEEP_EVENTS = new Set([
  "response",
  "agent_start",
  "agent_settled",
  "message_start",
  "message_end",
  "tool_execution_start",
  "tool_execution_update",
  "tool_execution_end",
]);

function stripResponseId(f) {
  if (f.type !== "response") return f;
  const raw = { ...f };
  delete raw.id;
  return raw;
}

export async function captureForegroundTimeout(snap) {
  const { piSubagentsRoot } = discoverLocalPiPackages();
  if (!localPiBinary || !piSubagentsRoot)
    throw new Error("Offline capture requires Pi and pi-subagents installed locally");

  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "capture-pi-fg-timeout-")));
  const home = prepareControlledPiAgentHome({
    mode: "test-synthetic",
    sourceAgentDir: root,
    packages: [piSubagentsRoot],
    offline: true,
  });
  const cleanupDirs = [root, home.piAgentDir, home.geminiHome, home.env.PI_SUBAGENTS_TEMP_ROOT];
  try {
    const ext = path.join(home.piAgentDir, "extensions", "scenario.ts");
    fs.mkdirSync(path.dirname(ext), { recursive: true });
    writeOfflineScenario(ext);
    fs.mkdirSync(path.join(home.piAgentDir, "extensions/subagent"), { recursive: true });
    fs.writeFileSync(
      path.join(home.piAgentDir, "extensions/subagent/config.json"),
      JSON.stringify({ asyncByDefault: false, disabledFeatures: ["workflow-scripts"] }),
    );
    fs.writeFileSync(
      home.settingsPath,
      JSON.stringify({
        packages: [piSubagentsRoot],
        defaultProvider: "pi-e2e",
        defaultModel: "scenario",
        defaultProjectTrust: "always",
        enabledModels: [MODEL],
      }),
    );
    fs.mkdirSync(path.join(home.piAgentDir, "agents"), { recursive: true });
    fs.writeFileSync(
      path.join(home.piAgentDir, "agents/pi-e2e-child.md"),
      `---\nname: pi-e2e-child\ndescription: Deterministic Pi timeout child\nextensions: ${ext}\ntools: hold_fixture\n---\nFollow the timeout capture scenario.\n`,
    );

    const cli = execFileSync(localPiBinary, ["--version"], { encoding: "utf8" }).trim();
    const { version: piSubagents } = JSON.parse(
      fs.readFileSync(path.join(piSubagentsRoot, "package.json"), "utf8"),
    );

    const child = spawn(
      localPiBinary,
      [
        "--mode",
        "rpc",
        "--offline",
        "--no-mcp",
        "--no-skills",
        "--no-context-files",
        "--model",
        MODEL,
      ],
      {
        cwd: root,
        env: {
          ...home.env,
          PATH: process.env.PATH,
          HOME: root,
          PI_CODING_AGENT_DIR: home.piAgentDir,
        },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    const closeChild = trackCaptureChild(child, 30_000);
    const rows = readline.createInterface({ input: child.stdout });
    const raw = [];
    const base = Date.now();
    const send = (sent) => {
      raw.push({ t: Date.now() - base, sent });
      child.stdin.write(jsonLine(sent));
    };

    try {
      send({ type: "prompt", message: PROMPT });
      for await (const line of rows) {
        const f = parseJsonLine(line);
        raw.push({ t: Date.now() - base, frame: f });
        if (f.type === "agent_settled") send({ type: "get_session_stats" });
        if (f.type === "response" && f.command === "get_session_stats") break;
      }
    } finally {
      rows.close();
      await closeChild();
    }

    const updates = raw.filter(
      ({ frame: f }) => f?.type === "tool_execution_update" && f.toolName === "subagent",
    );
    const end = raw.find(
      ({ frame: f }) => f?.type === "tool_execution_end" && f.toolName === "subagent",
    );
    if (!updates.length) throw new Error("Missing foreground subagent tool_execution_update");
    if (!end || end.frame.isError !== true)
      throw new Error("Expected foreground subagent tool_execution_end with isError: true");
    if (Object.keys(end.frame.result?.details ?? {}).length !== 0)
      throw new Error(
        `Expected empty details on thrown foreground error, got: ${JSON.stringify(end.frame.result?.details)}`,
      );

    // Keep a live running progress update (if observed) plus the final pre-throw update.
    const runningUpdate = updates.find(
      ({ frame: f }) => f.partialResult?.details?.progress?.[0]?.status === "running",
    )?.frame;
    const lastUpdate = updates.at(-1).frame;
    const keptUpdates = new Set([runningUpdate, lastUpdate].filter(Boolean));
    const runId = lastUpdate.partialResult?.details?.runId;
    const slots = new Map(SLOTS.map((v) => [v, v]));
    if (typeof runId === "string" && runId) slots.set(runId, "run-1");
    const clean = sanitizer(slots, { foregroundTimeout: true });

    const entries = [];
    for (const row of raw) {
      if (row.sent) {
        if (row.sent.type === "prompt") {
          entries.push({ t: row.t, step: { i: 0, op: "send", text: PROMPT } });
          entries.push({ t: row.t, sent: { type: "prompt", message: PROMPT } });
        } else if (row.sent.type === "get_session_stats") {
          entries.push({ t: row.t, sent: { type: "get_session_stats" } });
        }
        continue;
      }
      const f = row.frame;
      if (!f || !KEEP_EVENTS.has(f.type)) continue;
      if (f.type === "response" && !["prompt", "get_session_stats"].includes(f.command)) continue;
      if (f.type.startsWith("tool_execution_") && f.toolName !== "subagent") continue;
      if (f.type === "tool_execution_update" && !keptUpdates.has(f)) continue;
      if (f.type.startsWith("message_") && ["system", "toolResult"].includes(f.message?.role))
        continue;
      entries.push({ t: row.t, frame: clean(stripResponseId(f)) });
    }

    const header = {
      backend: "pi",
      fixture: "pi-subagents-foreground-error",
      description:
        "A foreground subagent that times out after streaming progress settles as failed even when tool_execution_end carries empty details.",
      source: "pi --mode rpc / installed pi-subagents; offline foreground timeout capture",
      model: MODEL,
      cli,
      piSubagents,
      recordedAt: new Date().toISOString(),
    };
    writeJsonl(path.join(snap, "pi/pi-subagents-foreground-error.jsonl"), [{ header }, ...entries]);
  } finally {
    for (const d of cleanupDirs) if (d) fs.rmSync(d, { recursive: true, force: true });
  }
}
