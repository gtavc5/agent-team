import { codexBinary } from "../config/codex-binary";
import { spawn, type ChildProcessWithoutNullStreams } from "child_process";
import { StringDecoder } from "node:string_decoder";
import { parseJson } from "./lf-json";
import { retireOnEof } from "./retire";
import { explainSpawnError } from "./spawn-error";

// `codex app-server`: JSON-RPC 2.0 without the "jsonrpc" field, one message
// per line over stdio. The protocol is experimental and moves with the
// binary, so the binary is the pinned @openai/codex package's own, never
// a codex on PATH. Types below are the fields the session reads, checked
// against `codex app-server generate-ts --experimental` and the recordings
// in tests/snap/codex.

export interface RpcError {
  code?: number;
  message: string;
}

export interface RpcMessage {
  id?: number | string;
  method?: string;
  params?: unknown;
  emittedAtMs?: number;
  result?: unknown;
  error?: RpcError;
}

export class RpcRequestError extends Error {
  constructor(
    readonly method: string,
    readonly error: RpcError,
  ) {
    super(error.message);
  }
}

// The two ends of a connection: what the session writes and what it reads.
// The real one is the child process; the snap tests play a recording.
export interface Transport {
  write(msg: RpcMessage): void;
  onMessage(cb: (msg: RpcMessage) => void): void;
  // The server is gone (exit code or signal, or why it never started).
  onClose(cb: (reason: string) => void): void;
  close(): void;
  retireProcess?(): Promise<void>;
  readonly stdinEnded?: boolean;
  readonly exited?: Promise<void>;
  // The process, where it is one (agy runs each command as a child of it).
  readonly pid?: number;
}

export function readAppServerMessages(
  stdout: NodeJS.ReadableStream,
  deliver: (msg: RpcMessage) => void,
): void {
  // Unlike Pi, Codex accepts a final unterminated row and recovers after malformed rows.
  const utf8 = new StringDecoder("utf8");
  let partial = "";
  const dispatch = (line: string) => {
    const message = parseJson<RpcMessage>(line);
    if (message && typeof message === "object") deliver(message);
  };
  stdout.on("data", (chunk: Buffer) => {
    const text = utf8.write(chunk);
    let start = 0;
    for (let lf = text.indexOf("\n"); lf !== -1; lf = text.indexOf("\n", start)) {
      dispatch(partial + text.slice(start, lf));
      partial = "";
      start = lf + 1;
    }
    partial += text.slice(start);
  });
  stdout.once("end", () => {
    partial += utf8.end();
    if (partial) dispatch(partial);
  });
}

