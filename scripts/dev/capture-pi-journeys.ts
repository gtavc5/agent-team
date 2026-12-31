// Offline real-Pi journey recorder (zero live API quota).
// Drives real `pi --mode rpc` + installed `pi-subagents` + built `dist/pi-extension.mjs`
// + real `PanelBridge` through two medium-long continuous sessions:
//   1. `pi-journey-collaboration` — streaming thinking/text, bash+edit tools, foreground
//      parallel subagents, detached foreground child with supervisor Q&A + PanelBridge
//      reconnect, async subagent completion wake, busy wake joining launch reply, and
//      queued follow-up prompt ordering.
//   2. `pi-journey-abort-and-failures` — plain streaming Stop interrupt, active foreground
//      workflow Stop interrupt, blocking workflow acceptance rejection, and genuine
//      foreground subagent timeout with empty tool_execution_end details.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { createRequire } from "node:module";
import { execFileSync, spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import type { PanelBridge } from "../../service/src/session/panel-bridge.ts";
import { REPO_ROOT } from "./script-paths.mjs";
import { trackCaptureChild } from "./capture-child.ts";
import { jsonLine, parseJsonLine, writeJsonl } from "./capture-io.ts";

const MODEL = "pi-e2e/scenario";
const PI_EXTENSION = path.join(REPO_ROOT, "dist/pi-extension.mjs");

const COLLAB_PROMPTS = {
  intro: "journey-step:intro",
  tools: "journey-step:tools",
  foreground: "journey-step:foreground",
  detached: "journey-step:detached",
  async: "journey-step:async",
  busy: "journey-step:busy",
  followup: "journey-step:followup",
  queued: "journey-step:queued",
};

const FAULT_PROMPTS = {
  streamAbort: "fault-step:stream-abort",
  workflowAbort: "fault-step:workflow-abort",
  workflowReject: "fault-step:workflow-reject",
  foregroundTimeout: "fault-step:foreground-timeout",
};

function resolvePiAiImport(sdkAnchor: string | undefined): string {
  if (!sdkAnchor) throw new Error("Pi SDK installation not found");
  const sdk = createRequire(sdkAnchor)
    .resolve.paths("@earendil-works/pi-ai")
    ?.map((dir) => path.join(dir, "@earendil-works/pi-ai", "package.json"))
    .find((file) => fs.existsSync(file));
  if (!sdk) throw new Error("The Pi installation does not contain @earendil-works/pi-ai");
  const pkg = JSON.parse(fs.readFileSync(sdk, "utf8")) as {
    exports: { ".": { import: string } };
  };
  return pathToFileURL(path.resolve(path.dirname(sdk), pkg.exports["."].import)).href;
}

function writeOfflineScenario(file: string, sdkAnchor: string | undefined): void {
  const piAi = resolvePiAiImport(sdkAnchor);
  fs.writeFileSync(
    file,
    `import crypto from "node:crypto";
import { createAssistantMessageEventStream } from ${JSON.stringify(piAi)};

const pause = (ms, signal) => new Promise((resolve) => {
  if (signal?.aborted) return resolve();
  const timer = setTimeout(resolve, ms);
  signal?.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
});

const ZERO_USAGE = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function textOf(message) {
  if (!message) return "";
  if (typeof message.content === "string") return message.content;
  if (!Array.isArray(message.content)) return "";
  return message.content.map((c) => c.text ?? "").join("\\n");
}

function baseMessage(model, content, stopReason, errorMessage) {
  return {
    role: "assistant",
    content,
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: ZERO_USAGE,
    stopReason,
    ...(errorMessage ? { errorMessage } : {}),
    timestamp: Date.now(),
  };
}

export default function (pi) {
  pi.registerTool({
    name: "hold_fixture",
    label: "Hold Fixture",
    description: "Wait for a bounded duration or until aborted",
    parameters: {
      type: "object",
      properties: {
        ms: { type: "number" },
      },
    },
    async execute(_id, params, signal) {
      const ms = typeof params?.ms === "number" ? params.ms : 20000;
      const deadline = Date.now() + ms;
      while (!signal?.aborted && Date.now() < deadline) await pause(25, signal);
      return { content: [{ type: "text", text: signal?.aborted ? "aborted" : "held" }], details: {} };
    },
  });

  pi.registerProvider("pi-e2e", {
    baseUrl: "http://127.0.0.1",
    apiKey: "fixture",
    api: "pi-e2e-api",
    models: [{
      id: "scenario",
      name: "Pi E2E",
      reasoning: true,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 100000,
      maxTokens: 4096,
    }],
    streamSimple(model, context, options) {
      const stream = createAssistantMessageEventStream();
      const signal = options?.signal;
      void (async () => {
        const messages = context.messages ?? [];
        // Check for supervisor request or subagent wake at tail of messages.
        const last = messages.at(-1);
        const lastText = textOf(last);
        const lastUserIdx = messages.findLastIndex((m) => m.role === "user");
        const prompt = lastUserIdx < 0 ? "" : textOf(messages[lastUserIdx]);
        const afterUser = lastUserIdx < 0 ? [] : messages.slice(lastUserIdx + 1);
        const toolResults = afterUser.filter((m) => m.role === "toolResult");
        const lastUser = lastUserIdx >= 0 ? messages[lastUserIdx] : undefined;

        const finishText = (text) => {
          const msg = baseMessage(model, [{ type: "text", text }], "stop");
          stream.push({ type: "start", partial: baseMessage(model, [], "stop") });
          stream.push({ type: "done", reason: "stop", message: msg });
          stream.end();
        };

        const finishTool = (name, args) => {
          const call = { type: "toolCall", id: crypto.randomUUID(), name, arguments: args };
          const msg = baseMessage(model, [call], "toolUse");
          stream.push({ type: "start", partial: baseMessage(model, [], "stop") });
          stream.push({ type: "done", reason: "toolUse", message: msg });
          stream.end();
        };

        const finishAborted = () => {
          const msg = baseMessage(model, [], "aborted", "This operation was aborted");
          stream.push({ type: "error", reason: "aborted", error: msg });
          stream.end();
        };

        // 1. Supervisor request custom message injected into parent turn.
        const replyMatch = /subagent_reply\\(\\{replyTo:"([^"]+)"/.exec(lastText);
        if (replyMatch && !toolResults.some((r) => r.toolName === "subagent_reply")) {
          finishTool("subagent_reply", { replyTo: replyMatch[1], message: "Continue." });
          return;
        }

        // 2. Wake notification custom messages (detached or async).
        if (lastText.includes("Detached foreground task completed")) {
          finishText("Detached completion handled.");
          return;
        }
        if (
          last?.role === "user" &&
          (lastText.includes("subagent") && lastText.includes("completed") && !lastText.startsWith("journey-step:") && !lastText.startsWith("fault-step:"))
        ) {
          finishText("Async wake handled.");
          return;
        }

        // 3. Child scenarios.
        if (prompt.includes("fg-hold")) {
          if (toolResults.length === 0) return finishTool("hold_fixture", { ms: 120 });
          return finishText("Foreground hold child done.");
        }
        if (prompt.includes("fg-bash")) {
          if (toolResults.length === 0) return finishTool("bash", { command: "pwd" });
          if (toolResults.length === 1) return finishTool("bash", { command: "echo ready" });
          return finishText("Foreground bash child done.");
        }
        if (prompt.includes("nested-probe")) {
          if (toolResults.length === 0) {
            return finishTool("contact_supervisor", {
              reason: "need_decision",
              message: "Continue probe?",
            });
          }
          await pause(300, signal);
          return finishText("Probe finished.");
        }
        if (prompt.includes("async-alpha")) {
          await pause(900, signal);
          return finishText("Async alpha finished.");
        }
        if (prompt.includes("async-beta")) {
          await pause(950, signal);
          return finishText("Async beta finished.");
        }
        if (prompt.includes("busy-alpha")) {
          await pause(400, signal);
          return finishText("Busy alpha finished.");
        }
        if (prompt.includes("busy-beta")) {
          await pause(440, signal);
          return finishText("Busy beta finished.");
        }
        if (prompt.includes("nested-hold")) {
          if (toolResults.length === 0) return finishTool("hold_fixture", { ms: 20000 });
          return finishText("Hold finished.");
        }
        if (prompt.includes("nested-timeout")) {
          if (toolResults.length === 0) return finishTool("hold_fixture", { ms: 20000 });
          return finishText("Timeout finished.");
        }
        if (prompt.includes("nested-reject")) {
          await pause(120, signal);
          return finishText(
            "Unable to satisfy criterion.\\n\\n\`\`\`acceptance-report\\n" +
            JSON.stringify({
              criteriaSatisfied: [
                { id: "criterion-1", status: "not-satisfied", evidence: "Blocked by missing input." },
              ],
            }) +
            "\\n\`\`\`",
          );
        }

        // 4. Parent collaboration journey turns.
        if (prompt.includes(${JSON.stringify(COLLAB_PROMPTS.intro)})) {
          const thinkA = "Checking workspace";
          const thinkB = " before collaboration.";
          const thinkFull = thinkA + thinkB;
          const textA = "Collaboration ";
          const textB = "ready.";
          const textFull = textA + textB;
          const partial = baseMessage(model, [{ type: "thinking", thinking: "" }], "stop");
          stream.push({ type: "start", partial });
          stream.push({ type: "thinking_start", contentIndex: 0, partial });
          await pause(35, signal);
          partial.content = [{ type: "thinking", thinking: thinkA }];
          stream.push({ type: "thinking_delta", contentIndex: 0, delta: thinkA, partial });
          await pause(35, signal);
          partial.content = [{ type: "thinking", thinking: thinkFull }];
          stream.push({ type: "thinking_delta", contentIndex: 0, delta: thinkB, partial });
          stream.push({ type: "thinking_end", contentIndex: 0, content: thinkFull, partial });
          partial.content = [{ type: "thinking", thinking: thinkFull }, { type: "text", text: "" }];
          stream.push({ type: "text_start", contentIndex: 1, partial });
          partial.content = [{ type: "thinking", thinking: thinkFull }, { type: "text", text: textA }];
          stream.push({ type: "text_delta", contentIndex: 1, delta: textA, partial });
          partial.content = [{ type: "thinking", thinking: thinkFull }, { type: "text", text: textFull }];
          stream.push({ type: "text_delta", contentIndex: 1, delta: textB, partial });
          stream.push({ type: "text_end", contentIndex: 1, content: textFull, partial });
          const finalMsg = baseMessage(
            model,
            [{ type: "thinking", thinking: thinkFull }, { type: "text", text: textFull }],
            "stop",
          );
          stream.push({ type: "done", reason: "stop", message: finalMsg });
          stream.end();
          return;
        }

        if (prompt.includes(${JSON.stringify(COLLAB_PROMPTS.tools)})) {
          if (toolResults.length === 0) {
            return finishTool("bash", { command: "pwd", timeout: 4 });
          }
          if (toolResults.length === 1) {
            return finishTool("edit", {
              path: "fixture.ts",
              edits: [{ oldText: "sample", newText: "example" }],
            });
          }
          return finishText("Tools updated fixture.");
        }

        if (prompt.includes(${JSON.stringify(COLLAB_PROMPTS.foreground)})) {
          if (toolResults.length === 0) {
            return finishTool("subagent", {
              async: false,
              tasks: [
                { agent: "pi-e2e-child", task: "fg-hold", model: ${JSON.stringify(MODEL)} },
                { agent: "pi-e2e-child", task: "fg-bash", model: ${JSON.stringify(MODEL)} },
              ],
              options: { acceptance: false },
            });
          }
          return finishText("Foreground batch finished.");
        }

        if (prompt.includes(${JSON.stringify(COLLAB_PROMPTS.detached)})) {
          if (toolResults.length === 0) {
            return finishTool("subagent", {
              agent: "pi-e2e-child",
              task: "nested-probe",
              model: ${JSON.stringify(MODEL)},
              async: false,
              options: { acceptance: false },
            });
          }
          return finishText("Waiting for detached child.");
        }

        if (prompt.includes(${JSON.stringify(COLLAB_PROMPTS.async)})) {
          if (toolResults.length === 0) {
            return finishTool("subagent", {
              async: true,
              tasks: [
                { agent: "pi-e2e-child", task: "async-alpha", model: ${JSON.stringify(MODEL)} },
                { agent: "pi-e2e-child", task: "async-beta", model: ${JSON.stringify(MODEL)} },
              ],
              options: { acceptance: false },
            });
          }
          return finishText("Async batch launched.");
        }

        if (prompt.includes(${JSON.stringify(COLLAB_PROMPTS.busy)})) {
          if (toolResults.length === 0) {
            return finishTool("subagent", {
              async: true,
              tasks: [
                { agent: "pi-e2e-child", task: "busy-alpha", model: ${JSON.stringify(MODEL)} },
                { agent: "pi-e2e-child", task: "busy-beta", model: ${JSON.stringify(MODEL)} },
              ],
              options: { acceptance: false },
            });
          }
          // Hold the parent's post-launch reply long enough for status and async
          // completion to arrive while this launch turn is still active.
          await pause(1100, signal);
          return finishText("Busy launch reply still running, ");
        }

        if (prompt.includes(${JSON.stringify(COLLAB_PROMPTS.followup)})) {
          await pause(180, signal);
          return finishText("Follow-up completed.");
        }

        if (prompt.includes(${JSON.stringify(COLLAB_PROMPTS.queued)})) {
          return finishText("Queued prompt completed.");
        }

        // 5. Parent abort & recoverable-failure journey turns.
        if (prompt.includes(${JSON.stringify(FAULT_PROMPTS.streamAbort)})) {
          stream.push({ type: "start", partial: baseMessage(model, [], "stop") });
          await pause(5000, signal);
          if (signal?.aborted) return finishAborted();
          return finishText("Unexpected completion.");
        }

        if (prompt.includes(${JSON.stringify(FAULT_PROMPTS.workflowAbort)})) {
          if (toolResults.length === 0) {
            return finishTool("subagent", {
              async: false,
              tasks: [
                { agent: "pi-e2e-child", task: "nested-hold", model: ${JSON.stringify(MODEL)} },
                { agent: "pi-e2e-child", task: "nested-hold", model: ${JSON.stringify(MODEL)}, label: "second" },
              ],
            });
          }
          return finishText("Unexpected workflow abort finish.");
        }

        if (prompt.includes(${JSON.stringify(FAULT_PROMPTS.workflowReject)})) {
          if (toolResults.length === 0) {
            return finishTool("subagent", {
              async: false,
              tasks: [
                { agent: "pi-e2e-child", task: "nested-reject", model: ${JSON.stringify(MODEL)} },
                { agent: "pi-e2e-child", task: "nested-reject", model: ${JSON.stringify(MODEL)}, label: "second" },
              ],
              options: {
                acceptance: {
                  level: "checked",
                  criteria: [{ id: "criterion-1", must: "Required check" }],
                },
              },
            });
          }
          return finishText("Workflow rejection handled.");
        }

        if (prompt.includes(${JSON.stringify(FAULT_PROMPTS.foregroundTimeout)})) {
          if (toolResults.length === 0) {
            return finishTool("subagent", {
              agent: "pi-e2e-child",
              async: false,
              label: "pi-e2e-timeout-child",
              task: "nested-timeout",
              model: ${JSON.stringify(MODEL)},
              timeoutMs: 2500,
            });
          }
          return finishText("Foreground timeout handled.");
        }

        // Catch-all for any custom wake notification (Pi converts custom messages to user role for LLM).
        if (lastUser?.role === "user" && afterUser.length === 0) {
          return finishText("Pi carried on.");
        }
        finishText("pi-e2e-ready");
      })();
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
  "message_update",
  "message_end",
  "tool_execution_start",
  "tool_execution_update",
  "tool_execution_end",
]);

interface RawEntry {
  t: number;
  sent?: Record<string, unknown>;
  frame?: Record<string, unknown>;
  panel?: Record<string, unknown>;
  step?: Record<string, unknown>;
}

function stripResponseId(f: Record<string, unknown>): Record<string, unknown> {
  if (f.type !== "response") return f;
  const copy = { ...f };
  delete copy.id;
  return copy;
}

// Pseudonymize host paths, random UUIDs, and run IDs in both values and dynamic object
// keys while keeping deterministic offline scenario prose and real Pi/pi-subagents
// protocol structure intact.
export function createJourneySanitizer(rootDirs: string[]) {
  const idMap = new Map<string, string>();
  const runMap = new Map<string, string>();
  const nextId = (v: string) => {
    let mapped = idMap.get(v);
    if (!mapped) {
      mapped = `id-${idMap.size + 1}`;
      idMap.set(v, mapped);
    }
    return mapped;
  };
  const nextRun = (v: string) => {
    let mapped = runMap.get(v);
    if (!mapped) {
      mapped = `run-${runMap.size + 1}`;
      runMap.set(v, mapped);
    }
    return mapped;
  };

  const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
  const SHORT_HEX_RE = /\b[0-9a-f]{8}\b/g;

  const sortedRoots = [...new Set(rootDirs.filter(Boolean))].sort((a, b) => b.length - a.length);

  function scrubString(value: string, key: string): string {
    if (
      [
        "sessionFile",
        "sessionPath",
        "transcriptPath",
        "workflowReceiptPath",
        "metadataPath",
        "outputPath",
        "savedOutputPath",
        "inputPath",
        "receiptPath",
        "cwd",
      ].includes(key)
    ) {
      return "sample";
    }
    if (key === "asyncDir") return "$async-dir";
    if (key === "path" && value.endsWith("fixture.ts")) return "fixture.ts";
    if (key === "path" && (value.startsWith("/") || value.includes("/"))) return "sample";
    if (key === "runId" || key === "asyncId" || key === "workflowRunId") {
      return nextRun(value);
    }
    if (
      key === "id" &&
      (UUID_RE.test(value) || value.startsWith("call_") || /^[0-9a-f]{8}$/i.test(value))
    ) {
      UUID_RE.lastIndex = 0;
      return runMap.has(value) ? runMap.get(value)! : nextId(value);
    }
    if (
      key === "toolCallId" ||
      key === "parentToolCallId" ||
      key === "replyTo" ||
      key === "sessionId"
    ) {
      return runMap.has(value) ? runMap.get(value)! : nextId(value);
    }
    let out = value;
    for (const root of sortedRoots) {
      if (out.includes(root)) out = out.replaceAll(root, "/tmp/capture-workspace");
    }
    out = out.replace(/\/Users\/[^\s"'`)\]},;]+/g, "sample");
    out = out.replace(/\/private\/var\/[^\s"'`)\]},;]+/g, "sample");
    out = out.replace(/\/var\/folders\/[^\s"'`)\]},;]+/g, "sample");
    out = out.replace(/\/tmp\/[^\s"'`)\]},;]+/g, "sample");
    out = out.replace(UUID_RE, (m) => (runMap.has(m) ? runMap.get(m)! : nextId(m)));
    // Replace known run IDs embedded in text (e.g. "Run: <id>", subagent_wait({id:"..."})).
    for (const [raw, mapped] of runMap) {
      if (raw.length >= 6 && out.includes(raw)) out = out.replaceAll(raw, mapped);
    }
    for (const [raw, mapped] of idMap) {
      if (raw.length >= 6 && out.includes(raw)) out = out.replaceAll(raw, mapped);
    }
    // Replace any remaining 8-char hex run/request IDs in supervisor/mission prose.
    out = out.replace(/\b(Run|Mission):\s*([0-9a-f]{6,})\b/gi, (_, label: string, hex: string) => {
      return `${label}: ${runMap.get(hex) ?? nextRun(hex)}`;
    });
    out = out.replace(
      /(replyTo|id):"([0-9a-f]{6,}|req-[^"]+|sup-[^"]+)"/g,
      (_, field: string, raw: string) => {
        const mapped = field === "id" ? (runMap.get(raw) ?? nextRun(raw)) : nextId(raw);
        return `${field}:"${mapped}"`;
      },
    );
    out = out.replace(
      /Replied to supervisor request ([A-Za-z0-9_-]+)/g,
      (_, raw: string) =>
        `Replied to supervisor request ${/^id-\d+$/.test(raw) ? raw : nextId(raw)}`,
    );
    out = out.replace(/\bworkflow-script\.js\b/g, "sample");
    out = out.replace(/(Workflow failed: Error: tasks failed):[\s\S]*$/, "$1");
    out = out.replace(SHORT_HEX_RE, (m) => (runMap.has(m) ? runMap.get(m)! : m));
    return out;
  }

  function scrubKey(key: string): string {
    if (runMap.has(key)) return runMap.get(key)!;
    if (idMap.has(key)) return idMap.get(key)!;
    if (UUID_RE.test(key)) {
      UUID_RE.lastIndex = 0;
      return nextId(key);
    }
    if (
      /\/(?:Users|home|private\/var|var\/folders|tmp)\//i.test(key) ||
      /[a-z]:\\+Users\\+/i.test(key)
    ) {
      return nextId(key);
    }
    return scrubString(key, "");
  }

  function walk(v: unknown, key = ""): unknown {
    if (Array.isArray(v)) return v.map((item) => walk(item, ""));
    if (v && typeof v === "object") {
      const obj = v as Record<string, unknown>;
      // First pass: register runIds in this object so sibling text fields map consistently.
      for (const k of ["runId", "asyncId", "workflowRunId"]) {
        if (typeof obj[k] === "string" && obj[k]) nextRun(obj[k]);
      }
      if (key === "runs" || (obj.kind === "workflow" && typeof obj.id === "string" && obj.id)) {
        if (typeof obj.id === "string" && obj.id) nextRun(obj.id);
      }
      const res: Record<string, unknown> = {};
      for (const [k, val] of Object.entries(obj)) {
        const cleanKey = scrubKey(k);
        if (k === "id" && obj.kind === "workflow" && typeof val === "string") {
          res[cleanKey] = nextRun(val);
        } else {
          res[cleanKey] = walk(val, k);
        }
      }
      return res;
    }
    if (typeof v === "string") return scrubString(v, key);
    return v;
  }

  return { walk, nextRun, nextId };
}

function assertSanitizedJsonl(rows: unknown[]): void {
  const serialized = rows.map((r) => JSON.stringify(r)).join("\n");
  if (/\/Users\/|\/home\/|[a-z]:\\+Users\\+|\/var\/folders\/|\/private\/var\//i.test(serialized)) {
    throw new Error("Sanitized journey tape still contains a host path");
  }
  if (/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i.test(serialized)) {
    throw new Error("Sanitized journey tape still contains an unmasked UUID");
  }
  const credentials = serialized.replace(/\btask-[12]\b(?![\w.-])/g, " ");
  if (
    /sk-|ghp_|AIza|ya29\.|Bearer [A-Za-z0-9._-]{20,}|BEGIN [^\r\n]*PRIVATE KEY/.test(credentials)
  ) {
    throw new Error("Sanitized journey tape triggered credential pattern");
  }
}

function preRegisterIds(entries: RawEntry[], san: ReturnType<typeof createJourneySanitizer>): void {
  const visit = (v: unknown) => {
    if (Array.isArray(v)) {
      v.forEach(visit);
      return;
    }
    if (!v || typeof v !== "object") return;
    const obj = v as Record<string, unknown>;
    for (const k of ["runId", "asyncId", "workflowRunId"]) {
      if (typeof obj[k] === "string" && obj[k]) san.nextRun(obj[k]);
    }
    if (obj.kind === "workflow" && typeof obj.id === "string" && obj.id) {
      san.nextRun(obj.id);
    }
    for (const k of ["toolCallId", "parentToolCallId", "replyTo", "sessionId"]) {
      if (typeof obj[k] === "string" && obj[k]) san.nextId(obj[k]);
    }
    if (typeof obj.id === "string" && obj.type === "toolCall") san.nextId(obj.id);
    Object.values(obj).forEach(visit);
  };
  for (const e of entries) {
    if (e.frame) visit(e.frame);
    if (e.panel) visit(e.panel);
  }
}

async function withControlledPi(
  label: string,
  run: (ctx: {
    child: ReturnType<typeof spawn>;
    rows: readline.Interface;
    bridge: PanelBridge;
    token: string;
    base: number;
    raw: RawEntry[];
    send: (sent: Record<string, unknown>) => void;
    pollStatus: () => Promise<Record<string, unknown> | null>;
    onPanelOp: (handler: (op: Record<string, unknown>) => void | Promise<void>) => void;
    dropPanelOnce: () => void;
    cli: string;
    piSubagents: string;
    rootDirs: string[];
  }) => Promise<void>,
): Promise<void> {
  const { discoverLocalPiPackages } = await import("../../service/src/session/pi-agent-home.ts");
  const { PanelBridge: PanelBridgeCtor } =
    await import("../../service/src/session/panel-bridge.ts");
  const { localPiBinary, localPiSdkAnchor } = await import("../../service/tests/local-pi.ts");
  const { prepareControlledPiAgentHome } = await import("./fixtures/pi-test-home.ts");
  const { piSubagentsRoot } = discoverLocalPiPackages();
  if (!localPiBinary || !piSubagentsRoot)
    throw new Error("Offline capture requires Pi and pi-subagents installed locally");
  if (!fs.existsSync(PI_EXTENSION))
    throw new Error("Build dist/pi-extension.mjs first (npm run build -w service)");

  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `capture-${label}-`)));
  const cleanupDirs: string[] = [root];
  let bridge: PanelBridge | undefined;

  try {
    fs.writeFileSync(path.join(root, "fixture.ts"), 'export const value = "sample";\n');
    const home = prepareControlledPiAgentHome({
      mode: "test-synthetic",
      sourceAgentDir: root,
      packages: [piSubagentsRoot],
      offline: true,
    });
    for (const d of [home.piAgentDir, home.geminiHome, home.env.PI_SUBAGENTS_TEMP_ROOT]) {
      if (d) cleanupDirs.push(d);
    }

    const activeBridge = (bridge = new PanelBridgeCtor());
    let panelHandler: ((op: Record<string, unknown>) => void | Promise<void>) | undefined;
    const { port } = await activeBridge.listen();
    const token = activeBridge.registerSession({
      getToolset: () => null,
      onOp: async (op) => {
        await panelHandler?.(op);
      },
    });
    const ext = path.join(home.piAgentDir, "extensions", "scenario.ts");
    fs.mkdirSync(path.dirname(ext), { recursive: true });
    writeOfflineScenario(ext, localPiSdkAnchor);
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
      `---\nname: pi-e2e-child\ndescription: Deterministic Pi journey child\nextensions: ${ext}\ntools: hold_fixture, bash, contact_supervisor\n---\nFollow the offline journey scenario.\n`,
    );

    const cli = execFileSync(localPiBinary, ["--version"], { encoding: "utf8" }).trim();
    const { version: piSubagents } = JSON.parse(
      fs.readFileSync(path.join(piSubagentsRoot, "package.json"), "utf8"),
    ) as { version: string };

    const child = spawn(
      localPiBinary,
      [
        "--mode",
        "rpc",
        "--offline",
        "--no-mcp",
        "--no-skills",
        "--no-context-files",
        "-e",
        PI_EXTENSION,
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
          YAAT_PANEL_PORT: String(port),
          YAAT_PANEL_TOKEN: token,
          YAAT_PI_SUBAGENTS_ROOT: piSubagentsRoot,
        },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    const closeChild = trackCaptureChild(child, 60_000, 55_000);
    const rows = readline.createInterface({ input: child.stdout });
    const raw: RawEntry[] = [];
    const base = Date.now();
    const send = (sent: Record<string, unknown>) => {
      raw.push({ t: Date.now() - base, sent });
      child.stdin.write(jsonLine(sent));
    };

    try {
      await activeBridge.waitForReady(token, 10_000);
      const pollStatus = async () => {
        try {
          const result = await activeBridge.request(
            token,
            { kind: "subagents", method: "status" },
            3000,
          );
          return (result as Record<string, unknown>) ?? null;
        } catch {
          return null;
        }
      };
      const dropPanelOnce = () => {
        // Exercise the extension's real socket reconnect loop by closing the active peer socket
        // without sending auth_error (close(false) drops the TCP connection cleanly).
        const routes = (
          activeBridge as unknown as {
            routes: Map<string, { peer?: { close(now?: boolean): void } }>;
          }
        ).routes;
        routes.get(token)?.peer?.close(false);
      };
      await run({
        child,
        rows,
        bridge: activeBridge,
        token,
        base,
        raw,
        send,
        pollStatus,
        onPanelOp: (h) => {
          panelHandler = h;
        },
        dropPanelOnce,
        cli,
        piSubagents,
        rootDirs: cleanupDirs.filter((d): d is string => Boolean(d)),
      });
    } finally {
      rows.close();
      await closeChild();
    }
  } finally {
    await bridge?.close().catch(() => undefined);
    for (const d of cleanupDirs) if (d) fs.rmSync(d, { recursive: true, force: true });
  }
}

export async function captureCollaborationJourney(snap: string): Promise<void> {
  let cliVersion = "";
  let piSubagentsVersion = "";
  let capturedRaw: RawEntry[] = [];
  let rootDirs: string[] = [];

  await withControlledPi("pi-collab", async (ctx) => {
    cliVersion = ctx.cli;
    piSubagentsVersion = ctx.piSubagents;
    rootDirs = ctx.rootDirs;

    const iter = ctx.rows[Symbol.asyncIterator]();
    let stepIndex = 0;
    const addStep = (step: Record<string, unknown>) => {
      ctx.raw.push({ t: Date.now() - ctx.base, step: { ...step, i: stepIndex++ } });
    };
    const nextFrame = async (): Promise<Record<string, unknown>> => {
      const { value, done } = await iter.next();
      if (done) throw new Error("Pi stdout closed unexpectedly");
      const frame = parseJsonLine<Record<string, unknown>>(value);
      ctx.raw.push({ t: Date.now() - ctx.base, frame });
      return frame;
    };
    const drainUntilStats = async (
      onFrame?: (f: Record<string, unknown>) => Promise<void> | void,
    ) => {
      for (;;) {
        const frame = await nextFrame();
        await onFrame?.(frame);
        if (frame.type === "agent_settled") ctx.send({ type: "get_session_stats" });
        if (frame.type === "response" && frame.command === "get_session_stats") return;
      }
    };

    let capturePhase: "idle" | "detached" | "async" | "busy" = "idle";
    const foregroundEvents: Record<string, unknown>[] = [];
    let droppedBeforeForeground = false;
    let asyncCompletionSeen = false;
    let busyCompletionSeen = false;
    let busyStatusRecorded = 0;

    ctx.onPanelOp(async (op) => {
      if (op.kind !== "jobs_changed") return;
      if (op.foreground) {
        foregroundEvents.push(op);
        ctx.raw.push({ t: Date.now() - ctx.base, panel: op });
        if (foregroundEvents.length === 1) {
          // Drop the socket before acknowledgement so the extension retries once after reconnect.
          ctx.dropPanelOnce();
        }
        return;
      }
      if (op.completion) {
        ctx.raw.push({ t: Date.now() - ctx.base, panel: op });
        if (capturePhase === "async") asyncCompletionSeen = true;
        if (capturePhase === "busy") busyCompletionSeen = true;
        return;
      }
      if (capturePhase === "busy" && busyStatusRecorded < 1) {
        const status = await ctx.pollStatus();
        const snapshot = status?.asyncSnapshot as
          { runs?: { state?: string; children?: unknown[] }[] } | undefined;
        if (
          busyStatusRecorded < 1 &&
          snapshot?.runs?.some((r) => r.state === "running" && (r.children?.length ?? 0) >= 2)
        ) {
          busyStatusRecorded++;
          ctx.raw.push({
            t: Date.now() - ctx.base,
            panel: { kind: "status", result: { asyncSnapshot: snapshot } },
          });
        }
      }
    });

    // Stage 1: Normal streaming turn (thinking + text + stats).
    addStep({ op: "send", text: COLLAB_PROMPTS.intro });
    ctx.send({ type: "prompt", message: COLLAB_PROMPTS.intro });
    await drainUntilStats();
    addStep({ op: "check", name: "introStats" });

    // Stage 2: Built-in bash (timeout: 4) + edit tools.
    addStep({ op: "send", text: COLLAB_PROMPTS.tools });
    ctx.send({ type: "prompt", message: COLLAB_PROMPTS.tools });
    await drainUntilStats();

    // Stage 3: Foreground parallel subagents (hold_fixture + bash x2).
    addStep({ op: "send", text: COLLAB_PROMPTS.foreground });
    ctx.send({ type: "prompt", message: COLLAB_PROMPTS.foreground });
    await drainUntilStats();

    // Stage 4: Detached foreground child (contact_supervisor -> subagent_reply -> waiting -> wake + PanelBridge reconnect).
    capturePhase = "detached";
    addStep({ op: "send", text: COLLAB_PROMPTS.detached });
    ctx.send({ type: "prompt", message: COLLAB_PROMPTS.detached });
    let sawDetachedEnd = false;
    await drainUntilStats((f) => {
      if (f.type === "tool_execution_end" && f.toolName === "subagent") {
        sawDetachedEnd = Boolean(
          (f.result as { details?: { results?: { detached?: boolean }[] } } | undefined)?.details
            ?.results?.[0]?.detached,
        );
        if (!sawDetachedEnd) {
          throw new Error(`Stage 4 subagent did not detach: ${JSON.stringify(f.result)}`);
        }
      }
      if (
        !droppedBeforeForeground &&
        f.type === "tool_execution_end" &&
        f.toolName === "subagent_reply"
      ) {
        droppedBeforeForeground = true;
        ctx.dropPanelOnce();
      }
    });
    addStep({ op: "check", name: "detachedWaiting" });
    // Wait for detached child completion wake turn + both foreground PanelBridge deliveries.
    await drainUntilStats();
    const fgDeadline = Date.now() + 8000;
    while (foregroundEvents.length < 2 && Date.now() < fgDeadline) {
      await new Promise((r) => setTimeout(r, 40));
    }
    if (foregroundEvents.length < 1) {
      const stage4Start = ctx.raw.findIndex((e) => e.step?.text === COLLAB_PROMPTS.detached);
      const dump = ctx.raw.slice(stage4Start).map((e) => ({
        t: e.t,
        step: e.step,
        panel: e.panel ? Object.keys(e.panel) : undefined,
        type: e.frame?.type,
        tool: e.frame?.toolName,
        role: (e.frame?.message as { role?: string; customType?: string } | undefined)?.role,
        custom: (e.frame?.message as { customType?: string } | undefined)?.customType,
        text: JSON.stringify(
          (e.frame?.message as { content?: unknown } | undefined)?.content ??
            (e.frame?.result as { content?: unknown } | undefined)?.content,
        )?.slice(0, 140),
      }));
      throw new Error(
        `Expected detached foreground PanelBridge completion; stage4=${JSON.stringify(dump, null, 2)}`,
      );
    }

    // Stage 5: Async parallel subagents (waiting checkpoint -> completion wake backfill).
    capturePhase = "async";
    addStep({ op: "send", text: COLLAB_PROMPTS.async });
    ctx.send({ type: "prompt", message: COLLAB_PROMPTS.async });
    await drainUntilStats();
    // Poll real async status snapshot once children appear as running.
    let asyncStatus: Record<string, unknown> | null = null;
    const statusDeadline = Date.now() + 3000;
    while (Date.now() < statusDeadline) {
      const s = await ctx.pollStatus();
      const runs = (
        s?.asyncSnapshot as { runs?: { children?: unknown[]; state?: string }[] } | undefined
      )?.runs;
      if (runs?.some((r) => r.state === "running" && (r.children?.length ?? 0) === 2)) {
        asyncStatus = s;
        break;
      }
      await new Promise((r) => setTimeout(r, 30));
    }
    if (!asyncStatus) throw new Error("Missing running async status snapshot");
    ctx.raw.push({
      t: Date.now() - ctx.base,
      panel: { kind: "status", result: { asyncSnapshot: asyncStatus.asyncSnapshot } },
    });
    addStep({ op: "check", name: "asyncWaiting" });

    // Wait for async completion wake turn.
    let asyncNotifiedMarked = false;
    await drainUntilStats((f) => {
      if (
        !asyncNotifiedMarked &&
        f.type === "message_start" &&
        (f.message as { role?: string; customType?: string } | undefined)?.role === "custom"
      ) {
        asyncNotifiedMarked = true;
        addStep({ op: "check", name: "asyncNotified" });
      }
    });
    if (!asyncCompletionSeen) {
      const waitEnd = Date.now() + 2000;
      while (!asyncCompletionSeen && Date.now() < waitEnd) {
        await new Promise((r) => setTimeout(r, 25));
      }
    }

    // Stage 6: Busy wake joining launch reply before next parent turn + queued prompt during streaming.
    capturePhase = "busy";
    addStep({ op: "send", text: COLLAB_PROMPTS.busy });
    ctx.send({ type: "prompt", message: COLLAB_PROMPTS.busy });
    let busyNotifiedMarked = false;
    await drainUntilStats((f) => {
      if (f.type === "tool_execution_end" && f.toolName === "subagent") {
        // Poll real status while launch turn is held in provider pause until both running children appear.
        void (async () => {
          const deadline = Date.now() + 700;
          while (busyStatusRecorded < 1 && Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, 40));
            const status = await ctx.pollStatus();
            const snapshot = status?.asyncSnapshot as
              { runs?: { state?: string; children?: unknown[] }[] } | undefined;
            if (
              busyStatusRecorded < 1 &&
              snapshot?.runs?.some((r) => r.state === "running" && (r.children?.length ?? 0) >= 2)
            ) {
              busyStatusRecorded++;
              ctx.raw.push({
                t: Date.now() - ctx.base,
                panel: { kind: "status", result: { asyncSnapshot: snapshot } },
              });
            }
          }
        })();
      }
      if (
        !busyNotifiedMarked &&
        f.type === "message_end" &&
        (f.message as { role?: string; customType?: string } | undefined)?.role === "custom"
      ) {
        busyNotifiedMarked = true;
        addStep({ op: "check", name: "busyNotified" });
      }
    });
    if (!busyNotifiedMarked || !busyCompletionSeen) {
      throw new Error(
        `Busy wake did not join launch turn (notified=${busyNotifiedMarked}, completion=${busyCompletionSeen})`,
      );
    }

    // Stage 7: Next parent turn with a queued user prompt dispatched FIFO after settlement.
    capturePhase = "idle";
    addStep({ op: "send", text: COLLAB_PROMPTS.followup });
    ctx.send({ type: "prompt", message: COLLAB_PROMPTS.followup });
    let queuedRecorded = false;
    await drainUntilStats((f) => {
      if (
        !queuedRecorded &&
        f.type === "message_end" &&
        (f.message as { role?: string } | undefined)?.role === "user"
      ) {
        queuedRecorded = true;
        addStep({ op: "send", text: COLLAB_PROMPTS.queued });
        addStep({ op: "check", name: "queued" });
      }
    });
    // Now dispatch the queued prompt after settlement (matching Workspace FIFO behavior).
    ctx.send({ type: "prompt", message: COLLAB_PROMPTS.queued });
    await drainUntilStats();
    addStep({ op: "check", name: "drained" });

    capturedRaw = ctx.raw;
  });

  const filtered = filterCollaborationEntries(capturedRaw);
  const san = createJourneySanitizer(rootDirs);
  preRegisterIds(filtered, san);
  const cleaned = filtered.map((e) => {
    if (e.step || e.sent) return e;
    if (e.panel) return { t: e.t, panel: san.walk(e.panel) };
    return { t: e.t, frame: san.walk(stripResponseId(e.frame!)) };
  });

  const header = {
    backend: "pi",
    fixture: "pi-journey-collaboration",
    description:
      "Continuous real-Pi collaboration journey covering thinking, built-in tools, foreground/detached/async/busy subagents, and queued prompt ordering.",
    source:
      "pi --mode rpc / installed pi-subagents; offline continuous collaboration journey with bundled extension and PanelBridge",
    model: MODEL,
    cli: cliVersion,
    piSubagents: piSubagentsVersion,
    recordedAt: new Date().toISOString(),
  };
  const rows = [{ header }, ...cleaned];
  assertSanitizedJsonl(rows);
  writeJsonl(path.join(snap, "pi/pi-journey-collaboration.jsonl"), rows);
}

