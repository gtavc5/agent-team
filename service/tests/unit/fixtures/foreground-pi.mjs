// Stand in for the native executable, not the YAAT session, storage or panel bridge.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const args = process.argv.slice(2);
const arg = (name) => args[args.indexOf(name) + 1];
const env = process.env;
if (arg("--mode") !== "rpc" || env.PI_OFFLINE !== "1" || !args.includes("--session-dir")) {
  throw new Error("expected a fresh, offline Pi RPC invocation");
}
const sessionId = arg("--session-id");
const sessionFile = join(arg("--session-dir"), `${sessionId}.jsonl`);
const cwd = process.cwd();
const managedHome = join(env.YAAT_TEST_INSTANCE, "state/pi-home");
if (env.PI_CODING_AGENT_DIR !== managedHome) {
  throw new Error(`Expected managed Pi home ${managedHome}, got ${env.PI_CODING_AGENT_DIR}`);
}
JSON.parse(readFileSync(join(managedHome, "settings.json"), "utf8"));
const capture = readFileSync(join(import.meta.dirname, "../../snap/pi/basic-turn.jsonl"), "utf8")
  .trim()
  .split("\n")
  .map((line) => JSON.parse(line).frame)
  .filter(Boolean);
const recordedReply = (type) => capture.find((frame) => frame.command === type).data;
const model = {
  provider: "openai-codex",
  id: "gpt-6.2-astra",
  name: "Offline Pi",
  reasoning: true,
};
const entries = [];
const state = () => ({
  model,
  thinkingLevel: "high",
  isStreaming: false,
  isCompacting: false,
  steeringMode: "all",
  followUpMode: "all",
  sessionId,
  sessionFile,
  autoCompactionEnabled: true,
  messageCount: entries.length,
  pendingMessageCount: 0,
});
const print = (frame) => process.stdout.write(`${JSON.stringify(frame)}\n`);

const panel = `${env.YAAT_PANEL_URL}/v1/sessions/${encodeURIComponent(env.YAAT_PANEL_KEY)}`;
const headers = {
  authorization: `Bearer ${env.YAAT_PANEL_TOKEN}`,
  "content-type": "application/json",
};
const life = new AbortController();
const stream = await fetch(`${panel}/events`, { headers, signal: life.signal });
if (!stream.ok) throw Error(`Panel events: ${stream.status}`);
const ready = await fetch(`${panel}/rpc`, {
  method: "POST",
  headers,
  body: JSON.stringify({
    kind: "ready",
    report: {
      ownerToolNames: [],
      quotaProviders: [],
      requiredExtensionsRegistered: false,
      subagentsSessionId: null,
    },
  }),
});
if (!ready.ok) throw new Error(`Panel ready: ${ready.status} ${await ready.text()}`);

const responses = {
  get_state: state,
  get_available_models: () => ({ models: [model] }),
  get_commands: () => ({ commands: [] }),
  get_available_thinking_levels: () => ({ levels: ["high"] }),
  get_session_stats: () => ({ ...recordedReply("get_session_stats"), sessionId }),
  get_messages: () => ({ messages: entries.map((entry) => entry.message) }),
  set_model: () => model,
  set_thinking_level: () => undefined,
  abort: () => undefined,
};

for await (const line of createInterface({ input: process.stdin })) {
  const { id, type, message } = JSON.parse(line);
  const reply = (data) => print({ id, type: "response", command: type, success: true, data });
  if (Object.hasOwn(responses, type)) {
    reply(responses[type]());
    continue;
  }
  if (type !== "prompt") throw new Error(`Unexpected Pi command: ${type}`);
  const base = env.AGY_ACP_CCPA_BASE_URL;
  if (base) {
    const response = await fetch(`${base}/v1internal:fetchAvailableModels`);
    if (!response.ok) throw new Error(`Local proxy: ${response.status}`);
    await response.text();
  }
  const frames = capture.filter((frame) => frame.type !== "response");
  for (const frame of frames) {
    if (frame.message?.role === "user") frame.message.content[0].text = message;
    if (frame.type === "message_end" && ["user", "assistant"].includes(frame.message.role)) {
      entries.push({
        type: "message",
        id: `entry-${entries.length}`,
        parentId: entries.at(-1)?.id ?? null,
        timestamp: new Date().toISOString(),
        message: frame.message,
      });
    }
  }
  const header = {
    type: "session",
    version: 3,
    id: sessionId,
    timestamp: new Date().toISOString(),
    cwd,
  };
  // Simulate a native writer with a permissive umask; YAAT must secure its log.
  writeFileSync(
    sessionFile,
    [header, ...entries].map((entry) => JSON.stringify(entry)).join("\n") + "\n",
  );
  reply(recordedReply(type));
  for (const frame of frames) print(frame);
}
life.abort();
