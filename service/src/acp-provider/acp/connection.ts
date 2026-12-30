import {
  client,
  methods,
  PROTOCOL_VERSION,
  type ClientConnection,
  RequestError,
  type InitializeResponse,
  type PromptRequest,
  type PromptResponse,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionNotification,
} from "@agentclientprotocol/sdk/unstable";

import { PACKAGE_VERSION } from "../primitives/constants";
import { loadConfig } from "../primitives/config";
import { boundedNdjsonStream } from "./bounded-stream";
import {
  abortError,
  AntigravityAcpError,
  AcpOperationTimeoutError,
  redact,
} from "../primitives/errors";
import { AntigravityProcess, type AntigravityProcessOptions } from "./process";
import { PromptWatchdog } from "./prompt-watchdog";
import { AcpDiagnostics, type AcpOperation, type BindingSetup } from "./diagnostics";
import { quotaExhaustion, ResourceExhaustionTracker } from "./quota";
import {
  decodeSessionState,
  findSessionSelector,
  sessionModelSelection,
  type AcpNewSessionResponse,
  type SessionSelectorCategory,
  type SessionState,
} from "./session-state";

export interface AntigravityConnectionHandlers {
  onUpdate?: (notification: SessionNotification) => void | Promise<void>;
  onPermission?: (request: RequestPermissionRequest) => Promise<RequestPermissionResponse>;
}

export interface AntigravityConnectionOptions extends AntigravityProcessOptions {
  handlers?: AntigravityConnectionHandlers;
  bindingSetup?: BindingSetup;
  /** Fresh checkpoint sessions do not need native tools or a bridge. */
  checkpoint?: boolean;
}

export class AntigravityAcpConnection {
  readonly process: AntigravityProcess;
  readonly initialized: Promise<InitializeResponse>;
  private readonly connection: ClientConnection;
  private readonly sessionToolMetadata: {
    antigravity: { enabledTools?: string[]; disabledTools: string[] };
  };
  private readonly diagnostics: AcpDiagnostics;
  private readonly operationTimeoutMs = 120_000;
  private readonly watchdogs = new Map<string, PromptWatchdog>();
  private readonly exhaustion = new Map<string, ResourceExhaustionTracker>();
  private readonly protocolFailure: Promise<never>;
  private readonly processFailure: Promise<never>;
  private readonly sessions = new Map<string, SessionState>();
  private readonly observedContextSizes = new Map<string, number>();
  private readonly handlers: AntigravityConnectionHandlers;
  private closePromise?: Promise<void>;

