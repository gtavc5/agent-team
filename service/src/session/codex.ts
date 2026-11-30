import { lifecycleWriter } from "../usage/lifecycle";
import { estimatedContext } from "../../../shared/context-usage";
import { createHash } from "node:crypto";
import { EventEmitter } from "events";
import * as os from "os";
import { z } from "zod";
import { isTokenCount, type UsageRecorder } from "./usage-observation";
import {
  type CodexRecoveryProof,
  ContextUsage,
  RunState,
  StreamEvent,
  UsageStats,
  SessionConfig,
  SessionState,
  PromptEnvelope,
  InputTrigger,
  type NoticeLevel,
  SendHooks,
  SendReceipt,
  fenced,
  formatToolUse,
} from "./types";
import {
  AppServerClient,
  RpcRequestError,
  codexBinary,
  spawnAppServer,
  type CodexThread,
  type CodexTurn,
  type DynamicToolCallParams,
  type DynamicToolCallResponse,
  type GetAccountResponse,
  type RateLimitSnapshot,
  type RateLimitWindow,
  type ThreadItem,
  type ThreadTokenUsage,
  type Transport,
  type TurnError,
  type UserInput,
} from "./codex-rpc";
import { applyNonInteractiveGitEnv } from "./git-env";
import type { PanelToolset } from "../project/tools";
import { classifyNetworkFailure } from "../project/network-failure";
import {
  codexContextWindow,
  codexFastTier,
  codexModelId,
  defaultEffortForModel,
} from "../config/presets";

// The panel's tools reach Codex as client-defined tools of this namespace,
// declared when the thread starts (the thread keeps them across resumes;
// snap fixture codex/resume) and answered here. A subagent's thread does not
// get them (codex/tools), so nothing needs refusing to subagents.
const PANEL_NAMESPACE = "panel";

type ModelLifecycle = {
  trigger: InputTrigger | "continuation" | "subagent";
  step?: { turnId: string; id: string; itemIds: Set<string>; firstDelta: boolean };
};
type ChildLifecycle = ModelLifecycle & { turnId?: string };
type SubagentCard = { description: string; startedAt: number; lastText: string; done: boolean };

type UsageThreadModel = { model?: string; modelProvider?: string };
type OpenThreadResponse = UsageThreadModel & { thread: CodexThread };

type RecoveryAttempt = {
  outageId: string;
  inputId: string;
  textHash: string | null;
  userItemId?: string;
  acknowledgedTurnId?: string;
};

const codexRecoveryProof = z.strictObject({
  outageId: z.string().min(1),
  inputId: z.string().min(1),
  threadId: z.string().min(1),
  turnId: z.string().min(1),
  userItem: z.strictObject({ id: z.string().min(1), textHash: z.hash("sha256") }).nullable(),
});

const RECOVERY_REJECTED: SendReceipt = {
  disposition: "rejected",
  error: "Codex recovery was not sent: cannot safely continue the exact previous failed batch.",
};