export function spawnAppServer(opts: {
  cwd: string;
  args?: string[];
  env?: NodeJS.ProcessEnv;
}): Transport {
  // A test that forgot its stand-in would start a session on the user's
  // account.
  if (process.env.VITEST) throw new Error("a test reached the real codex app-server");
  let child: ChildProcessWithoutNullStreams;
  try {
    child = spawn(codexBinary(), ["app-server", ...(opts.args ?? [])], {
      cwd: opts.cwd,
      env: opts.env ?? process.env,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
  } catch (error) {
    throw explainSpawnError(error, opts.cwd);
  }
  const listeners: Array<(m: RpcMessage) => void> = [];
  const closers: Array<(reason: string) => void> = [];
  let closed = false;
  let stderr = "";
  const close = (reason: string) => {
    if (closed) return;
    closed = true;
    for (const cb of closers) cb(reason);
  };
  child.stderr.on("data", (d: Buffer) => {
    stderr = (stderr + d.toString()).slice(-2000);
  });
  readAppServerMessages(child.stdout, (msg) => {
    for (const cb of listeners) cb(msg);
  });
  child.on("error", (e) => close(explainSpawnError(e, opts.cwd).message));
  // "close", not "exit": the lines still in the pipe (a turn/completed
  // written just before a crash) come first.
  child.on("close", (code, signal) => {
    const tail = stderr.trim().split("\n").at(-1);
    close(`codex app-server exited (${code ?? signal})${tail ? `: ${tail}` : ""}`);
  });
  child.stdin.on("error", () => {});
  const exited = new Promise<void>((resolve) => child.once("close", () => resolve()));
  return {
    exited,
    write: (msg) => {
      if (!closed) child.stdin.write(JSON.stringify(msg) + "\n");
    },
    onMessage: (cb) => listeners.push(cb),
    onClose: (cb) => closers.push(cb),
    retireProcess: () => {
      if (closed || child.stdin.writableEnded) throw new Error("Codex retirement unavailable");
      return retireOnEof(child, child.stdin);
    },
    get stdinEnded() {
      return child.stdin.writableEnded;
    },
    close: () => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    },
  };
}

// Requests by id over a transport; notifications and the server's own
// requests go to the handlers. A request still open when the server goes
// away fails with the reason.
export class AppServerClient {
  private nextId = 0;
  private pending = new Map<
    number,
    {
      method: string;
      resolve(v: unknown): void;
      reject(e: Error): void;
      onResponse?: (response: RpcMessage) => void;
    }
  >();
  closed: string | null = null;

  constructor(
    private transport: Transport,
    handlers: {
      notification(method: string, params: Record<string, unknown>, emittedAtMs?: number): void;
      request(method: string, params: Record<string, unknown>): Promise<unknown>;
      close(reason: string): void;
    },
  ) {
    transport.onMessage((msg) => {
      if (msg.method) {
        const params = (msg.params ?? {}) as Record<string, unknown>;
        const id = msg.id;
        if (id == null) {
          handlers.notification(msg.method, params, msg.emittedAtMs);
        } else {
          handlers.request(msg.method, params).then(
            (result) => transport.write({ id, result }),
            (e: unknown) =>
              transport.write({
                id,
                error: { code: -32603, message: e instanceof Error ? e.message : String(e) },
              }),
          );
        }
      } else if (typeof msg.id === "number") {
        const p = this.pending.get(msg.id);
        if (!p) return;
        this.pending.delete(msg.id);
        // The caller may need to record explicit denial before a later notification.
        p.onResponse?.(msg);
        if (msg.error) p.reject(new RpcRequestError(p.method, msg.error));
        else p.resolve(msg.result);
      }
    });
    transport.onClose((reason) => {
      this.closed = reason;
      for (const p of this.pending.values()) p.reject(new Error(reason));
      this.pending.clear();
      handlers.close(reason);
    });
  }

  request<T>(
    method: string,
    params: unknown,
    onResponse?: (response: RpcMessage) => void,
  ): Promise<T> {
    if (this.closed) return Promise.reject(new Error(this.closed));
    const id = ++this.nextId;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { method, resolve, reject, onResponse });
      try {
        this.transport.write({ id, method, params });
      } catch (error) {
        this.pending.delete(id);
        throw error;
      }
    });
  }

  notify(method: string, params?: unknown): void {
    this.transport.write({ method, ...(params !== undefined && { params }) });
  }

  // Connect: the handshake every connection starts with.
  async initialize(): Promise<void> {
    await this.request("initialize", {
      clientInfo: { name: "agent-team", version: "0" },
      // Client-defined tools (thread/start dynamicTools) are experimental.
      capabilities: { experimentalApi: true, requestAttestation: false },
    });
    this.notify("initialized");
  }

  get exited(): Promise<void> | undefined {
    return this.transport.exited;
  }

  get hasPendingRequests(): boolean {
    return this.pending.size > 0;
  }

  get stdinEnded(): boolean {
    return this.transport.stdinEnded === true;
  }

  retireProcess(): Promise<void> {
    if (!this.transport.retireProcess) throw new Error("Codex retirement unavailable");
    return this.transport.retireProcess();
  }

  close(): void {
    this.transport.close();
  }
}

// --- protocol (the subset we read) ------------------------------------------

export interface UserInput {
  type: "text";
  text: string;
  text_elements: never[];
}

export interface CodexThread {
  path?: string | null;
  id: string;
}

export interface CodexTurn {
  id: string;
  status: "completed" | "interrupted" | "failed" | "inProgress";
  error: TurnError | null;
}