  constructor({ bindingSetup, ...options }: AntigravityConnectionOptions) {
    this.handlers = options.handlers ?? {};
    const { nativeWorkflows, enabledTools, disabledTools } = loadConfig();
    const disabled = new Set(disabledTools);
    // Suppress the built-in workflow skill unless opted in; a user deny always wins.
    if (!nativeWorkflows) disabled.add("run_workflow");
    this.sessionToolMetadata = {
      antigravity: {
        ...(options.checkpoint
          ? { enabledTools: [] }
          : enabledTools === undefined
            ? {}
            : { enabledTools: enabledTools.filter((name) => !disabled.has(name)) }),
        disabledTools: [...disabled],
      },
    };
    this.diagnostics = new AcpDiagnostics(undefined, undefined, bindingSetup);
    try {
      this.process = new AntigravityProcess({
        ...options,
        // The one-shot hook enforces the same denies without reopening the Pi profile.
        env: {
          ...options.env,
          YAAT_ACP_DISABLED_TOOLS: JSON.stringify(
            this.sessionToolMetadata.antigravity.disabledTools,
          ),
        },
      });
    } catch (error) {
      this.diagnostics.finishBinding("error");
      this.diagnostics.close();
      throw error;
    }
    this.diagnostics.spawn();
    this.process.onStderrLine((line) => {
      this.diagnostics.stderr(line);
      for (const tracker of this.exhaustion.values()) tracker.noteStderrLine(line);
    });
    let rejectProtocolFailure!: (error: Error) => void;
    this.protocolFailure = new Promise<never>((_resolve, reject) => {
      rejectProtocolFailure = reject;
    });
    // Keep the rejection observed even if output fails while no request is
    // active. Individual operations still race against the original promise.
    void this.protocolFailure.catch(() => undefined);
    this.processFailure = this.process.exited.then(({ code, signal, stderrTail }) => {
      this.diagnostics.exit(code, signal);
      const status = signal ? `signal ${signal}` : `code ${String(code)}`;
      const detail = stderrTail.trim() ? `: ${stderrTail.trim()}` : "";
      throw new AntigravityAcpError(
        "process_exit",
        `Antigravity ACP process exited with ${status}${detail}`,
      );
    });
    // Process exit is expected during close; observe it here while active
    // operations race against the original rejecting promise below.
    void this.processFailure.catch(() => undefined);
    const stream = boundedNdjsonStream(this.process.output, this.process.input, {
      onCompatibilityNoise: () => this.process.recordCompatibilityNoise(),
      onProtocolError: (error) => {
        rejectProtocolFailure(error);
        void this.close().catch(() => undefined);
      },
      closeOnProtocolError: true,
    });
    // Antigravity uses ACP v1 unstable fields such as prompt usage and session
    // fork (resume is stable). Opt into the full v1 surface, not the experimental
    // v2 protocol.
    this.connection = client({ name: "pi-antigravity-acp-provider" })
      .onRequest(methods.client.session.requestPermission, async ({ params: request }) => {
        this.exhaustion.get(request.sessionId)?.noteProgress();
        const release = this.watchdogs.get(request.sessionId)?.beginPermission();
        try {
          return (
            (await this.handlers.onPermission?.(request)) ?? {
              outcome: { outcome: "cancelled" },
            }
          );
        } finally {
          release?.();
        }
      })
      .onRequest(methods.client.elicitation.create, () =>
        Promise.resolve({ action: "cancel" as const }),
      )
      .onNotification(methods.client.session.update, async ({ params: notification }) => {
        this.watchdogs.get(notification.sessionId)?.noteUpdate(notification);
        this.exhaustion.get(notification.sessionId)?.noteProgress();
        if (notification.update.sessionUpdate === "config_option_update") {
          this.updateSessionState(notification.sessionId, notification.update);
        } else if (notification.update.sessionUpdate === "current_mode_update") {
          const { currentModeId } = notification.update;
          const state = this.getSessionState(notification.sessionId);
          const selector = findSessionSelector(state, "mode");
          this.sessions.set(notification.sessionId, {
            ...state,
            ...(state.modes ? { modes: { ...state.modes, currentModeId } } : {}),
            ...(selector && state.configOptions
              ? {
                  configOptions: state.configOptions.map((option) =>
                    option === selector ? { ...selector, currentValue: currentModeId } : option,
                  ),
                }
              : {}),
          });
        } else if (notification.update.sessionUpdate === "usage_update") {
          const size = notification.update.size;
          if (typeof size === "number" && Number.isFinite(size) && size > 0) {
            this.observedContextSizes.set(notification.sessionId, size);
          }
        }
        await this.handlers.onUpdate?.(notification);
      })
      .connect(stream);
    this.initialized = this.withDeadline(
      this.connection.agent.request(methods.agent.initialize, {
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
        clientInfo: {
          name: "pi-antigravity-acp-provider",
          title: "Pi Antigravity ACP Provider",
          version: PACKAGE_VERSION,
        },
      }),
      30_000,
      "initialize",
    ).then((response) => {
      this.diagnostics.identity(response.agentInfo);
      return response;
    });
    // Initialization can outlive a cancelled catalog refresh.
    void this.initialized.catch(() => undefined);
  }

  async initialize(signal?: AbortSignal): Promise<InitializeResponse> {
    const response = await this.withAbort(this.initialized, signal);
    if (response.protocolVersion !== PROTOCOL_VERSION) {
      await this.close();
      throw new AntigravityAcpError(
        "protocol",
        `Unsupported ACP protocol version ${String(response.protocolVersion)}`,
      );
    }
    return response;
  }

  async newSession(cwd: string, signal?: AbortSignal): Promise<AcpNewSessionResponse> {
    await this.initialize();
    const response = await this.withAbort(
      this.withDeadline(
        this.connection.agent.request(methods.agent.session.new, {
          cwd,
          mcpServers: [],
          _meta: this.sessionToolMetadata,
        }),
        this.operationTimeoutMs,
        "session/new",
      ),
      signal,
    );
    return this.registerSession(response);
  }

