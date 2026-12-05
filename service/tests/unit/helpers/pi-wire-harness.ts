import { ChildProcess } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { PassThrough, Writable, type WritableOptions } from "node:stream";
import type { PanelReadyReport } from "../../../src/session/panel-bridge";
import { join } from "node:path";
import { piSpawnArg } from "./pi-test-scenarios";
import { PanelSocket } from "../../../src/session/panel-socket";
import type { PiRpcSpawnOptions } from "../../../src/session/pi-rpc";
import { piFrames, piReply } from "../../snap/pi-wire";

export function piPanelConnection({ env }: PiRpcSpawnOptions) {
  return PanelSocket.connect(
    Number(env!.YAAT_PANEL_PORT),
    env!.YAAT_PANEL_KEY!,
    env!.YAAT_PANEL_TOKEN!,
  );
}

export function piReadyReport(sessionId: string): PanelReadyReport {
  return {
    quotaProviders: [],
    ownerToolNames: ["write_note"],
    requiredExtensionsRegistered: true,
    subagentsSessionId: sessionId,
  };
}

const boot = piFrames("messages/startup");
export function openPiSession(
  opts: PiRpcSpawnOptions,
  dir: string,
  model: { provider: string; id: string },
  models: object[],
  commands: object[],
  levels: string[],
) {
  const saved = piSpawnArg(opts, "--session", "");
  const sessionFile = saved || join(dir, "session.jsonl");
  const sessionId = saved ? piSessionId(saved) : piSpawnArg(opts, "--session-id", "");
  if (!saved) writeSession(sessionFile, sessionId, opts.cwd!);
  const values: Record<string, object> = {
    get_state: { model, sessionFile, sessionId, thinkingLevel: "low" },
    get_available_models: { models },
    get_commands: { commands },
    get_available_thinking_levels: { levels },
  };
  const startup = new Map(
    boot.map((sample) => [
      sample.command!,
      { ...sample, data: { ...(sample.data as object), ...values[sample.command!] } },
    ]),
  );
  return { saved, sessionFile, sessionId, startup };
}

export function piRpcResponse(frame: { type: string; id: string }, data?: unknown, error?: string) {
  return {
    ...piReply(frame.type),
    command: frame.type,
    id: frame.id,
    success: error === undefined,
    data,
    ...(error !== undefined && { error }),
  };
}

export function piSessionId(file: string) {
  return (JSON.parse(readFileSync(file, "utf8").split("\n")[0]) as { id: string }).id;
}

export function writeSession(file: string, id: string, cwd: string, entries: object[] = []) {
  const records = [{ type: "session", version: 3, id, cwd }, ...entries];
  writeFileSync(file, records.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
}

// Model Node's exit-before-close ordering, including trailing stdout.
export function fakePiChild(stdout: PassThrough) {
  const child = new ChildProcess();
  const exit = (code: number, trailing?: () => void) => {
    if (child.exitCode !== null) return;
    Object.assign(child, { exitCode: code });
    child.emit("exit", code, null);
    trailing?.();
    stdout.once("end", () => child.emit("close", code, null));
    stdout.end();
  };
  return { child, exit };
}

export function createPiWireTransport(stdinOptions: WritableOptions) {
  const stdout = new PassThrough();
  const stdin = new Writable(stdinOptions);
  // Multiple frames supplied together arrive in a single stdout write.
  const emit = (...frames: object[]) =>
    stdout.write(frames.map((frame) => JSON.stringify(frame)).join("\n") + "\n");
  return { stdin, stdout, emit };
}