function filterCollaborationEntries(raw: RawEntry[]): RawEntry[] {
  // Keep full message_update stream only for Stage 1 (thinking+text) so the tape
  // stays compact while preserving every thinking/text streaming delta and all
  // subagent tool_execution_update progress anchors.
  const out: RawEntry[] = [];
  let stage = 0;
  let keptDetachedUpdate = false;
  for (const entry of raw) {
    if (entry.step) {
      if (entry.step.op === "send") stage++;
      out.push(entry);
      continue;
    }
    if (entry.sent || entry.panel) {
      out.push(entry);
      continue;
    }
    const f = entry.frame;
    if (!f || !KEEP_EVENTS.has(String(f.type))) continue;
    if (f.type === "response" && !["prompt", "get_session_stats"].includes(String(f.command)))
      continue;
    if (
      String(f.type).startsWith("message_") &&
      ["system", "toolResult"].includes(String((f.message as { role?: string } | undefined)?.role))
    )
      continue;
    if (f.type === "message_update") {
      if (stage === 1) out.push(entry);
      continue;
    }
    if (String(f.type).startsWith("tool_execution_") && f.toolName === "subagent_launch") continue;
    if (f.type === "tool_execution_update") {
      // Keep bash updates in stage 2 and the contact_supervisor running update in stage 4.
      if (f.toolName === "bash") {
        out.push(entry);
        continue;
      }
      if (f.toolName === "subagent") {
        const progress = (
          f.partialResult as { details?: { progress?: { currentTool?: string }[] } } | undefined
        )?.details?.progress;
        if (!keptDetachedUpdate && progress?.some((p) => p.currentTool === "contact_supervisor")) {
          keptDetachedUpdate = true;
          out.push(entry);
        }
      }
      continue;
    }
    out.push(entry);
  }
  return out;
}