  async forkSession(sessionId: string, messageId: string, cwd: string, signal?: AbortSignal) {
    const response = await this.withAbort(
      this.withDeadline(
        this.connection.agent.request(methods.agent.session.fork, {
          sessionId,
          cwd,
          mcpServers: [],
          // agy silently ignores the dotted key and forks the head instead.
          _meta: { ...this.sessionToolMetadata, jetbrains: { air: { fork: { messageId } } } },
        }),
        this.operationTimeoutMs,
        "session/fork",
      ),
      signal,
    );
    if (response?.sessionId === sessionId)
      throw new AntigravityAcpError("protocol", "ACP fork returned the parent session");
    return this.registerSession(response);
  }

  private registerSession(response: AcpNewSessionResponse): AcpNewSessionResponse {
    if (typeof response?.sessionId !== "string" || !response.sessionId) {
      throw new AntigravityAcpError("protocol", "Invalid ACP new-session response");
    }
    const session = {
      ...this.sessions.get(response.sessionId),
      ...response,
      ...decodeSessionState(response),
    };
    this.sessions.set(session.sessionId, session);
    return session;
  }

  async loadSession(sessionId: string, cwd: string, signal?: AbortSignal): Promise<SessionState> {
    await this.initialize();
    const response = await this.withAbort(
      this.withDeadline(
        this.connection.agent.request(methods.agent.session.load, {
          sessionId,
          cwd,
          mcpServers: [],
          _meta: this.sessionToolMetadata,
        }),
        this.operationTimeoutMs,
        "session/load",
      ),
      signal,
    );
    if (response && "sessionId" in response && response.sessionId !== sessionId)
      throw new AntigravityAcpError("protocol", "Antigravity restored a different session");
    return this.updateSessionState(sessionId, response);
  }

  async resumeSession(sessionId: string, cwd: string, signal?: AbortSignal): Promise<SessionState> {
    await this.initialize();
    const response = await this.withAbort(
      this.withDeadline(
        this.connection.agent.request(methods.agent.session.resume, {
          sessionId,
          cwd,
          mcpServers: [],
          _meta: this.sessionToolMetadata,
        }),
        this.operationTimeoutMs,
        "session/resume",
      ),
      signal,
    );
    if (response && "sessionId" in response && response.sessionId !== sessionId)
      throw new AntigravityAcpError("protocol", "Antigravity restored a different session");
    return this.updateSessionState(sessionId, response);
  }

  async setModel(sessionId: string, modelId: string, signal?: AbortSignal): Promise<void> {
    await this.initialize(signal);
    const state = this.getSessionState(sessionId);
    const { base, effort } = sessionModelSelection(state, modelId);
    if (findSessionSelector(state, "model")?.currentValue !== base)
      await this.setSelector(sessionId, "model", base, signal);
    if (effort === undefined) return;
    if (!(await this.setSelector(sessionId, "thought_level", effort, signal)))
      throw new AntigravityAcpError(
        "protocol",
        "Antigravity did not advertise a thought_level selector",
      );
    if (findSessionSelector(this.getSessionState(sessionId), "model")?.currentValue !== base)
      throw new AntigravityAcpError(
        "protocol",
        "Antigravity changed the model during thought_level selection",
      );
  }

  async setMode(sessionId: string, modeId: string, signal?: AbortSignal): Promise<void> {
    await this.initialize(signal);
    if (await this.setSelector(sessionId, "mode", modeId, signal)) return;
    const previousModes = this.getSessionState(sessionId).modes;
    await this.withAbort(
      this.withDeadline(
        this.connection.agent.request(methods.agent.session.setMode, { sessionId, modeId }),
        this.operationTimeoutMs,
        "session/set_mode",
      ),
      signal,
    );
    const state = this.getSessionState(sessionId);
    if (previousModes && state.modes === previousModes) {
      this.sessions.set(sessionId, {
        ...state,
        modes: { ...previousModes, currentModeId: modeId },
      });
    }
  }

  getSessionState(sessionId: string): SessionState {
    return this.sessions.get(sessionId) ?? {};
  }

  getObservedContextSize(sessionId: string): number | undefined {
    return this.observedContextSizes.get(sessionId);
  }

