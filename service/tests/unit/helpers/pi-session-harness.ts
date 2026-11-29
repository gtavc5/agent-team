import { ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { expect, vi } from "vitest";
import { PanelBridge } from "../../../src/session/panel-bridge";
import { PiRpcClient, type PiRpcSpawnOptions } from "../../../src/session/pi-rpc";
import { PiSession, type PiSessionOptions } from "../../../src/session/pi";
import type { SessionConfig, SessionState } from "../../../src/session/types";
import { piIdleState, piPanelConnection, piReadyReport } from "./pi-wire-harness";
import {
  piSessionWire,
  piSpawnArg,
  piTestConfig,
  type piSessionTestFiles,
  type PiTestRequest as Frame,
} from "./pi-test-scenarios";

export type PiHarnessOverrides = {
  config?: Partial<SessionConfig>;
  options?: Partial<PiSessionOptions>;
  state?: (config: SessionConfig) => SessionState;
  disposition?: string;
  delayedQuota?: boolean;
  retire?: { trailing?: object; code?: number };
  holdPromptReply?: boolean;
  startupModel?: { provider: string; id: string };
  models?: Array<{
    provider: string;
    id: string;
    contextWindow?: number;
    reasoning?: boolean;
    thinkingLevelMap?: Partial<Record<string, string | null>>;
  }>;
};

export function piHarness(
  { tempDir, cleanup }: ReturnType<typeof piSessionTestFiles>,
  override: PiHarnessOverrides = {},
) {
  const dir = tempDir();
  const cfg = {
    ...piTestConfig(dir, "workspace", "agent"),
    piBridgeExtensionPath: "fixture",
    ...override.config,
  };
  const state = override.state?.(cfg);
  const panel = new PanelBridge();
  cleanup.push(() => panel.close());
  const register = vi.spyOn(panel, "registerSession");
  const clients: {
    rpc: PiRpcClient;
    wire: Frame[];
    event: (frame: object) => void;
    respond: (frame: Frame, data?: unknown, success?: boolean) => void;
    end: ReturnType<typeof vi.fn>;
    sessionFile: string;
    disconnect: () => void;
  }[] = [];
  const disposition = override.disposition ?? "started";
  const factory = vi.fn((opts: PiRpcSpawnOptions) => {
    expect(register).toHaveBeenCalledTimes(clients.length + 1);
    expect(opts.env?.YAAT_PANEL_TOKEN).toMatch(/^[a-f\d]{64}$/);
    const restored = piSpawnArg(opts, "--session", "");
    const sessionFile = restored || path.join(dir, "session.jsonl");
    const sessionId = restored
      ? (JSON.parse(fs.readFileSync(restored, "utf8").split("\n")[0]) as { id: string }).id
      : piSpawnArg(opts, "--session-id", "");
    if (!restored) writeSession(sessionFile, sessionId, cfg.cwd, []);

    const { headers, endpoint } = piPanelConnection(opts);
    const life = new AbortController();
    const bridgeReady = fetch(`${endpoint}/events`, { headers, signal: life.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error(`bridge toolset fetch failed: ${response.status}`);
        const stream = response.body!.getReader();
        await stream.read(); // A real extension receives its initial toolset before sending ready.
        cleanup.push(async () => {
          life.abort();
          await stream.cancel().catch(() => undefined);
        });
        return fetch(`${endpoint}/rpc`, {
          method: "POST",
          headers,
          body: JSON.stringify({ kind: "ready", report: piReadyReport(sessionId) }),
        });
      })
      .then(async (response) => {
        if (!response.ok) throw new Error(`bridge ready failed: ${response.status}`);
        await response.text();
      });
    void bridgeReady.catch(() => undefined);
    cleanup.push(() => bridgeReady);
    const wire: Frame[] = [];
    const {
      stdin,
      stdout,
      emit: event,
      respond,
    } = piSessionWire(
      {
        state: piIdleState(sessionId, sessionFile, override.startupModel),
        models: override.models ?? [{ provider: "mock", id: "test", contextWindow: 100 }],
        commands: [
          { name: "quota", source: "extension" },
          { name: "antigravity-acp", source: "extension" },
          { name: "gemini-acp", source: "extension" },
        ],
        stats: {
          tokens: { input: 99, output: 7 },
          cost: 3,
          contextUsage: { tokens: null, contextWindow: 100 },
        },
      },
      (frame, reply) => {
        wire.push(frame);
        if (frame.type === "compact" || frame.type === "steer") return true;
        if (frame.type !== "prompt") return false;
        if (override.holdPromptReply) return true;
        if (override.delayedQuota && frame.message === "/quota")
          setTimeout(() => reply({ disposition }), 31_000);
        else reply({ disposition }, disposition !== "rejected");
        return true;
      },
      "preflight denied",
    );
    const child = override.retire ? new ChildProcess() : undefined;
    const end = vi.fn(() => {
      if (child) {
        stdin.emit("close"); // Writable EOF can precede trailing stdout on OS pipes.
        const code = override.retire?.code ?? 0;
        Object.assign(child, { exitCode: code });
        child.emit("exit", code, null);
        if (override.retire?.trailing) event(override.retire.trailing);
        stdout.once("end", () => child.emit("close", code, null));
      }
      stdout.end();
    });
    stdin.on("finish", end);
    const rpc = new PiRpcClient({ stdin, stdout, child }, { requestTimeoutMs: 800 });
    const play = (f: object) => {
      const frame = f as { type: string; message?: { role: string; content: unknown } };
      if (frame.type === "message_end" && frame.message?.role === "user") {
        const prompt = [...wire].reverse().find((c) => c.type === "prompt");
        if (prompt)
          fs.appendFileSync(
            sessionFile,
            JSON.stringify({
              type: "message",
              message: { role: "user", content: frame.message.content ?? prompt.message },
            }) + "\n",
          );
      }
      event(f);
    };
    const disconnect = () => stdout.destroy(new Error("transport closed"));
    clients.push({ rpc, event: play, wire, respond, end, sessionFile, disconnect });
    return rpc;
  });
  const options = {
    panel,
    rpcFactory: factory,
    readyTimeoutMs: 500,
    ...override.options,
  };
  const session = state ? PiSession.fromState(state, options) : new PiSession(cfg, options);
  cleanup.push(() => session.dispose());
  const done = vi.fn();
  session.on("done", done);
  const emit = (frame: object) => clients[0].event(frame);
  return { dir, state, session, register, factory, clients, emit, done };
}

export function writeSession(
  file: string,
  sessionId: string,
  cwd: string,
  entries: Array<Record<string, unknown>>,
) {
  const records = [{ type: "session", version: 3, id: sessionId, cwd }, ...entries];
  fs.writeFileSync(file, `${records.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
}