export type CodexErrorInfo = string | Record<string, unknown>;

export interface TurnError {
  message: string;
  codexErrorInfo: CodexErrorInfo | null;
  additionalDetails: string | null;
}

export interface RateLimitWindow {
  usedPercent: number;
  windowDurationMins: number | null;
  resetsAt: number | null;
}

export interface RateLimitSnapshot {
  limitId: string | null;
  primary: RateLimitWindow | null;
  secondary: RateLimitWindow | null;
  planType: string | null;
}

export type CodexAccount =
  | { type: "apiKey" }
  | { type: "chatgpt"; email: string | null; planType: string }
  | { type: "amazonBedrock"; usesCodexManagedCredentials: boolean }
  | { type: "gcp" };

export interface GetAccountResponse {
  account: CodexAccount | null;
  requiresOpenaiAuth: boolean;
}

export interface TokenUsageBreakdown {
  totalTokens: number;
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteInputTokens: number;
  outputTokens: number;
  reasoningOutputTokens: number;
}

export interface ThreadTokenUsage {
  total: TokenUsageBreakdown;
  last: TokenUsageBreakdown;
  modelContextWindow: number | null;
}

export interface DynamicToolCallParams {
  threadId: string;
  turnId: string;
  callId: string;
  namespace: string | null;
  tool: string;
  arguments: unknown;
}

export interface DynamicToolCallResponse {
  contentItems: Array<{ type: "inputText"; text: string }>;
  success: boolean;
}

export interface ImageGenerationFailure {
  type: "usageLimitExceeded";
  limitId: string;
  resetsAt: number | null;
}

export interface ImageGenerationInputImage {
  path: string;
  sha256: string;
}

export type CollabAgentToolCallStatus = "inProgress" | "completed" | "failed" | "interrupted";

export interface CollabAgentState {
  status: string;
  message: string | null;
}

export type ThreadItem = { id: string } & (
  | { type: "userMessage"; clientId: string | null; content: unknown[] }
  | { type: "agentMessage"; text: string }
  | { type: "reasoning"; summary: string[]; content: string[] }
  | {
      type: "commandExecution";
      command: string;
      commandActions: Array<{ type: string; command: string }>;
      status: "inProgress" | "completed" | "failed" | "declined";
      aggregatedOutput: string | null;
      exitCode: number | null;
      durationMs: number | null;
    }
  | {
      type: "fileChange";
      changes: Array<{ path: string; kind: { type: "add" | "delete" | "update" }; diff: string }>;
      status: "inProgress" | "completed" | "failed" | "declined";
    }
  | {
      type: "mcpToolCall";
      server: string;
      tool: string;
      arguments: unknown;
      result: { content: unknown[]; structuredContent: unknown } | null;
      error: { message: string } | null;
      durationMs: number | null;
    }
  | {
      type: "dynamicToolCall";
      namespace: string | null;
      tool: string;
      arguments: unknown;
      status: "inProgress" | "completed" | "failed";
      contentItems: Array<{ type: string; text?: string }> | null;
      success: boolean | null;
      durationMs: number | null;
    }
  | {
      type: "collabAgentToolCall";
      tool: string;
      status: CollabAgentToolCallStatus;
      receiverThreadIds: string[];
      prompt: string | null;
      agentsStates?: Record<string, CollabAgentState | undefined>;
    }
  | {
      type: "subAgentActivity";
      kind: "started" | "interacted" | "interrupted" | "completed";
      agentThreadId: string;
      agentPath: string;
      model?: string | null;
      reasoningEffort?: string | null;
    }
  | { type: "webSearch"; query: string }
  | { type: "imageView"; path: string }
  | {
      type: "imageGeneration";
      status: string;
      revisedPrompt: string | null;
      transparentBackground?: boolean;
      failure: ImageGenerationFailure | null;
      savedPath?: string;
      inputImages?: ImageGenerationInputImage[];
      generationId: string | null;
      fileId?: string;
      result?: string;
    }
  | { type: "sleep"; durationMs: number }
  | { type: "plan"; text: string }
  | { type: "contextCompaction" }
);
