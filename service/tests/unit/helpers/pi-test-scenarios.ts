import * as fs from "node:fs";
import { testDirectory } from "./temp-directory";
import * as path from "node:path";
import { afterEach, vi } from "vitest";
import { HostRegistry, type Host } from "../../../src/session/host";
import type { PiRpcSpawnOptions } from "../../../src/session/pi-rpc";
import type { SessionConfig, StreamEvent, UsageStats } from "../../../src/session/types";
import { piFrame } from "../../snap/pi-wire";
import { createPiWireTransport, piIdleState, piRpcResponse } from "./pi-wire-harness";

export type PiTestRequest = { id: string; type: string; [key: string]: unknown };

export function delay(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

export function piSessionTestFiles(prefix: string) {
  const cleanup: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    for (const close of cleanup.splice(0).reverse()) await close();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });
  return { cleanup, tempDir: () => testDirectory(prefix) };
}

export function piTestConfig(dir: string, workspaceId: string, agentId: string): SessionConfig {
  const home = path.join(dir, "home");
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, "settings.json"), JSON.stringify({ packages: [] }));
  return {
    cwd: dir,
    backend: "pi",
    uploadsDir: dir,
    piAgentDir: home,
    piSessionDir: path.join(dir, "sessions"),
    workspaceId,
    agentId,
  };
}

export function piSpawnArg({ args }: PiRpcSpawnOptions, flag: string, fallback: string) {
  return args?.includes(flag) ? args[args.indexOf(flag) + 1] : fallback;
}

type PiStartupReplies = {
  state: ReturnType<typeof piIdleState>;
  models: object[];
  commands: object[];
  stats: object;
};

export function piSessionWire(
  replies: PiStartupReplies,
  onRequest?: (
    frame: PiTestRequest,
    respond: (data?: unknown, success?: boolean) => void,
  ) => boolean,
  error?: string,
) {
  const fixtures: Record<string, object> = {
    get_state: replies.state,
    get_available_models: { models: replies.models },
    get_available_thinking_levels: { levels: ["low", "high"] },
    get_commands: { commands: replies.commands },
    get_session_stats: replies.stats,
    prompt: { disposition: "started" },
  };
  const transport = createPiWireTransport({
    write(chunk: Buffer, _, callback) {
      const frame = JSON.parse(chunk.toString()) as PiTestRequest;
      if (!onRequest?.(frame, (data, success) => respond(frame, data, success))) {
        respond(frame, Object.hasOwn(fixtures, frame.type) ? fixtures[frame.type] : undefined);
      }
      callback();
    },
  });
  function respond(frame: PiTestRequest, data?: unknown, success = true) {
    transport.emit(piRpcResponse(frame, data, success ? undefined : error));
  }
  return { ...transport, respond };
}

export function stubLocalRegistry(
  label: string,
  sessions: Pick<Host, "createSession" | "restoreSession">,
) {
  const info = { id: "local", label, type: "local", connected: true } as const;
  const registry = new HostRegistry();
  registry.register({
    ...info,
    getInfo: () => ({ ...info }),
    destroySession: () => Promise.resolve(),
    ...sessions,
  });
  return registry;
}

export function collectPiEvents(session: {
  on(event: "event", listener: (event: StreamEvent) => void): unknown;
}) {
  const events: StreamEvent[] = [];
  session.on("event", (event) => events.push(event));
  return events;
}

export function subagentCards(events: StreamEvent[], kind: StreamEvent["kind"]) {
  return events.filter((event) => event.kind === kind).map((event) => event.subagent);
}

export function toolStarted(toolCallId: string, toolName: string, args: object) {
  return { type: "tool_execution_start", toolCallId, toolName, args };
}

export function toolFinished(toolCallId: string, toolName: string, result: object) {
  return { type: "tool_execution_end", toolCallId, toolName, result };
}

export function subagentNotice(details: object) {
  return { role: "custom", customType: "subagent-notify", details };
}

export function thinkingLevelEntry(id: string, parentId: string | null, thinkingLevel: string) {
  return { type: "thinking_level_change", id, parentId, thinkingLevel };
}

export function modelEntry(id: string, parentId: string, provider: string, modelId: string) {
  return { type: "model_change", id, parentId, provider, modelId };
}

export function toolResultMessage(
  toolCallId: string,
  toolName: string,
  content: object[] | string,
) {
  return { role: "toolResult", toolCallId, toolName, content };
}

export const emptyPiUsage = {
  input_tokens: 0,
  output_tokens: 0,
  cache_read_tokens: 0,
  cache_creation_tokens: 0,
  turns: 0,
  duration_ms: 0,
} satisfies UsageStats;

export function capturedUserEnd(text: unknown) {
  const frame = piFrame("message_end", { role: "user" });
  return { ...frame, message: { ...frame.message, content: [{ type: "text", text }] } };
}