  /** A parked Pi tool gets the bounded work-inactivity window, not an absolute deadline. */
  holdPromptWatchdog(sessionId: string): () => void {
    return this.watchdogs.get(sessionId)?.hold() ?? (() => undefined);
  }

  async prompt(
    request: PromptRequest,
    signal?: AbortSignal,
    onRetryStatus?: (status: string | undefined) => void,
  ): Promise<PromptResponse> {
    if (signal?.aborted) throw abortError();
    const pending = this.withProgressWatchdog(request, onRetryStatus);
    if (!signal) return pending;

    return new Promise<PromptResponse>((resolve, reject) => {
      let settled = false;
      let aborting = false;
      let cancelTimer: ReturnType<typeof setTimeout> | undefined;
      const finish = (callback: () => void) => {
        if (settled) return;
        settled = true;
        if (cancelTimer) clearTimeout(cancelTimer);
        signal.removeEventListener("abort", onAbort);
        callback();
      };
      const onAbort = () => {
        if (aborting) return;
        aborting = true;
        void this.cancel(request.sessionId).catch(() => undefined);
        cancelTimer = setTimeout(() => {
          void this.close().finally(() => finish(() => reject(abortError())));
        }, 1_500);
        cancelTimer.unref?.();
      };
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) onAbort();
      pending.then(
        (value) => {
          if (aborting) finish(() => reject(abortError()));
          else finish(() => resolve(value));
        },
        (error: unknown) =>
          finish(() =>
            reject(
              aborting ? abortError() : error instanceof Error ? error : new Error(String(error)),
            ),
          ),
      );
    });
  }

  async cancel(sessionId: string): Promise<void> {
    this.diagnostics.cancel();
    await this.connection.agent.notify(methods.agent.session.cancel, { sessionId });
  }

  get closed(): boolean {
    return this.closePromise !== undefined || this.connection.signal.aborted || !this.process.alive;
  }

  bindingReady(): void {
    this.diagnostics.finishBinding("ok");
  }

  get diagnosticsPath(): string | undefined {
    return this.diagnostics.filePath;
  }

  async close(): Promise<void> {
    this.diagnostics.finishBinding("error");
    (this.connection as ClientConnection | undefined)?.close();
    this.closePromise ??= this.process.close().finally(() => this.diagnostics.close());
    await this.closePromise;
  }

  private updateSessionState(sessionId: string, response: unknown): SessionState {
    const state = { ...this.sessions.get(sessionId), ...decodeSessionState(response) };
    this.sessions.set(sessionId, state);
    return state;
  }

  private async setSelector(
    sessionId: string,
    category: SessionSelectorCategory,
    value: string,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const selector = findSessionSelector(this.sessions.get(sessionId) ?? {}, category);
    if (!selector) return false;
    const response = await this.withAbort(
      this.withDeadline(
        this.connection.agent.request(methods.agent.session.setConfigOption, {
          sessionId,
          configId: selector.id,
          value,
        }),
        this.operationTimeoutMs,
        "session/set_config_option",
      ),
      signal,
    );
    const state = this.updateSessionState(sessionId, response);
    if (findSessionSelector(state, category)?.currentValue !== value)
      throw new AntigravityAcpError(
        "protocol",
        `Antigravity did not confirm the requested ${category} selection`,
      );
    return true;
  }

  private async withAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
    void promise.catch(() => undefined);
    if (!signal) return promise;
    if (signal.aborted) {
      await this.close();
      throw abortError();
    }
    return new Promise<T>((resolve, reject) => {
      const abort = () => {
        void this.close();
        reject(abortError());
      };
      signal.addEventListener("abort", abort, { once: true });
      promise.then(
        (value) => {
          signal.removeEventListener("abort", abort);
          resolve(value);
        },
        (error: unknown) => {
          signal.removeEventListener("abort", abort);
          reject(classifyError(error));
        },
      );
    });
  }

  private async withProgressWatchdog(
    request: PromptRequest,
    onRetryStatus?: (status: string | undefined) => void,
  ): Promise<PromptResponse> {
    if (this.watchdogs.has(request.sessionId)) {
      throw new AntigravityAcpError(
        "invalid_input",
        "An ACP prompt is already running for this session",
      );
    }
    let rejectStall!: (error: Error) => void;
    const stalled = new Promise<never>((_resolve, reject) => {
      rejectStall = reject;
    });
    const watchdog = new PromptWatchdog(10 * 60_000, 60 * 60_000, (busy, ms) => {
      const detail = this.process.stderrTail.trim() ? `: ${this.process.stderrTail.trim()}` : "";
      rejectStall(
        new AntigravityAcpError(
          "timeout",
          `Antigravity ACP session/prompt timed out: no ${busy ? "tool/permission " : ""}progress for ${ms}ms${detail}`,
        ),
      );
      void this.close().catch(() => undefined);
    });
    // agy retries a 429 without updating or answering; fail the prompt before the idle watchdog.
    const exhaustion = new ResourceExhaustionTracker((message, hard) => {
      const nextRetryMs = exhaustion.nextRetryDelayMs;
      rejectStall(
        new AntigravityAcpError("quota", message, {
          details: {
            reason: hard ? "account_exhausted" : "rate_limited",
            retries: exhaustion.retryCount,
            ...(nextRetryMs === undefined ? {} : { nextRetryMs: Math.round(nextRetryMs) }),
          },
        }),
      );
      void this.close().catch(() => undefined);
    }, onRetryStatus);
    this.watchdogs.set(request.sessionId, watchdog);
    this.exhaustion.set(request.sessionId, exhaustion);
    watchdog.arm();
    try {
      return await this.diagnostics.operation("session/prompt", () =>
        Promise.race([
          this.connection.agent
            .request(methods.agent.session.prompt, request)
            .catch((error: unknown) => {
              throw classifyError(error);
            }),
          this.protocolFailure,
          this.processFailure,
          stalled,
        ]),
      );
    } finally {
      watchdog.dispose();
      exhaustion.dispose();
      this.watchdogs.delete(request.sessionId);
      this.exhaustion.delete(request.sessionId);
    }
  }

  private async withDeadline<T>(
    promise: Promise<T>,
    timeoutMs: number,
    phase: AcpOperation,
  ): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await this.diagnostics.operation(phase, () =>
        Promise.race([
          promise.catch((error: unknown) => {
            throw classifyError(error);
          }),
          this.protocolFailure,
          this.processFailure,
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => {
              void this.close();
              reject(new AcpOperationTimeoutError(phase, timeoutMs, this.process.stderrTail));
            }, timeoutMs);
            timer.unref?.();
          }),
        ]),
      );
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}

