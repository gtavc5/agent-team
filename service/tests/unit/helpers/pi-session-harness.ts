import * as fs from "node:fs";
import { expect, vi } from "vitest";
import { piFrame, piReply } from "../../snap/pi-wire";
import { PanelBridge } from "../../../src/session/panel-bridge";
import { PiRpcClient, type PiRpcSpawnOptions } from "../../../src/session/pi-rpc";
import { PiSession, type PiSessionOptions } from "../../../src/session/pi";
import type { SessionConfig, SessionState } from "../../../src/session/types";
import {
  createPiWireTransport,
  openPiSession,
  piPanelConnection,
  piReadyReport,
} from "./pi-wire-harness";
import {
  piTestConfig,
  type piSessionTestFiles,
  type PiTestRequest as Frame,
} from "./pi-test-scenarios";

export type PiHarnessOverrides = {
  config?: Partial<SessionConfig>;
  options?: Partial<PiSessionOptions>;
  state?: (config: SessionConfig) => SessionState;
  holdPromptReply?: boolean;
  startupModel?: { provider: string; id: string };
  models?: Array<{
    provider: string;
    id: string;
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
    wire: Frame[];
    event: (frame: object) => void;
    sessionFile: string;
  }[] = [];
  const factory = vi.fn((opts: PiRpcSpawnOptions) => {
    expect(register).toHaveBeenCalledTimes(clients.length + 1);
    expect(opts.env?.YAAT_PANEL_KEY).toBeUndefined();
    expect(opts.env?.YAAT_PANEL_TOKEN).toMatch(/^[a-f\d]{64}$/);
    let model = override.startupModel ?? { provider: "mock", id: "test" };
    let thinkingLevel = "low";
    const { sessionFile, sessionId, startup } = openPiSession(
      opts,
      dir,
      model,
      override.models ?? [{ provider: "mock", id: "test", contextWindow: 100 }],
      [],
      ["low", "high"],
    );
    const peer = piPanelConnection(opts);
    peer.read((frame) => {
      if (frame.kind === "toolset") {
        peer.send({ kind: "ready", report: piReadyReport(sessionId) });
      } else if (frame.kind === "call_reply") peer.resolve(frame);
    });
    cleanup.push(() => peer.close());
    const wire: Frame[] = [];
    const {
      stdin,
      stdout,
      emit: event,
    } = createPiWireTransport({
      write(chunk: Buffer, _, callback) {
        const frame = JSON.parse(chunk.toString()) as Frame;
        wire.push(frame);
        const boot = startup.get(frame.type);
        if (boot)
          event({
            ...boot,
            id: frame.id,
            ...(frame.type === "get_state" && { data: { ...boot.data, model, thinkingLevel } }),
          });
        else if (frame.type === "set_model") {
          model = { provider: String(frame.provider), id: String(frame.modelId) };
          thinkingLevel = "low";
          event({ ...piReply(frame.type), command: frame.type, id: frame.id, data: model });
        } else if (frame.type === "set_thinking_level") {
          thinkingLevel = String(frame.level);
          event({ ...piReply(frame.type), command: frame.type, id: frame.id, data: undefined });
        } else if (
          frame.type === "get_session_stats" ||
          (frame.type === "prompt" && !override.holdPromptReply)
        )
          event({ ...piFrame("response", { command: frame.type }), id: frame.id });
        callback();
      },
    });
    stdin.on("finish", () => stdout.end());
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
    clients.push({ event: play, wire, sessionFile });
    return new PiRpcClient({ stdin, stdout }, { requestTimeoutMs: 800 });
  });
  const options = {
    panel,
    rpcFactory: factory,
    readyTimeoutMs: 500,
    ...override.options,
  };
  const session = state ? PiSession.fromState(state, options) : new PiSession(cfg, options);
  cleanup.push(() => session.dispose());
  return {
    dir,
    state,
    session,
    factory,
    clients,
    emit: (frame: object) => clients[0].event(frame),
  };
}
