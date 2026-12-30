import * as fs from "node:fs";
import * as path from "node:path";
import { PassThrough, Writable } from "node:stream";
import {
  fakePiChild,
  piPanelConnection,
  piReadyReport,
  openPiSession,
} from "../unit/helpers/pi-wire-harness";
import type { ToPi, PanelSocket } from "../../src/session/panel-socket";
import { expect, vi } from "vitest";
import { PiRpcClient, type PiRpcSpawnOptions } from "../../src/session/pi-rpc";
import type { Entry, PiFrame } from "./fixture";

// A real PiRpcClient reads LF-delimited stdout and writes to a controlled stdin.
// Only startup replies are supplied by the player; turn traffic is tape-ordered.
// This does not launch Pi or verify extension registration in a real process.
export class PiRpcPlayer {
  readonly stops: unknown[] = [];
  readonly sent: PiFrame[] = [];
  readonly connections: Array<{ restored: boolean }> = [];
  private readonly written: PiFrame[] = [];
  private readonly awaiting = new Map<string, string>();
  private readonly anchors = new Map<string, PiFrame>();
  private readonly streams: PassThrough[] = [];
  private peer?: PanelSocket;
  private stdout?: PassThrough;
  private exit?: (code: number) => void;
  private rpc?: PiRpcClient;
  private promptCount = 0;
  private input?: PiFrame;
  private snapshot?: unknown;
  panel(frame: Extract<Entry, { panel: unknown }>["panel"]) {
    if (frame.kind === "status") this.snapshot = frame.result;
    this.peer!.send(frame.kind === "status" ? { kind: "jobs_changed" } : frame);
  }
  image?: Buffer;

  constructor(
    private readonly dir: string,
    private readonly model: string,
    private readonly contextWindow: number,
    private readonly catalog: { commands?: object[]; levels?: string[]; models?: object[] } = {},
  ) {}

  get sessionFile() {
    return path.join(this.dir, "session.jsonl");
  }
  connect = (opts: PiRpcSpawnOptions): PiRpcClient => {
    const [provider, id] = this.model.split("/");
    const model = { provider, id, contextWindow: this.contextWindow };
    const { saved, sessionId, startup } = openPiSession(
      opts,
      this.dir,
      model,
      this.catalog.models ?? [model],
      this.catalog.commands ?? [],
      this.catalog.levels ?? ["low"],
    );
    if (saved) expect(saved).toBe(this.sessionFile);
    this.connections.push({ restored: Boolean(saved) });
    const peer = (this.peer = piPanelConnection(opts));
    const ready = piReadyReport(sessionId);
    peer.read<ToPi>((op) => {
      if (op.kind === "toolset")
        peer.send({
          kind: "ready",
          report: { ...ready, ownerToolNames: op.tools.map((t) => t.name) },
        });
      else if (op.kind === "call_reply") peer.resolve(op);
      else if (op.kind === "subagents" && op.method === "stop") {
        this.stops.push(op.params);
        peer.send({ kind: "reply", id: op.id, result: {} });
      } else if (op.kind === "subagents" && op.method === "status")
        peer.send({ kind: "reply", id: op.id, result: this.snapshot ?? null });
    });
    const stdout = new PassThrough();
    this.stdout = stdout;
    this.streams.push(stdout);
    const order = [...startup.keys()];
    let next = 0;
    const stdin = new Writable({
      write: (chunk: Buffer, _, done) => {
        const command = JSON.parse(chunk.toString()) as PiFrame;
        if (order[next] === command.type) {
          next++;
          this.play({ ...startup.get(command.type)!, id: command.id });
        } else {
          this.sent.push(command);
          this.written.push(command);
          if (command.type === "prompt") this.input = command;
        }
        done();
      },
    });
    const { child, exit } = fakePiChild(stdout);
    this.exit = exit;
    stdin.on("finish", () => exit(0));
    return (this.rpc = new PiRpcClient({ stdin, stdout, child }, { requestTimeoutMs: 1500 }));
  };