function classifyError(error: unknown): Error {
  if (error instanceof AntigravityAcpError) return error;
  const structured =
    error instanceof RequestError
      ? error
      : error &&
          typeof error === "object" &&
          typeof (error as { code?: unknown }).code === "number" &&
          typeof (error as { message?: unknown }).message === "string"
        ? (error as { code: number; message: string; data?: unknown })
        : undefined;
  if (structured) {
    const detail = structuredErrorDetail(structured.data);
    const message = detail ? `${structured.message}: ${detail}` : structured.message;
    if (structured.code === -32000) {
      // agy returns the same code for invalid grants and unreachable OAuth.
      // Pi scans errorMessage for retry hints, so keep server prose in diagnostics.
      return new AntigravityAcpError(
        "auth",
        "Antigravity could not verify authentication. Check the network or run agy login.",
        { cause: error, details: { rpcCode: structured.code, summary: redact(message) } },
      );
    }
    if (structured.code !== -32002 && quotaExhaustion(message)) {
      // "quota exceeded" makes Pi's isRetryableAssistantError return false even when 429 appears in the detail.
      return new AntigravityAcpError("quota", `Antigravity quota exceeded: ${redact(message)}`, {
        cause: error,
        details: { reason: "account_exhausted", rpcCode: structured.code },
      });
    }
    return new AntigravityAcpError(
      "protocol",
      `Antigravity ACP error ${structured.code}: ${message}`,
      {
        cause: error,
      },
    );
  }
  return error instanceof Error ? error : new Error(String(error));
}

function structuredErrorDetail(data: unknown): string | undefined {
  if (!data || typeof data !== "object") return undefined;
  const detail = (data as { details?: unknown }).details;
  return typeof detail === "string" && detail.trim() ? redact(detail.trim()) : undefined;
}