function recoveryTextHash(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function matchesRecoveryUserItem(item: ThreadItem, inputId: string, textHash: string): boolean {
  if (
    item.type !== "userMessage" ||
    item.clientId !== inputId ||
    !Array.isArray(item.content) ||
    item.content.length !== 1
  )
    return false;
  const text = item.content[0] as UserInput | null;
  return (
    text?.type === "text" &&
    typeof text.text === "string" &&
    recoveryTextHash(text.text) === textHash
  );
}

// "no rollout found for thread id …" (codex 0.153): the thread is gone from
// ~/.codex/sessions.
const THREAD_GONE = /no rollout found|thread not found/i;

// "Selected model is at capacity" fails the turn at once, often after work
// was done, and passes in minutes. The prompt is in the thread by then (its
// rollout records it before the model is asked), so a retry asks to carry on
// rather than sending it again.
const CAPACITY_RETRY_DELAYS_MS = [5_000, 15_000, 30_000, 60_000, 120_000];
const CAPACITY_CONTINUE = [
  "Continue from where you left off.",
  "The previous turn was interrupted because the selected model was at capacity.",
  "Inspect the current conversation and workspace state, preserve completed work, and do not repeat commands or edits that already succeeded.",
].join(" ");

// A Codex session is one long-lived `codex app-server` (JSON-RPC over stdio,
// see codex-rpc.ts) holding one thread, started on the first message and
// resumed by thread id after a restart. A turn runs from turn/start to
// turn/completed; a message sent meanwhile is steered into it (turn/steer),
// and Stop is turn/interrupt, which leaves the process up. Frame facts are
// in the stream-debug skill; every case below has a recording in
// tests/snap/codex.
export class CodexSession extends EventEmitter {
  sessionId: string | null = null;
  usage: UsageStats = {
    input_tokens: 0,
    output_tokens: 0,
    cache_read_tokens: 0,
    cache_creation_tokens: 0,
    turns: 0,
    duration_ms: 0,
  };

  // Replaced by the tests: the connection a session opens (a recording
  // played back, an in-memory server) instead of a real app-server.
  static hooks: {
    transport?: (session: CodexSession, env: NodeJS.ProcessEnv) => Transport;
    capacityRetryDelaysMs?: number[];
  } | null = null;

  private client: AppServerClient | null = null;
  private connecting: Promise<AppServerClient> | null = null;
  // What the running process was started with; a change takes effect by
  // restarting it (the thread resumes) before the next turn.
  private launched: string | null = null;
  private panelTools: PanelToolset | null = null;

  private busy = false;
  private readonly commandsInFlight = new Set<string>();
  private panelCalls = 0;
  private readonly retiring = new Set<Promise<void>>();
  // Every turn and every abort: what an older one's requests answer later
  // is no business of the current one.
  private generation = 0;
  private turnId: string | null = null;
  // Codex announced the turn (turn/started): it can be interrupted.
  private turnStarted = false;
  private turnStartedAt = 0;
  private interruptRequested = false;
  private interruptSent = false;
  // Steers waiting for the turn's id (turn/start not answered yet).
  private turnWaiters: Array<() => void> = [];
  // The turn's error (an `error` notification); turn/completed follows.
  private turnError: TurnError | null = null;
  // The panel's turn runs on in a new one of codex's once this fires.
  private capacityRetry: NodeJS.Timeout | null = null;
  private capacityRetries = 0;
  private roomDiscussion = false;
  private compacting = false;
  private recoveryAttempt: RecoveryAttempt | null = null;
  // Only settled proof survives process replacement, and reuse still requires a history read.
  private recoveryProof: CodexRecoveryProof | null = null;
  // The turn was started with a prompt: its first userMessage item is that
  // prompt, any later one a message steered in.
  private awaitingPrompt = false;
  private steers: string[] = [];
  private textEmitted = false;
  private itemText = new Map<string, number>();
  private itemStartedAt = new Map<string, number>();
  private openTools = new Set<string>();
  private context: ContextUsage | null = null;
  private turnContext: ContextUsage | null = null;
  private rateLimits: RateLimitSnapshot | null = null;
  // Codex repeats a warning on every turn (a model without metadata): each
  // is shown once.
  private warned = new Set<string>();
  // Subagent threads by id, as cards of the turn that spawned them.
  private subagents = new Map<string, SubagentCard>();

  private readonly lifecycle: ReturnType<typeof lifecycleWriter>;
  private inputTrigger: InputTrigger = "auto";
  private rootLifecycle: ModelLifecycle = { trigger: "auto" };
  private readonly childLifecycles = new Map<string, ChildLifecycle>();
  private readonly steerTriggers = new Map<string, InputTrigger>();

  private readonly usageThreads = new Map<string, UsageThreadModel>();
  private readonly recordedUsageIds = new Set<string>();

  constructor(
    public config: SessionConfig,
    private readonly usageRecorder?: UsageRecorder,
  ) {
    super();
    this.lifecycle = lifecycleWriter(config, "codex", () => this.sessionId);
  }

  get isRunning(): boolean {
    return this.busy;
  }

  get runState(): RunState {
    return this.busy ? "working" : "idle";
  }

  get effectiveEffort(): string | null {
    return (
      this.config.effort ?? (this.config.model ? defaultEffortForModel(this.config.model) : null)
    );
  }

  get canSteer(): boolean {
    return !this.capacityRetry;
  }

  get interruptPending(): boolean {
    return this.interruptRequested;
  }

  // Effort, model and Fast are turn/start parameters: they apply from the
  // next turn without touching the process.
  setEffort(level: string): void {
    this.config.effort = level;
  }

  setFastMode(on: boolean): void {
    this.config.fast = on || undefined;
  }

  setModel(model: string, effort: string | undefined, fast: boolean): void {
    this.config.model = model;
    this.config.effort = effort;
    this.config.fast = fast || undefined;
  }

  setGoal(goal: string | null): void {
    this.config.goal = goal ?? undefined;
  }

  // Codex retains tool declarations in the thread. Refresh panel
  // instructions on start/resume, without mutating an active turn.
  setPanelTools(tools: PanelToolset | null): void {
    this.panelTools = tools;
  }

  private launchKey(): string {
    return JSON.stringify(this.config.model ? codexContextWindow(this.config.model) : null);
  }

  private env(): NodeJS.ProcessEnv {
    return applyNonInteractiveGitEnv(codexProcessEnv());
  }

  private connect(requireExistingThread = false): Promise<AppServerClient> {
    if (this.client && this.launched !== this.launchKey()) this.closeProcess();
    if (this.client && !this.client.closed && !this.connecting) {
      return Promise.resolve(this.client);
    }
    if (!this.connecting) {
      const opening = this.open(requireExistingThread);
      this.connecting = opening;
      void opening
        .finally(() => {
          if (this.connecting === opening) this.connecting = null;
        })
        .catch(() => {});
    }
    return this.connecting;
  }

  private async open(requireExistingThread: boolean): Promise<AppServerClient> {
    const key = this.launchKey();
    const env = this.env();
    const transport =
      CodexSession.hooks?.transport?.(this, env) ?? spawnAppServer({ cwd: this.config.cwd, env });
    const client: AppServerClient = new AppServerClient(transport, {
      notification: (method, params, emittedAtMs) => {
        if (client === this.client) this.onNotification(method, params, emittedAtMs);
      },
      // A process being shut down calls no panel tool any more.
      request: (method, params) =>
        client === this.client
          ? this.onRequest(method, params)
          : Promise.reject(new Error("This session's app-server is shutting down.")),
      close: (reason) => this.onClose(client, reason),
    });
    this.client = client;
    try {
      await client.initialize();
      const opened = await this.openThread(client, requireExistingThread);
      const { threadId } = opened;
      if (client !== this.client) throw new Error("The app-server was replaced while starting.");
      if (this.usageRecorder || this.lifecycle) {
        if (this.sessionId !== threadId) {
          this.usageThreads.clear();
          this.childLifecycles.clear();
        }
        this.usageThreads.set(threadId, {
          model: opened.model,
          modelProvider: opened.modelProvider,
        });
      }
      this.sessionId = threadId;
    } catch (e) {
      if (this.client === client) this.client = null;
      client.close();
      throw e;
    }
    this.launched = key;
    return client;
  }

  private threadParams(): Record<string, unknown> {
    const model = this.config.model;
    const window = model ? codexContextWindow(model) : null;
    return {
      cwd: this.config.cwd,
      ...(model && { model: codexModelId(model) }),
      sandbox: "danger-full-access",
      approvalPolicy: "never",
      serviceTier: this.serviceTier(),
      ...(window && { config: { model_context_window: window } }),
      ...(this.panelTools?.instructions && { developerInstructions: this.panelTools.instructions }),
    };
  }

  private async openThread(
    client: AppServerClient,
    requireExistingThread: boolean,
  ): Promise<UsageThreadModel & { threadId: string }> {
    const threadId = this.sessionId;
    if (threadId) {
      try {
        const res = await client.request<OpenThreadResponse>("thread/resume", {
          threadId,
          ...this.threadParams(),
          excludeTurns: true,
        });
        if (requireExistingThread && res?.thread?.id !== threadId)
          throw new Error("Could not verify the resumed Codex thread for recovery");
        return { threadId, model: res?.model, modelProvider: res?.modelProvider };
      } catch (e) {
        if (
          requireExistingThread ||
          !(e instanceof RpcRequestError) ||
          !THREAD_GONE.test(e.message)
        )
          throw e;
        this.notice(
          "warning",
          `The Codex thread could not be resumed (${e.message}); this is a fresh thread without the earlier conversation.`,
        );
      }
    }
    if (requireExistingThread) throw new Error("Missing Codex thread for recovery");
    const res = await client.request<OpenThreadResponse>("thread/start", {
      ...this.threadParams(),
      ...(this.panelTools?.tools.length && {
        dynamicTools: [this.panelNamespace(this.panelTools)],
      }),
    });
    return { threadId: res.thread.id, model: res.model, modelProvider: res.modelProvider };
  }

  private panelNamespace(tools: PanelToolset): Record<string, unknown> {
    return {
      type: "namespace",
      name: PANEL_NAMESPACE,
      description: "The agent-team panel: its projects, sessions and board.",
      tools: tools.tools.map((t) => {
        const { $schema: _, ...schema } = z.toJSONSchema(z.object(t.shape));
        return { type: "function", name: t.name, description: t.description, inputSchema: schema };
      }),
    };
  }

  private serviceTier(): string {
    const tier = this.config.fast && this.config.model ? codexFastTier(this.config.model) : null;
    // Explicit either way: the user's config.toml may name a tier of its own.
    return tier ?? "default";
  }

  private turnParams(): Record<string, unknown> {
    const model = this.config.model;
    return {
      ...(model && { model: codexModelId(model) }),
      ...(this.config.effort && { effort: this.config.effort }),
      serviceTier: this.serviceTier(),
      // gpt-6 models default to no reasoning summary at all.
      summary: "detailed",
    };
  }

  async send(input: string | PromptEnvelope, hooks?: SendHooks): Promise<SendReceipt | void> {
    if (this.busy) throw new Error("Session is busy");
    const prompt: PromptEnvelope =
      typeof input === "string" ? { text: input, inputId: "codex" } : input;
    const { text, panelContext } = prompt;
    const compact = panelContext === undefined && text.trim() === "/compact";
    // Paired manual input is a fresh human turn. Workspace supplies only
    // new panel context, so send both items as supplied without a proof gate.
    const recovery =
      panelContext === undefined &&
      prompt.trigger === "system" &&
      prompt.inputId === prompt.reportId
        ? prompt.recovery
        : undefined;
    const previous = recovery?.supersedes.length ? this.recoveryProof : null;
    let texts = panelContext === undefined ? [text] : [panelContext, text];
    if (recovery?.supersedes.length) {
      if (
        !previous ||
        previous.threadId !== this.sessionId ||
        previous.outageId !== recovery.outageId ||
        recovery.supersedes.at(-1) !== previous.inputId ||
        typeof recovery.delta !== "string" ||
        compact
      ) {
        return RECOVERY_REJECTED;
      }
      texts = recovery.delta ? [recovery.delta] : [];
    } else if (recovery?.delta !== undefined) return RECOVERY_REJECTED;
    if (!previous) this.recoveryProof = null;
    this.beginTurn(!compact && texts.length > 0);
    this.inputTrigger = prompt.trigger ?? "user";
    this.roomDiscussion = prompt.roomDiscussion === true;
    this.rootLifecycle.trigger = this.inputTrigger;
    this.compacting = compact;
    // A turn stopped and replaced meanwhile: what this one's requests do
    // later is not the new turn's.
    const generation = this.generation;
    let writeClaimed = false;
    try {
      const client = await this.connect(!!previous);
      if (generation !== this.generation)
        return { disposition: "rejected", error: "Codex dispatch cancelled" };
      if (previous) {
        const safe = await this.isLastFailedRecovery(client, previous).catch(() => false);
        if (
          !safe ||
          this.recoveryProof !== previous ||
          client !== this.client ||
          client.closed ||
          this.sessionId !== previous.threadId ||
          generation !== this.generation ||
          !this.busy ||
          this.turnId ||
          this.interruptRequested
        ) {
          if (this.recoveryProof === previous) this.recoveryProof = null;
          if (generation === this.generation && this.busy && !this.turnId) this.endTurn();
          return RECOVERY_REJECTED;
        }
        // Workspace persists this consumed proof before it allows the write.
        this.recoveryProof = null;
      }
      hooks?.onBeforeWrite?.({
        inputId: prompt.inputId,
        reportId: prompt.reportId,
        generation,
        beforeLeafId: null,
        beforeEntryCount: 0,
        startedAt: Date.now(),
      });
      writeClaimed = true;
      const threadId = this.sessionId;
      if (compact) {
        await client.request("thread/compact/start", { threadId });
      } else {
        if (recovery) {
          this.recoveryAttempt = {
            outageId: recovery.outageId,
            inputId: prompt.inputId,
            textHash: texts.length ? recoveryTextHash(texts[0]) : null,
          };
        }
        await this.startTurn(client, texts, generation, this.recoveryAttempt);
      }
    } catch (e) {
      if (previous && this.recoveryProof === previous) this.recoveryProof = null;
      if (generation === this.generation && this.busy) {
        this.failTurn(e instanceof Error ? e.message : String(e));
      }
      if (hooks) {
        // A negative RPC response is definitive. A lost response after the
        // write claim cannot tell us whether the server took the turn.
        if (!writeClaimed || e instanceof RpcRequestError)
          return { disposition: "rejected", error: e instanceof Error ? e.message : String(e) };
        throw e;
      }
    }
  }

  private async isLastFailedRecovery(
    client: AppServerClient,
    proof: CodexRecoveryProof,
  ): Promise<boolean> {
    const page = await client.request<{
      data: Array<CodexTurn & { items: ThreadItem[]; itemsView: string }>;
    }>("thread/turns/list", { threadId: proof.threadId, limit: 1, itemsView: "full" });
    if (!Array.isArray(page?.data) || page.data.length !== 1) return false;
    const [last] = page.data;
    if (
      last?.id !== proof.turnId ||
      last.status !== "failed" ||
      last.itemsView !== "full" ||
      !Array.isArray(last.items)
    )
      return false;
    if (!proof.userItem) return last.items.length === 0;
    const [item] = last.items;
    return (
      last.items.length === 1 &&
      item?.id === proof.userItem.id &&
      matchesRecoveryUserItem(item, proof.inputId, proof.userItem.textHash)
    );
  }

  private async startTurn(
    client: AppServerClient,
    texts: string[],
    generation: number,
    recovery: RecoveryAttempt | null = null,
  ) {
    const res = await client.request<{ turn: CodexTurn }>("turn/start", {
      threadId: this.sessionId,
      ...(recovery?.textHash && { clientUserMessageId: recovery.inputId }),
      input: texts.map((text) => ({ type: "text", text, text_elements: [] })),
      ...this.turnParams(),
    });
    if (recovery && recovery === this.recoveryAttempt && res.turn.status === "inProgress")
      recovery.acknowledgedTurnId = res.turn.id;
    if (generation === this.generation && !this.turnId && res.turn.status === "inProgress") {
      this.turnId = res.turn.id;
      this.releaseTurnWaiters();
    }
  }

  private retryAfterCapacity(error: TurnError): boolean {
    const delays = CodexSession.hooks?.capacityRetryDelaysMs ?? CAPACITY_RETRY_DELAYS_MS;
    if (
      this.roomDiscussion ||
      this.compacting ||
      this.interruptRequested ||
      this.capacityRetries >= delays.length
    ) {
      return false;
    }
    const delay = delays[this.capacityRetries++];
    this.emit("event", {
      kind: "retry",
      content: `${error.message} Retrying in ${Math.ceil(delay / 1000)}s (${this.capacityRetries}/${delays.length}).`,
    });
    this.resetTurnAttempt();
    // Dropped with the failed turn, like a stopped one's: the queue runs them.
    this.releaseUnreadSteers();
    const generation = this.generation;
    this.capacityRetry = setTimeout(() => void this.carryOn(generation), delay);
    return true;
  }

  private cancelCapacityRetry(): void {
    clearTimeout(this.capacityRetry ?? undefined);
    this.capacityRetry = null;
  }

  private async carryOn(generation: number): Promise<void> {
    this.capacityRetry = null;
    this.awaitingPrompt = true;
    try {
      const client = await this.connect();
      // Not when codex carried on by itself meanwhile.
      if (generation === this.generation && !this.turnId) {
        this.inputTrigger = "retry";
        this.rootLifecycle.trigger = "retry";
        await this.startTurn(client, [CAPACITY_CONTINUE], generation);
      }
    } catch (e) {
      if (generation === this.generation && this.busy) {
        this.failTurn(e instanceof Error ? e.message : String(e));
      }
    }
  }

  // A message for the running turn: false when there is none to take it
  // (it ended meanwhile, or it is one codex does not steer), and the
  // caller sends it as a turn of its own. Taken, it is the model's at its
  // next request: `steered` says when, `unread` at the turn's end that it
  // never came.
  async steer(message: string, inputId: string, trigger: InputTrigger = "user"): Promise<boolean> {
    if (!this.busy || this.interruptRequested || message.trim() === "/compact") return false;
    // No turn to take it for minutes: it waits in the queue instead.
    if (this.capacityRetry) return false;
    const generation = this.generation;
    if (!this.turnId) await new Promise<void>((r) => this.turnWaiters.push(r));
    const client = this.client;
    const turnId = this.turnId;
    if (generation !== this.generation || !turnId || !client || this.interruptRequested) {
      return false;
    }
    // Before the request: its userMessage item can come before the answer.
    this.recoveryAttempt = null;
    this.steers.push(inputId);
    this.steerTriggers.set(inputId, trigger);
    try {
      await client.request("turn/steer", {
        threadId: this.sessionId,
        input: [{ type: "text", text: message, text_elements: [] }],
        expectedTurnId: turnId,
        clientUserMessageId: inputId,
      });
    } catch {
      const i = this.steers.indexOf(inputId);
      if (i >= 0) this.steers.splice(i, 1);
      this.steerTriggers.delete(inputId);
      return false;
    }
    return true;
  }

  // Stops the running turn; the process lives on. False when none runs.
  async interrupt(): Promise<boolean> {
    if (!this.busy) return false;
    if (this.capacityRetry) {
      this.endTurn(this.resultEvent(true));
      return true;
    }
    this.interruptRequested = true;
    await this.sendInterrupt();
    return true;
  }

  // Only once codex started the turn (turn/started): before, there is no
  // turn of its to stop. A failed request leaves the turn running, and a
  // second Stop tries again.
  private async sendInterrupt(): Promise<void> {
    const client = this.client;
    if (!client || !this.turnStarted || !this.turnId || this.interruptSent) return;
    this.interruptSent = true;
    const generation = this.generation;
    try {
      await client.request("turn/interrupt", { threadId: this.sessionId, turnId: this.turnId });
    } catch {
      if (generation !== this.generation) return;
      this.interruptSent = false;
      this.interruptRequested = false;
    }
  }

  private releaseTurnWaiters(): void {
    for (const release of this.turnWaiters.splice(0)) release();
  }

  private releaseUnreadSteers(): void {
    const unread = this.steers.splice(0);
    if (unread.length) this.emit("unread", unread);
  }

  // Ends the process. A turn it cuts off ends without a terminal event; the
  // workspace closes its message itself.
  abort(): void {
    this.generation++;
    if (this.busy) this.recoveryProof = null;
    this.closeProcess();
    if (this.busy) this.endTurn();
  }

  get deployBusy(): boolean {
    return Boolean(
      this.busy ||
      this.connecting ||
      this.client?.hasPendingRequests ||
      this.panelCalls ||
      this.retiring.size ||
      this.commandsInFlight.size ||
      [...this.subagents.values()].some((card) => !card.done),
    );
  }

  async retireIdleProcess(signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    if (this.deployBusy) throw new Error("Codex is busy");
    await this.client?.retireProcess();
  }

  async dispose(): Promise<void> {
    this.abort();
    await Promise.all(this.retiring);
  }

  private closeProcess(): void {
    const client = this.client;
    this.client = null;
    this.connecting = null;
    this.clearProcessActivity();
    if (client?.exited && !client.closed) {
      const exited = client.exited;
      this.retiring.add(exited);
      void exited.then(() => this.retiring.delete(exited));
    }
    client?.close();
  }

  private onClose(client: AppServerClient, reason: string): void {
    if (client !== this.client) return;
    if (this.busy) this.recoveryProof = null;
    this.client = null;
    this.clearProcessActivity();
    if (this.busy) this.failTurn(reason);
  }

  private resetTurnAttempt(): void {
    this.turnId = null;
    this.turnContext = null;
    this.turnStarted = false;
    this.interruptSent = false;
    this.turnError = null;
    this.inputTrigger = "auto";
    this.rootLifecycle = { trigger: "auto" };
  }

  private beginTurn(withPrompt: boolean): void {
    this.generation++;
    this.busy = true;
    this.resetTurnAttempt();
    this.turnStartedAt = Date.now();
    this.interruptRequested = false;
    this.recoveryAttempt = null;
    this.capacityRetries = 0;
    this.roomDiscussion = false;
    this.compacting = false;
    this.awaitingPrompt = withPrompt;
    this.steers = [];
    this.steerTriggers.clear();
    this.textEmitted = false;
    this.itemText.clear();
    this.itemStartedAt.clear();
    this.openTools.clear();
    this.emit("runState", "working");
  }

  // busy clears before the terminal event: the workspace moves its queue
  // on that event and checks isRunning.
  private endTurn(terminal?: StreamEvent): void {
    if (terminal?.kind === "error" && this.turnStarted && !this.compacting)
      terminal.context = this.turnContext;
    if (terminal?.context !== undefined) this.context = terminal.context;
    this.busy = false;
    this.recoveryAttempt = null;
    this.cancelCapacityRetry();
    this.turnId = null;
    this.interruptRequested = false;
    this.usage.turns++;
    this.usage.duration_ms += Date.now() - this.turnStartedAt;
    this.releaseTurnWaiters();
    this.releaseUnreadSteers();
    if (terminal) this.emit("event", terminal);
    this.emit("runState", "idle");
  }

  private failTurn(message: string): void {
    this.closeTools("(stopped)");
    // Process/RPC failures do not establish what the remote model or its tools did.
    this.endTurn({ kind: "error", content: `[Codex error] ${message}` });
  }

  // Calls the turn left without a completion: an interrupted command gets
  // no item/completed (codex/interrupt).
  private closeTools(content: string): void {
    for (const id of this.openTools) {
      this.emit("event", { kind: "tool_result", content, toolUseId: id, isError: true });
    }
    this.openTools.clear();
  }

  // The process is gone, and the commands and subagents it ran with it.
  private clearProcessActivity(): void {
    for (const [taskId, card] of this.subagents) {
      if (!card.done) this.finishSubagent(taskId, card);
    }
    this.commandsInFlight.clear();
  }

  private completeTurn(turn: CodexTurn): void {
    if (!this.busy || (this.turnId && turn.id !== this.turnId)) return;
    if (turn.status === "failed") {
      const error = turn.error ?? this.turnError;
      const recovery = this.recoveryAttempt;
      this.recoveryAttempt = null;
      if (
        recovery &&
        this.client &&
        this.sessionId &&
        this.turnStarted &&
        turn.id === recovery.acknowledgedTurnId &&
        (recovery.textHash === null || recovery.userItemId) &&
        !this.interruptRequested &&
        turn.error &&
        classifyNetworkFailure({
          backend: "codex",
          codexErrorInfo: turn.error.codexErrorInfo,
          errorMessage: turn.error.message,
        }) === "transient"
      ) {
        this.recoveryProof = {
          outageId: recovery.outageId,
          inputId: recovery.inputId,
          threadId: this.sessionId,
          turnId: turn.id,
          userItem:
            recovery.textHash && recovery.userItemId
              ? { id: recovery.userItemId, textHash: recovery.textHash }
              : null,
        };
      }
      this.closeTools("(stopped)");
      if (error?.codexErrorInfo === "usageLimitExceeded") {
        this.endTurn(this.refused(error));
        return;
      }
      if (error?.codexErrorInfo === "serverOverloaded" && this.retryAfterCapacity(error)) return;
      this.endTurn(codexTerminalError(error, this.turnError));
      return;
    }
    const interrupted = turn.status === "interrupted";
    this.closeTools(interrupted ? "(interrupted)" : "(no result)");
    this.endTurn(this.resultEvent(interrupted));
  }

  private resultEvent(interrupted: boolean): StreamEvent {
    return {
      kind: "result",
      content: "",
      ...(!(interrupted && this.compacting) && { context: this.turnContext }),
      effort: this.effectiveEffort ?? undefined,
      ...(interrupted && { interrupted: true }),
    };
  }

  // Quota has its own native reset/future account-failover path, not network backoff.
  // A turn the usage limit refused (codex/usage-limit): the limit's window
  // and reset come in the account/rateLimits/updated sent just before.
  private refused(error: TurnError): StreamEvent {
    const spent = [this.rateLimits?.primary, this.rateLimits?.secondary]
      .filter((w): w is RateLimitWindow => !!w && w.usedPercent >= 100)
      .sort((a, b) => (b.resetsAt ?? 0) - (a.resetsAt ?? 0))[0];
    const rateLimitType = spent ? windowType(spent) : undefined;
    const resetsAt = spent?.resetsAt ?? undefined;
    this.emit("rateLimit", { rateLimitType, resetsAt });
    const label = rateLimitType ? ` (${rateLimitType.replace(/_/g, "-")})` : "";
    const reset = resetsAt
      ? ` Resets at ${new Date(resetsAt * 1000).toLocaleString("en-US")}.`
      : "";
    return {
      kind: "error",
      content: spent ? `Usage limit reached${label}.${reset}` : `[Codex error] ${error.message}`,
    };
  }

  private onRequest(method: string, params: Record<string, unknown>): Promise<unknown> {
    this.recoveryAttempt = null;
    this.recoveryProof = null;
    if (method !== "item/tool/call")
      return Promise.reject(new Error(`agent-team does not answer ${method}`));
    this.panelCalls++;
    this.emit("deploy_activity");
    return this.callTool(params as unknown as DynamicToolCallParams).finally(
      () => this.panelCalls--,
    );
  }

  private async callTool(call: DynamicToolCallParams): Promise<DynamicToolCallResponse> {
    const reply = (text: string, success: boolean): DynamicToolCallResponse => ({
      contentItems: [{ type: "inputText", text }],
      success,
    });
    const tool =
      call.namespace === PANEL_NAMESPACE && call.threadId === this.sessionId
        ? this.panelTools?.tools.find((t) => t.name === call.tool)
        : undefined;
    if (!tool) return reply(`${call.tool} is not available to this session.`, false);
    const args = z.object(tool.shape).safeParse(call.arguments ?? {});
    if (!args.success) return reply(z.prettifyError(args.error), false);
    try {
      return reply(await tool.handler(args.data, undefined, call.callId), true);
    } catch (e) {
      return reply(e instanceof Error ? e.message : String(e), false);
    }
  }

  private onNotification(
    method: string,
    params: Record<string, unknown>,
    emittedAtMs?: number,
  ): void {
    const threadId = params.threadId as string | undefined;
    const root = threadId === this.sessionId;
    const child = threadId && !root ? this.childLifecycles.get(threadId) : undefined;
    const lifecycle = this.lifecycle ? (root ? this.rootLifecycle : child) : undefined;
    const started = method === "item/started";
    const itemBoundary = started || method === "item/completed";
    const item = itemBoundary ? (params.item as ThreadItem | undefined) : undefined;
    if (this.recoveryAttempt || this.recoveryProof)
      this.observeRecovery(method, params, root, item);
    const isDelta =
      method === "item/agentMessage/delta" || method === "item/reasoning/summaryTextDelta";
    const step = lifecycle?.step;
    if (isDelta && step && !step.firstDelta && threadId) {
      this.noteLifecycleDelta(threadId, step, params);
    }
    const lifecycleAt =
      lifecycle && method === "thread/tokenUsage/updated" ? Date.now() : undefined;
    if (
      lifecycle &&
      threadId &&
      (itemBoundary || method === "turn/started" || method === "turn/completed")
    ) {
      this.noteLifecycleBoundary(threadId, lifecycle, method, params, item, child);
    }
    if (item?.type === "commandExecution") {
      if (started) this.commandsInFlight.add(item.id);
      else this.commandsInFlight.delete(item.id);
    }
    if (method === "turn/started" || started) this.emit("deploy_activity");
    if (threadId && this.usageThreads.has(threadId)) {
      if (method === "thread/settings/updated") {
        const settings = params.threadSettings as UsageThreadModel | undefined;
        if (settings) this.usageThreads.set(threadId, settings);
      } else if (method === "thread/tokenUsage/updated") {
        this.recordTokenUsage(threadId, params, emittedAtMs, lifecycleAt, lifecycle, child);
      } else if (item) {
        this.recordUsageItem(threadId, params, item, started, emittedAtMs);
      }
    }
    if (threadId && !root) {
      if (item) this.projectSubagentItem(threadId, item, started);
      return;
    }
    switch (method) {
      case "turn/started": {
        const turn = params.turn as CodexTurn;
        if (!this.busy) {
          // A turn codex started itself (a goal carrying on).
          this.beginTurn(false);
          this.notice("wakeup", "Codex carried on");
        }
        this.cancelCapacityRetry();
        if (this.turnId !== turn.id) this.turnContext = null;
        this.turnId = turn.id;
        this.turnStarted = true;
        this.releaseTurnWaiters();
        if (this.interruptRequested) void this.sendInterrupt();
        return;
      }
      case "turn/completed":
        return this.completeTurn(params.turn as CodexTurn);
      case "item/started":
        return this.itemStarted(item as ThreadItem, params.turnId);
      case "item/completed":
        return this.itemCompleted(item as ThreadItem, params.turnId);
      case "item/commandExecution/outputDelta":
      case "item/fileChange/outputDelta":
      case "item/fileChange/patchUpdated":
      case "item/mcpToolCall/progress":
      case "item/reasoning/textDelta":
        if (root && this.matchesTurn(params.turnId)) this.emit("stream_progress");
        return;
      case "item/agentMessage/delta":
        return this.text(params.itemId as string, params.delta as string);
      case "item/reasoning/summaryTextDelta":
        return this.thinkingDelta(params.itemId as string, params.delta as string);
      case "thread/tokenUsage/updated":
        return this.noteTokens(params.tokenUsage as ThreadTokenUsage, params.turnId);
      case "account/rateLimits/updated":
        return this.noteRateLimits(params.rateLimits as RateLimitSnapshot);
      case "error": {
        const error = params.error as TurnError;
        if (params.willRetry) this.emit("event", { kind: "retry", content: error.message });
        else this.turnError = error;
        break;
      }
      case "turn/plan/updated": {
        const plan = (params.plan as Array<{ step: string; status: string }>) ?? [];
        const lines = plan.map((p) => `- [${p.status === "completed" ? "x" : " "}] ${p.step}`);
        if (lines.length) this.notice("info", `**Plan**\n${lines.join("\n")}`);
        break;
      }
      case "warning": {
        const message = params.message as string;
        if (threadId && !this.warned.has(message)) {
          this.warned.add(message);
          this.notice("warning", `Codex: ${message}`);
        }
        break;
      }
    }
  }

  private notice(level: NoticeLevel, content: string): void {
    this.emit("event", { kind: "notice", level, content });
  }

  private observeRecovery(
    method: string,
    params: Record<string, unknown>,
    root: boolean,
    item: ThreadItem | undefined,
  ): void {
    const attempt = this.recoveryAttempt;
    if (method === "turn/started") {
      this.recoveryProof = null;
      if (!root || this.turnStarted) this.recoveryAttempt = null;
      return;
    }
    if (
      root &&
      attempt &&
      attempt.textHash !== null &&
      this.matchesTurn(params.turnId) &&
      item &&
      matchesRecoveryUserItem(item, attempt.inputId, attempt.textHash) &&
      (!attempt.userItemId || attempt.userItemId === item.id)
    ) {
      attempt.userItemId = item.id;
      return;
    }
    const status = params.status as { type?: unknown } | undefined;
    if (method === "thread/status/changed" && root && status?.type === "active") {
      this.recoveryProof = null;
    }
    const usage = params.tokenUsage as ThreadTokenUsage | undefined;
    if (
      method.startsWith("item/") ||
      method.startsWith("rawResponseItem/") ||
      method === "turn/plan/updated" ||
      method === "turn/diff/updated" ||
      (method === "thread/tokenUsage/updated" &&
        (usage?.last?.outputTokens !== 0 || usage?.last?.reasoningOutputTokens !== 0))
    ) {
      this.recoveryAttempt = null;
      this.recoveryProof = null;
    }
  }

  private noteLifecycleBoundary(
    threadId: string,
    lifecycle: ModelLifecycle,
    method: string,
    params: Record<string, unknown>,
    item: ThreadItem | undefined,
    child: ChildLifecycle | undefined,
  ): void {
    const write = this.lifecycle!;
    if (method === "turn/started") {
      const turnId = (params.turn as CodexTurn).id;
      if (lifecycle.step?.turnId !== turnId) lifecycle.step = undefined;
      if (child && child.turnId !== turnId) {
        child.turnId = turnId;
        child.trigger = "subagent";
      }
      return;
    }
    if (method === "turn/completed") {
      const turnId = (params.turn as CodexTurn).id;
      if (lifecycle.step?.turnId === turnId) {
        write(
          { turnId, stepId: lifecycle.step.id, kind: "model", marker: "stepEnd", at: Date.now() },
          threadId,
        );
        lifecycle.step = undefined;
      }
      if (child?.turnId === turnId) child.turnId = undefined;
      return;
    }
    const turnId = params.turnId;
    if (!item || typeof turnId !== "string" || !turnId) return;
    const stepId = item.id;
    const started = method === "item/started";
    type Entry = Parameters<typeof write>[0];
    const mark = (kind: Entry["kind"], marker: Entry["marker"], extra: Partial<Entry> = {}) =>
      write({ turnId, stepId, kind, marker, at: Date.now(), ...extra }, threadId);
    switch (item.type) {
      case "userMessage":
        if (started && this.matchesLifecycleTurn(turnId, child)) {
          const trigger = child
            ? "subagent"
            : this.awaitingPrompt
              ? this.inputTrigger
              : (item.clientId && this.steerTriggers.get(item.clientId)) || "system";
          lifecycle.trigger = trigger;
          mark("user", "stepEnd", { trigger });
        }
        return;
      case "contextCompaction":
        if (!started)
          mark("compaction", "compaction", {
            ...(child
              ? { trigger: "subagent" }
              : this.compacting && this.matchesTurn(turnId)
                ? { trigger: this.inputTrigger }
                : {}),
          });
        return;
      case "commandExecution":
      case "fileChange":
      case "mcpToolCall":
      case "dynamicToolCall":
      case "webSearch":
      case "imageView":
      case "collabAgentToolCall":
        // A command may complete after the next turn starts. Keep its native turn ID.
        mark("tool", started ? "toolStart" : "toolResult", { toolCallId: stepId });
        return;
      case "agentMessage":
      case "reasoning":
        if (started && this.matchesLifecycleTurn(turnId, child)) {
          if (lifecycle.step?.turnId === turnId) {
            lifecycle.step.itemIds.add(stepId);
          } else {
            lifecycle.step = { turnId, id: stepId, itemIds: new Set([stepId]), firstDelta: false };
            mark("model", "stepStart", { trigger: lifecycle.trigger });
          }
        }
        return;
    }
  }

  private matchesLifecycleTurn(turnId: string, child: ChildLifecycle | undefined): boolean {
    return child ? child.turnId === turnId : this.matchesTurn(turnId);
  }

  private noteLifecycleDelta(
    threadId: string,
    step: NonNullable<ModelLifecycle["step"]>,
    params: Record<string, unknown>,
  ): void {
    const { turnId, itemId, delta } = params;
    // A delta for an old output item cannot open a step or start its timer.
    if (
      turnId !== step.turnId ||
      typeof itemId !== "string" ||
      !step.itemIds.has(itemId) ||
      typeof delta !== "string" ||
      !delta
    )
      return;
    step.firstDelta = true;
    this.lifecycle?.(
      { turnId, stepId: step.id, kind: "model", marker: "firstDelta", at: Date.now() },
      threadId,
    );
  }

  // Several agent messages in a turn are paragraphs of one reply.
  private text(itemId: string, delta: string): void {
    if (!delta) return;
    const sent = this.itemText.get(itemId);
    const lead = sent === undefined && this.textEmitted ? "\n\n" : "";
    this.itemText.set(itemId, (sent ?? 0) + delta.length);
    this.textEmitted = true;
    this.emit("event", { kind: "text_delta", content: lead + delta });
  }

  private toolUse(item: ThreadItem, toolName: string, content: string): void {
    this.openTools.add(item.id);
    const startedAt = Date.now();
    this.itemStartedAt.set(item.id, startedAt);
    this.emit("event", toolUseEvent(item.id, toolName, content, startedAt));
  }

  private toolResult(
    item: ThreadItem,
    content: string,
    isError = false,
    durationMs?: number | null,
  ): void {
    if (!this.openTools.delete(item.id)) return;
    const started = this.itemStartedAt.get(item.id);
    this.emit("event", {
      kind: "tool_result",
      content,
      toolUseId: item.id,
      ...(isError && { isError: true }),
      durationMs: durationMs ?? (started !== undefined ? Date.now() - started : undefined),
    });
  }

  private thinkingDelta(
    itemId: string,
    content: string,
    startedAt = this.itemStartedAt.get(itemId) ?? Date.now(),
  ): void {
    this.itemStartedAt.set(itemId, startedAt);
    this.emit("event", { kind: "thinking_delta", content, startedAt });
  }

  private itemStarted(item: ThreadItem, turnId?: unknown): void {
    this.projectItem(item, true, turnId);
  }

  private itemCompleted(item: ThreadItem, turnId?: unknown): void {
    this.projectItem(item, false, turnId);
  }

  private projectItem(item: ThreadItem, started: boolean, turnId: unknown): void {
    switch (item.type) {
      case "userMessage": {
        if (!started) return;
        if (this.awaitingPrompt) {
          this.awaitingPrompt = false;
          return;
        }
        // Tagged with the panel's id, or untagged and taken in order sent.
        const i = item.clientId ? this.steers.indexOf(item.clientId) : 0;
        const [inputId] = i >= 0 ? this.steers.splice(i, 1) : [];
        if (!inputId) return;
        this.steerTriggers.delete(inputId);
        // What follows answers the steered message: a reply of its own.
        this.textEmitted = false;
        this.emit("steered", inputId);
        return;
      }
      case "agentMessage": {
        if (started) return;
        // The text deltas did not carry: the rest of the item's text.
        const rest = item.text.slice(this.itemText.get(item.id) ?? 0);
        if (rest.trim()) this.text(item.id, rest);
        return;
      }
      case "reasoning": {
        if (started) return this.thinkingDelta(item.id, "", Date.now());
        const text = (item.summary.length ? item.summary : item.content).join("\n\n").trim();
        const start = this.itemStartedAt.get(item.id);
        this.itemStartedAt.delete(item.id);
        const durationMs = start == null ? undefined : Date.now() - start;
        if (text) this.emit("event", { kind: "thinking", content: text, durationMs });
        else if (durationMs != null)
          this.emit("event", { kind: "thinking_delta", content: "", durationMs });
        return;
      }
      case "commandExecution": {
        if (started) return this.toolUse(item, "Bash", commandUseContent(item));
        const exit = item.exitCode ?? 0;
        const status = exit === 0 ? "" : ` (exit code ${exit})`;
        const output = item.aggregatedOutput ?? "";
        return this.toolResult(
          item,
          `${output || (status ? "" : "(no output)")}${status}`,
          false,
          item.durationMs,
        );
      }
      case "fileChange":
        if (started)
          return this.toolUse(item, "Edit", `**Edit**\n${fenced(changeList(item.changes))}`);
        return this.toolResult(
          item,
          item.status === "completed" ? "applied" : item.status,
          item.status !== "completed",
        );
      case "mcpToolCall":
        if (started) return this.toolUse(item, "MCP", `**MCP** \`${item.server}.${item.tool}\``);
        return this.toolResult(
          item,
          item.error
            ? `Error: ${item.error.message}`
            : JSON.stringify(item.result?.structuredContent ?? item.result?.content ?? "done"),
          !!item.error,
          item.durationMs,
        );
      case "dynamicToolCall": {
        if (started) {
          const name = item.namespace === PANEL_NAMESPACE ? `mcp__panel__${item.tool}` : item.tool;
          const input = (item.arguments ?? {}) as Record<string, unknown>;
          return this.toolUse(item, name, formatToolUse({ name, input }));
        }
        const text = (item.contentItems ?? []).map((c) => c.text ?? "").join("\n");
        return this.toolResult(item, text, item.success === false, item.durationMs);
      }
      case "webSearch":
        if (started) return this.toolUse(item, "WebSearch", `**WebSearch** ${item.query}`);
        return this.toolResult(item, "done");
      case "imageView":
        if (started) return this.toolUse(item, "ViewImage", `**ViewImage** \`${item.path}\``);
        // The path on the call is the useful payload; the empty result still
        // settles its timer and pairs with the tool_use in every projection.
        return this.toolResult(item, "");
      case "collabAgentToolCall":
        if (started)
          return this.toolUse(
            item,
            "Agent",
            `**Agent** ${item.tool}${item.prompt ? `\n\n> ${item.prompt}` : ""}`,
          );
        return this.toolResult(item, "done");
      case "subAgentActivity":
        if (started) this.subagentActivity(item);
        return;
      case "contextCompaction":
        if (!this.matchesTurn(turnId)) return;
        if (started) {
          this.turnContext = null;
          return;
        }
        // The compacted-context update can arrive before item/completed (codex/resume).
        this.context = this.turnContext;
        this.emit("event", {
          kind: "compact",
          content: "Context compacted",
          context: this.context,
        });
    }
  }

  // A subagent's card: its spawn starts it, its end ends it, and its
  // thread's items are the card's events. A subagent sent more work is the
  // same card going on.
  private subagentActivity(item: Extract<ThreadItem, { type: "subAgentActivity" }>): void {
    const taskId = item.agentThreadId;
    const description = item.agentPath.split("/").filter(Boolean).at(-1) ?? item.agentPath;
    const known = this.subagents.get(taskId);
    if (item.kind === "started" && !known) {
      this.subagents.set(taskId, { description, startedAt: Date.now(), lastText: "", done: false });
      this.emit("event", {
        kind: "subagent_start",
        content: description,
        subagent: {
          taskId,
          description,
          agentType: "subagent",
          taskType: "local_agent",
          status: "running",
          events: [],
        },
      });
    } else if ((item.kind === "completed" || item.kind === "interrupted") && known) {
      this.finishSubagent(taskId, known, {
        description,
        status: item.kind === "completed" ? "completed" : "stopped",
      });
    }
  }

  private finishSubagent(
    taskId: string,
    card: SubagentCard,
    completion?: { description: string; status: "completed" | "stopped" },
  ): void {
    card.done = true;
    this.emit("event", {
      kind: "subagent_done",
      content: "",
      subagent: {
        taskId,
        description: completion?.description ?? card.description,
        status: completion?.status ?? "stopped",
        durationMs: Date.now() - card.startedAt,
        ...(completion && card.lastText && { summary: card.lastText }),
      },
    });
  }

  private projectSubagentItem(threadId: string, item: ThreadItem, started: boolean): void {
    const card = this.subagents.get(threadId);
    if (!card) return;
    let event: StreamEvent;
    if (item.type === "commandExecution") {
      event = started
        ? toolUseEvent(item.id, "Bash", commandUseContent(item), Date.now())
        : {
            kind: "tool_result",
            content: item.aggregatedOutput || "(no output)",
            toolUseId: item.id,
          };
    } else if (!started && item.type === "agentMessage") {
      const text = item.text.trim();
      if (!text) return;
      card.lastText = text;
      event = { kind: "text", content: text };
    } else return;
    this.emit("event", {
      kind: "subagent_progress",
      content: "",
      subagent: { taskId: threadId, description: "", _innerEvent: event },
    });
  }

  private recordUsageItem(
    sessionId: string,
    params: Record<string, unknown>,
    item: ThreadItem,
    started: boolean,
    emittedAtMs: number | undefined,
  ): void {
    if (item.type === "subAgentActivity") {
      const childId = item.agentThreadId;
      if (typeof childId === "string" && childId && !this.usageThreads.has(childId)) {
        this.usageThreads.set(childId, {});
        if (this.lifecycle) this.childLifecycles.set(childId, { trigger: "subagent" });
      }
      return;
    }
    const turnId = params.turnId;
    if (typeof turnId !== "string" || !turnId || typeof item.id !== "string" || !item.id) return;
    const compaction = item.type === "contextCompaction";
    if (started === compaction) return;
    const name = codexJourneyItemName(item);
    if (!name) return;
    const itemTimestamp = started ? params.startedAtMs : params.completedAtMs;
    this.usageRecorder?.recordJourney({
      id: JSON.stringify(["codex", sessionId, turnId, item.id]),
      source: "codex",
      sessionId,
      turnId,
      timestamp: nativeTimestamp(itemTimestamp) ?? nativeTimestamp(emittedAtMs),
      kind: compaction ? "compaction" : "tool",
      name,
    });
  }

  private recordTokenUsage(
    threadId: string,
    { turnId, tokenUsage }: Record<string, unknown>,
    emittedAtMs: number | undefined,
    lifecycleAt: number | undefined,
    lifecycle: ModelLifecycle | undefined,
    child: ChildLifecycle | undefined,
  ): void {
    const usage = tokenUsage as Partial<ThreadTokenUsage> | undefined;
    const last = usage?.last;
    const checkpoint = usage?.total?.totalTokens;
    if (typeof turnId !== "string" || !turnId || !last || !isTokenCount(checkpoint)) return;
    const { inputTokens, cachedInputTokens, cacheWriteInputTokens, outputTokens } = last;
    if (
      !isTokenCount(inputTokens) ||
      !isTokenCount(cachedInputTokens) ||
      !isTokenCount(cacheWriteInputTokens) ||
      !isTokenCount(outputTokens) ||
      cachedInputTokens + cacheWriteInputTokens > inputTokens ||
      inputTokens + outputTokens === 0 ||
      checkpoint === 0
    )
      return;

    // In the tools recording each thread's cumulative count advances by its own last
    // sample. Use that checkpoint only as identity, not as additive usage.
    const id = JSON.stringify(["codex", threadId, turnId, checkpoint]);
    if (this.recordedUsageIds.has(id)) return;
    const { model, modelProvider } = this.usageThreads.get(threadId) ?? {};
    this.usageRecorder?.recordUsage({
      id,
      source: "codex",
      sessionId: threadId,
      turnId,
      unit: "inference",
      timestamp: nativeTimestamp(emittedAtMs),
      model: typeof model === "string" ? model : null,
      ...(typeof modelProvider === "string" && modelProvider && { channel: modelProvider }),
      input: inputTokens - cachedInputTokens - cacheWriteInputTokens,
      cacheRead: cachedInputTokens,
      cacheWrite: cacheWriteInputTokens,
      output: outputTokens,
      price: { kind: "unpriced", usd: null },
    });
    this.recordedUsageIds.add(id);
    if (this.lifecycle && lifecycle && lifecycleAt !== undefined) {
      const active = this.matchesLifecycleTurn(turnId, child);
      const step = lifecycle.step?.turnId === turnId ? lifecycle.step : undefined;
      // A sample can close an inference that has no observable model output item.
      this.lifecycle(
        {
          turnId,
          stepId: step?.id ?? id,
          kind: "model",
          marker: "stepEnd",
          at: lifecycleAt,
          inferenceId: id,
          ...(!step && { trigger: active ? lifecycle.trigger : child && "subagent" }),
          promptTokens: inputTokens,
          ...(typeof model === "string" && { model }),
        },
        threadId,
      );
      if (step) lifecycle.step = undefined;
      if (active) lifecycle.trigger = "continuation";
    }
  }

  private matchesTurn(turnId: unknown): boolean {
    return this.busy && this.turnId !== null && turnId === this.turnId;
  }

  private noteTokens(usage: ThreadTokenUsage, turnId: unknown): void {
    const last = usage.last;
    this.usage.input_tokens += last.inputTokens - last.cachedInputTokens;
    this.usage.output_tokens += last.outputTokens;
    this.usage.cache_read_tokens += last.cachedInputTokens;
    this.usage.cache_creation_tokens += last.cacheWriteInputTokens;
    if (!this.matchesTurn(turnId)) return;
    const { inputTokens, outputTokens, reasoningOutputTokens } = last;
    // Occupancy is estimated from the request input and retained output, not
    // from billing totals. A compact-only update can have no request counts.
    this.turnContext =
      isTokenCount(inputTokens) &&
      inputTokens > 0 &&
      isTokenCount(outputTokens) &&
      isTokenCount(reasoningOutputTokens) &&
      reasoningOutputTokens <= outputTokens
        ? estimatedContext(
            inputTokens + (outputTokens - reasoningOutputTokens),
            usage.modelContextWindow,
          )
        : null;
  }

  // Updates are sparse: a missing window keeps the one seen last.
  private noteRateLimits(update: RateLimitSnapshot): void {
    if (update.limitId && this.rateLimits?.limitId !== update.limitId) this.rateLimits = null;
    this.rateLimits = {
      limitId: update.limitId ?? this.rateLimits?.limitId ?? null,
      primary: update.primary ?? this.rateLimits?.primary ?? null,
      secondary: update.secondary ?? this.rateLimits?.secondary ?? null,
      planType: update.planType ?? this.rateLimits?.planType ?? null,
    };
    this.emit("quota", this.rateLimits, { ...update, limitId: this.rateLimits.limitId });
  }

  getContextUsage(): Promise<Record<string, unknown> | null> {
    const c = this.context;
    if (!c) return Promise.resolve(null);
    return Promise.resolve({
      totalTokens: c.tokens,
      maxTokens: c.window,
      percentage: (c.tokens / c.window) * 100,
      model: this.config.model,
      estimated: c.estimated,
    });
  }

  async getUsageInfo(): Promise<Record<string, unknown> | null> {
    const limits = this.rateLimits ?? (await readCodexRateLimits(this.env()));
    if (!limits) return null;
    const rate_limits: Record<string, unknown> = {};
    for (const w of [limits.primary, limits.secondary]) {
      if (!w) continue;
      rate_limits[windowType(w)] = {
        utilization: w.usedPercent,
        resets_at: w.resetsAt ? new Date(w.resetsAt * 1000).toISOString() : undefined,
      };
    }
    return { rate_limits, ...(limits.planType && { subscription_type: limits.planType }) };
  }

  getState(): SessionState {
    return {
      sessionId: this.sessionId,
      config: { ...this.config },
      usage: { ...this.usage },
      ...(this.recoveryProof && { codexRecoveryProof: structuredClone(this.recoveryProof) }),
    };
  }

  static fromState(state: SessionState, usageRecorder?: UsageRecorder): CodexSession {
    const session = new CodexSession(state.config, usageRecorder);
    session.sessionId = state.sessionId;
    session.usage = { ...state.usage };
    const proof = codexRecoveryProof.safeParse(state.codexRecoveryProof);
    if (proof.success && proof.data.threadId === state.sessionId)
      session.recoveryProof = proof.data;
    return session;
  }
}

function nativeTimestamp(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function codexJourneyItemName(item: ThreadItem): string | undefined {
  switch (item.type) {
    case "contextCompaction":
      return "contextCompaction";
    case "commandExecution":
      return "Bash";
    case "fileChange":
      return "Edit";
    case "mcpToolCall":
      return `${item.server}.${item.tool}`;
    case "dynamicToolCall":
      return item.namespace ? `${item.namespace}.${item.tool}` : item.tool;
    case "webSearch":
      return "WebSearch";
    case "imageView":
      return "ViewImage";
    case "collabAgentToolCall":
      return item.tool;
  }
}

export function codexProcessEnv(overrides?: Record<string, string>): NodeJS.ProcessEnv {
  const env = { ...process.env, ...overrides };
  if (env.OPENAI_API_KEY && !env.CODEX_API_KEY) env.CODEX_API_KEY = env.OPENAI_API_KEY;
  return env;
}

function codexTerminalError(error: TurnError | null, notice: TurnError | null): StreamEvent {
  const content = `[Codex error] ${errorText(error?.message)}`;
  const transient =
    classifyNetworkFailure({
      backend: "codex",
      codexErrorInfo: error?.codexErrorInfo ?? notice?.codexErrorInfo,
      errorMessage: error?.message,
    }) === "transient";
  return { kind: "error", content, ...(transient && { networkFailure: true }) };
}

// A backend error codex passes on as the response body: its message.
function errorText(message: string | undefined): string {
  if (!message) return "Turn failed";
  try {
    const body = JSON.parse(message) as { detail?: unknown; error?: { message?: unknown } };
    const text = body.detail ?? body.error?.message;
    if (typeof text === "string") return text;
  } catch {
    // plain text
  }
  return message;
}

// The panel's limit types: a window of up to a day is the short one.
function windowType(w: RateLimitWindow): "five_hour" | "seven_day" {
  return (w.windowDurationMins ?? 0) <= 24 * 60 ? "five_hour" : "seven_day";
}

function toolUseEvent(toolUseId: string, toolName: string, content: string, startedAt: number) {
  return { kind: "tool_use" as const, toolName, content, toolUseId, startedAt };
}

function commandUseContent(item: Extract<ThreadItem, { type: "commandExecution" }>): string {
  return `**Bash**\n${fenced(commandText(item), "bash")}`;
}

// What the model ran, without the shell codex wraps it in.
function commandText(item: Extract<ThreadItem, { type: "commandExecution" }>): string {
  const actions = item.commandActions ?? [];
  if (actions.length === 1) return actions[0].command;
  const wrapped = /^\/bin\/(?:ba|z)?sh -lc '(.*)'$/s.exec(item.command);
  return wrapped ? wrapped[1].replace(/'\\''/g, "'") : item.command;
}

function changeList(changes: Array<{ path: string; kind: { type: string } }>): string {
  const mark = (t: string) => (t === "add" ? "+" : t === "delete" ? "-" : "~");
  return changes.map((c) => `${mark(c.kind.type)} ${c.path}`).join("\n");
}

// Account probes share a short-lived app-server and never open a thread.
async function probeAccount<Response, Result>(
  createTransport: () => Transport,
  timeoutMs: number,
  request: {
    method: string;
    params: unknown;
    project: (response: Response) => Result;
    onError: (error: unknown) => Result;
  },
  signal?: AbortSignal,
): Promise<Result> {
  let transport: Transport | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cancel!: () => void;
  const interrupted = new Promise<never>((_, reject) => {
    cancel = () => reject(new Error("Codex account probe timed out"));
    timer = setTimeout(cancel, timeoutMs);
    timer.unref?.();
    signal?.addEventListener("abort", cancel, { once: true });
  });
  const attempt = async () => {
    transport = createTransport();
    const client = new AppServerClient(transport, {
      notification: () => {},
      request: () => Promise.reject(new Error("not answered")),
      close: () => {},
    });
    await client.initialize();
    signal?.throwIfAborted();
    const response = await client.request<Response>(request.method, request.params);
    return request.project(response);
  };
  try {
    return await Promise.race([attempt(), interrupted]);
  } catch (error) {
    return request.onError(error);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", cancel);
    transport?.close();
  }
}

// The account's Codex limits without a turn: account/rateLimits/read on a
// short-lived app-server costs no quota. Null without a ChatGPT login.
export async function readCodexRateLimits(
  env: NodeJS.ProcessEnv = process.env,
  signal?: AbortSignal,
): Promise<RateLimitSnapshot | null> {
  if (signal?.aborted || CodexSession.hooks?.transport) return null;
  return probeAccount<{ rateLimits: RateLimitSnapshot }, RateLimitSnapshot | null>(
    () => spawnAppServer({ cwd: os.tmpdir(), env }),
    15_000,
    {
      method: "account/rateLimits/read",
      params: { excludeResetCreditDetails: true },
      project: (res) => res.rateLimits,
      onError: () => null,
    },
    signal,
  );
}

export type CodexAuthStatus = "authenticated" | "unauthenticated" | "unavailable" | "error";

export interface CodexAuthState {
  cliAvailable: boolean;
  authenticated: boolean;
  status: CodexAuthStatus;
  accountType?: string | null;
  error?: string;
  checkedAt: number;
}

// Probe Codex CLI authentication without starting a thread or spending quota.
export async function probeCodexAuth(
  env: NodeJS.ProcessEnv = process.env,
  opts?: {
    timeoutMs?: number;
    transport?: () => Transport;
    codexBinary?: () => string;
  },
): Promise<CodexAuthState> {
  const failure = (status: "unavailable" | "error", error: unknown): CodexAuthState => ({
    cliAvailable: status !== "unavailable",
    authenticated: false,
    status,
    accountType: null,
    error: error instanceof Error ? error.message : String(error),
    checkedAt: Date.now(),
  });
  if (opts?.codexBinary || !opts?.transport) {
    try {
      (opts?.codexBinary ?? codexBinary)();
    } catch (error) {
      return failure("unavailable", error);
    }
  }

  return probeAccount<GetAccountResponse, CodexAuthState>(
    () => (opts?.transport ? opts.transport() : spawnAppServer({ cwd: os.tmpdir(), env })),
    opts?.timeoutMs ?? 5_000,
    {
      method: "account/read",
      params: { refreshToken: false },
      project: (res) => {
        const authenticated = res?.account != null || res?.requiresOpenaiAuth === false;
        return {
          cliAvailable: true,
          authenticated,
          status: authenticated ? "authenticated" : "unauthenticated",
          accountType: res?.account?.type ?? null,
          checkedAt: Date.now(),
        };
      },
      onError: (error) => failure("error", error),
    },
  );
}