export async function captureAbortAndFailuresJourney(snap: string): Promise<void> {
  let cliVersion = "";
  let piSubagentsVersion = "";
  let capturedRaw: RawEntry[] = [];
  let rootDirs: string[] = [];

  await withControlledPi("pi-faults", async (ctx) => {
    cliVersion = ctx.cli;
    piSubagentsVersion = ctx.piSubagents;
    rootDirs = ctx.rootDirs;

    const iter = ctx.rows[Symbol.asyncIterator]();
    let stepIndex = 0;
    const addStep = (step: Record<string, unknown>) => {
      ctx.raw.push({ t: Date.now() - ctx.base, step: { ...step, i: stepIndex++ } });
    };
    const nextFrame = async (): Promise<Record<string, unknown>> => {
      const { value, done } = await iter.next();
      if (done) throw new Error("Pi stdout closed unexpectedly");
      const frame = parseJsonLine<Record<string, unknown>>(value);
      ctx.raw.push({ t: Date.now() - ctx.base, frame });
      return frame;
    };
    const drainUntilStats = async (
      onFrame?: (f: Record<string, unknown>) => Promise<void> | void,
    ) => {
      let sawAbortResponse = false;
      let sentAbort = false;
      for (;;) {
        const frame = await nextFrame();
        if (frame.type === "response" && frame.command === "abort") sawAbortResponse = true;
        await onFrame?.(frame);
        if (ctx.raw.at(-1)?.sent?.type === "abort") sentAbort = true;
        if (frame.type === "agent_settled") ctx.send({ type: "get_session_stats" });
        if (frame.type === "response" && frame.command === "get_session_stats") {
          if (sentAbort && !sawAbortResponse) {
            const extra = await nextFrame();
            if (extra.type !== "response" || extra.command !== "abort") {
              throw new Error(`Expected abort response, got ${JSON.stringify(extra)}`);
            }
          }
          return;
        }
      }
    };

    // Stage 1: Plain streaming Stop interrupt.
    addStep({ op: "send", text: FAULT_PROMPTS.streamAbort });
    ctx.send({ type: "prompt", message: FAULT_PROMPTS.streamAbort });
    let abortedStream = false;
    await drainUntilStats((f) => {
      if (
        !abortedStream &&
        f.type === "message_end" &&
        (f.message as { role?: string } | undefined)?.role === "user"
      ) {
        abortedStream = true;
        addStep({ op: "interrupt" });
        ctx.send({ type: "abort" });
        addStep({ op: "check", name: "aborting" });
      }
    });

    // Stage 2: Active foreground parallel workflow Stop interrupt.
    addStep({ op: "send", text: FAULT_PROMPTS.workflowAbort });
    ctx.send({ type: "prompt", message: FAULT_PROMPTS.workflowAbort });
    let abortedWorkflow = false;
    await drainUntilStats((f) => {
      if (abortedWorkflow || f.type !== "tool_execution_update" || f.toolName !== "subagent")
        return;
      const children = (
        f.partialResult as {
          details?: { workflowChildren?: { children?: { state?: string; model?: string }[] } };
        }
      )?.details?.workflowChildren?.children;
      if (
        children?.length === 2 &&
        children.every((c) => c.state === "running" && Boolean(c.model))
      ) {
        abortedWorkflow = true;
        addStep({ op: "interrupt" });
        ctx.send({ type: "abort" });
      }
    });
    if (!abortedWorkflow)
      throw new Error("Did not observe both running workflow children to abort");

    // Stage 3: Blocking workflow acceptance rejection.
    addStep({ op: "send", text: FAULT_PROMPTS.workflowReject });
    ctx.send({ type: "prompt", message: FAULT_PROMPTS.workflowReject });
    await drainUntilStats();

    // Stage 4: Genuine foreground subagent timeout.
    addStep({ op: "send", text: FAULT_PROMPTS.foregroundTimeout });
    ctx.send({ type: "prompt", message: FAULT_PROMPTS.foregroundTimeout });
    await drainUntilStats();

    capturedRaw = ctx.raw;
  });

  const filtered = filterFaultEntries(capturedRaw);
  const san = createJourneySanitizer(rootDirs);
  preRegisterIds(filtered, san);
  const cleaned = filtered.map((e) => {
    if (e.step || e.sent) return e;
    return { t: e.t, frame: san.walk(stripResponseId(e.frame!)) };
  });

  const header = {
    backend: "pi",
    fixture: "pi-journey-abort-and-failures",
    description:
      "Continuous real-Pi fault journey covering plain Stop interrupt, foreground workflow Stop, acceptance rejection, and foreground timeout with empty end details.",
    source:
      "pi --mode rpc / installed pi-subagents; offline abort, rejection, and foreground timeout journey",
    model: MODEL,
    cli: cliVersion,
    piSubagents: piSubagentsVersion,
    recordedAt: new Date().toISOString(),
  };
  const rows = [{ header }, ...cleaned];
  assertSanitizedJsonl(rows);
  writeJsonl(path.join(snap, "pi/pi-journey-abort-and-failures.jsonl"), rows);
}