  failAcpIsolation(error: Extract<Entry, { acpFault: unknown }>["acpFault"]["isolationError"]) {
    const rpc = this.rpc;
    if (!rpc) throw new Error("No Pi connection to isolate");
    // Only the OS-probe outcome is injected; the RPC transport actually closes.
    vi.spyOn(rpc, "isolateAcp").mockImplementationOnce(async () => {
      await rpc.shutdown();
      throw new Error(error);
    });
  }

  private persistPrompt(command: PiFrame): void {
    const parentId = this.promptCount ? `entry-${this.promptCount}` : null;
    const entry = {
      type: "message",
      id: `entry-${++this.promptCount}`,
      parentId,
      message: { role: "user", content: String(command.message) },
    };
    fs.appendFileSync(this.sessionFile, JSON.stringify(entry) + "\n");
  }

  async expect(expected: PiFrame): Promise<void> {
    await expect
      .poll(() => this.written.length, {
        timeout: 1000,
        interval: 5,
        message: `waiting for Pi ${expected.type} ${typeof expected.message === "string" ? expected.message : ""}`,
      })
      .toBeGreaterThan(0);
    const { id, ...frame } = this.written.shift()!;
    if (frame.type === "extension_ui_response") frame.id = id;
    else {
      expect(typeof id).toBe("string");
      expect(this.awaiting.has(frame.type)).toBe(false);
      this.awaiting.set(frame.type, id as string);
    }
    if (frame.images && this.image) {
      const images = frame.images as Array<{ type?: string; mimeType?: string; data?: string }>;
      expect(images).toHaveLength(1);
      expect(images.map(({ type, mimeType }) => ({ type, mimeType }))).toEqual([
        { type: "image", mimeType: "image/png" },
      ]);
      expect(
        images[0].data === this.image.toString("base64"),
        "Pi sends the exact seeded image bytes",
      ).toBe(true);
      frame.images = [{ type: "image", mimeType: "image/png", data: "generated-png" }];
    }
    expect(frame).toEqual(expected);
  }

  play(frame: PiFrame): void {
    if (frame.type === "response" && frame.id === undefined) {
      const command = String(frame.command);
      const id = this.awaiting.get(command);
      expect(id, `request before response to ${command}`).toBeDefined();
      this.awaiting.delete(command);
      frame = { success: true, ...frame, id };
    }
    if (
      this.input &&
      frame.type === "message_end" &&
      (frame.message as { role?: string })?.role === "user"
    ) {
      this.persistPrompt(this.input);
      this.input = undefined;
    }
    if (frame.type === "tool_execution_start") this.anchors.set(String(frame.toolCallId), frame);
    if (frame.type === "tool_execution_end") this.anchors.delete(String(frame.toolCallId));
    this.stdout!.write(JSON.stringify(frame) + "\n");
  }

  async panelCall(callId: string) {
    const call = this.anchors.get(callId);
    expect(call, "open Pi tool call before Panel RPC dispatch").toBeDefined();
    const { text, isError } = (await this.peer!.request({
      kind: "call",
      name: call!.toolName,
      params: call!.args,
      callId,
    })) as { text: string; isError: boolean };
    expect(isError, `Panel tool ${JSON.stringify(call!.toolName)} failed`).toBe(false);
    return { text, isError, toolName: call!.toolName };
  }

  // Archived project excerpts have only tool anchors and use the current handler output.
  async projectCall(callId: string): Promise<void> {
    const { text, isError, toolName } = await this.panelCall(callId);
    this.play({
      type: "tool_execution_end",
      toolName,
      toolCallId: callId,
      result: { content: [{ type: "text", text }] },
      isError,
    });
  }

  crash(): void {
    this.finishWrites();
    this.awaiting.clear(); // a process can die with a request outstanding
    this.anchors.clear();
    this.exit!(1);
  }

  private finishWrites(): void {
    expect(
      this.written.map((m) => m.type),
      "unrecorded Pi writes",
    ).toEqual([]);
  }

  finish(): void {
    this.finishWrites();
    expect([...this.awaiting.keys()], "unanswered Pi requests").toEqual([]);
  }

  close(): void {
    this.peer?.close();
    for (const stream of this.streams) stream.destroy();
  }
}