function filterFaultEntries(raw: RawEntry[]): RawEntry[] {
  // For Stage 4 (timeout), keep one live running update + final pre-throw update.
  // For Stages 2 and 3 (workflow abort/reject), keep workflow updates where child states or trace change.
  const out: RawEntry[] = [];
  let stage = 0;
  let lastWorkflowSig = "";
  const timeoutUpdates: RawEntry[] = [];
  const flushTimeoutUpdates = () => {
    if (!timeoutUpdates.length) return;
    const running = timeoutUpdates.find(
      (e) =>
        (e.frame?.partialResult as { details?: { progress?: { status?: string }[] } } | undefined)
          ?.details?.progress?.[0]?.status === "running",
    );
    const last = timeoutUpdates.at(-1)!;
    const kept = new Set([running, last].filter(Boolean));
    for (const u of timeoutUpdates) if (kept.has(u)) out.push(u);
    timeoutUpdates.length = 0;
  };

  for (const entry of raw) {
    if (entry.step) {
      if (entry.step.op === "send") {
        flushTimeoutUpdates();
        stage++;
        lastWorkflowSig = "";
      }
      out.push(entry);
      continue;
    }
    if (entry.sent) {
      out.push(entry);
      continue;
    }
    const f = entry.frame;
    if (!f || !KEEP_EVENTS.has(String(f.type))) continue;
    if (
      f.type === "response" &&
      !["prompt", "abort", "get_session_stats"].includes(String(f.command))
    )
      continue;
    if (
      String(f.type).startsWith("message_") &&
      ["system", "toolResult"].includes(String((f.message as { role?: string } | undefined)?.role))
    )
      continue;
    if (f.type === "message_update") continue;
    if (String(f.type).startsWith("tool_execution_") && f.toolName !== "subagent") continue;
    if (f.type === "tool_execution_update") {
      if (f.toolName !== "subagent") continue;
      if (stage === 4) {
        timeoutUpdates.push(entry);
        continue;
      }
      const details = (f.partialResult as { details?: Record<string, unknown> } | undefined)
        ?.details;
      const sig = JSON.stringify({
        trace: (details?.workflow as { trace?: unknown } | undefined)?.trace,
        children: (details?.workflowChildren as { children?: unknown } | undefined)?.children,
      });
      if (sig === lastWorkflowSig) continue;
      lastWorkflowSig = sig;
      out.push(entry);
      continue;
    }
    if (f.type === "tool_execution_end" && stage === 4) {
      flushTimeoutUpdates();
      if (
        f.isError !== true ||
        Object.keys((f.result as { details?: object })?.details ?? {}).length !== 0
      ) {
        throw new Error(
          `Expected timeout tool_execution_end with isError:true and details:{}, got ${JSON.stringify(f)}`,
        );
      }
    }
    out.push(entry);
  }
  flushTimeoutUpdates();
  return out;
}
