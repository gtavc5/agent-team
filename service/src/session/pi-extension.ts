import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { randomUUID } from "node:crypto";
import { oauthAdapters, type OAuthQuotaContext } from "../quota/oauth";
import { QuotaAdapterRegistry } from "../quota/registry";
import type { QuotaWindow } from "../quota/schema";
import * as provider from "./acp/adapter";
import type * as Wire from "./panel-dispatch";
import { row as object } from "./pi-values";
import { childCompletion } from "./panel-dispatch";
import { futureReset, headerReset, notRecoverable } from "../quota/reset";
import * as recovery from "./pi-recovery";

type QuotaContext = OAuthQuotaContext &
  Parameters<typeof provider.antigravityAdapter.isConfigured>[0];
type Tool = Parameters<ExtensionAPI["registerTool"]>[0];
type Frame = Wire.PanelToolsetFrame | (Wire.PanelRequest & { id: string });
const bus = "subagents:rpc:v1";
const resetLabel = ({ resetsAt }: QuotaWindow) =>
  resetsAt ? ` (resets ${new Date(resetsAt).toISOString()})` : "";

export default function piExtension(pi: ExtensionAPI) {
  const registry = new QuotaAdapterRegistry<QuotaContext>([
    provider.antigravityAdapter,
    ...oauthAdapters(),
  ]);
  const quota = ({ modelRegistry }: ExtensionContext): QuotaContext => ({
    modelRegistry,
    events: pi.events,
    hasOAuth: (id) =>
      modelRegistry.getProviderAuthStatus(id).source === "stored" &&
      modelRegistry.getAll().some((m) => m.provider === id && modelRegistry.isUsingOAuth(m)),
    token: async (id) => {
      const result = await modelRegistry.getProviderAuth(id);
      if (result?.source !== "OAuth") return;
      const bearer = result.auth.headers?.Authorization;
      const token = typeof bearer === "string" ? /^Bearer (.+)$/.exec(bearer)?.[1] : undefined;
      return result.auth.apiKey ?? token;
    },
  });
  const env = process.env;
  const token = env.YAAT_PANEL_TOKEN;
  const base = `${env.YAAT_PANEL_URL}/v1/sessions/${encodeURIComponent(env.YAAT_PANEL_KEY ?? "")}`;
  const life = new AbortController();
  const signal = life.signal;
  let started = false;
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const local = { headers, signal, redirect: "error" as const };
  async function post<T = unknown>(
    op: Wire.PanelOp,
    cancel = AbortSignal.timeout(5000),
  ): Promise<T> {
    const response = await fetch(`${base}/rpc`, {
      ...local,
      method: "POST",
      body: JSON.stringify(op),
      signal: AbortSignal.any([signal, cancel]),
    });
    if (!response.ok) throw new Error(`Panel RPC: HTTP ${response.status}`);
    return response.json() as Promise<T>;
  }
  const note = (op: Wire.PanelOp, cancel?: AbortSignal) => post(op, cancel).catch(() => undefined);
  pi.registerCommand("quota", {
    description: "Show account quota across configured providers",
    handler: async (_args, ctx) => {
      const samples = await Promise.all(
        registry.ids.map((id) => registry.read(id, quota(ctx), ctx.signal)),
      );
      if (started) for (const snapshot of samples) void note({ kind: "quota", snapshot });
      const lines = samples.flatMap((s) => [
        s.reason ? `${s.provider}: ${s.reason}` : s.provider,
        ...s.groups.flatMap((g) =>
          g.windows.map((w) => `${w.label}: ${w.usedPct}%${resetLabel(w)}`),
        ),
      ]);
      ctx.ui.notify(lines.join("\n"));
    },
  });
  if (!env.YAAT_PANEL_URL || !env.YAAT_PANEL_KEY || !token || env.PI_SUBAGENT_CHILD) return;
  let toolset: Wire.PanelToolsetFrame | undefined;
  let connected = false;
  const owned = new Map<string, string>();
  const names = () => toolset?.tools.map((t) => t.name).filter((name) => owned.has(name)) ?? [];
  const select = (active: string[], enabled = true) => [
    ...active.filter((name) => !owned.has(name)),
    ...(enabled ? names() : []),
  ];
  function apply(next: Wire.PanelToolsetFrame) {
    if (next.version <= (toolset?.version ?? -1) || signal.aborted) return;
    const existing = new Set(pi.getAllTools().map(({ name }) => name));
    for (const { name, description, schema } of next.tools) {
      const signature = JSON.stringify({ description, schema });
      if (owned.get(name) === signature || (!owned.has(name) && existing.has(name))) continue;
      const execute: Tool["execute"] = async (callId, params: unknown, cancel = signal) => {
        const op = { kind: "call" as const, name, params, callId };
        const { text, isError } = await post<{ text: string; isError: boolean }>(op, cancel);
        if (isError) throw new Error(text);
        return { content: [{ type: "text", text }], details: {} };
      };
      const parameters = schema as Tool["parameters"];
      pi.registerTool({ name, label: name, description, parameters, execute });
      owned.set(name, signature);
    }
    toolset = next;
  }
  async function subagents<T = unknown>(method: string, params?: unknown, ms = 3000) {
    const requestId = randomUUID();
    type Reply = { success: boolean; data: T; error?: { message?: string } };
    let off = () => {};
    const promise = new Promise<Reply>((resolve) => {
      off = pi.events.on(`${bus}:reply:${requestId}`, (value) => resolve(value as Reply));
    });
    try {
      pi.events.emit(`${bus}:request`, { version: 1, requestId, method, params });
      const reply = await Promise.race([promise, delay(ms, null, { signal })]);
      if (!reply?.success) throw new Error(reply?.error?.message ?? `Subagents ${method} failed`);
      return reply.data;
    } finally {
      off();
    }
  }
  async function answer(f: Wire.PanelRequest & { id: string }, ctx: ExtensionContext) {
    const reply = { kind: "reply" as const, id: f.id };
    try {
      const result =
        f.kind === "quota"
          ? await registry.read(f.provider, quota(ctx), signal, f)
          : await subagents(f.method, f.params);
      await note({ ...reply, result });
    } catch (error) {
      await note({ ...reply, result: null, error: String(error) });
    }
  }
  async function start(ctx: ExtensionContext) {
    const m = ctx.sessionManager;
    if (started || m.getHeader()?.parentSession) return;
    started = true;
    const root = env.YAAT_PI_SUBAGENTS_ROOT;
    const required = await provider.registerAcpChildExtension(root, m.getSessionId());
    if (signal.aborted) return required?.dispose();
    signal.addEventListener("abort", () => required?.dispose(), { once: true });
    let subagentsSessionId: string | null = null;
    type Ping = { session: { sessionId: string } };
    for (let i = 0; root && i < 12 && !subagentsSessionId && !signal.aborted; i++) {
      const ping = await subagents<Ping>("ping", undefined, 250).catch(() => null);
      subagentsSessionId = ping?.session.sessionId ?? null;
    }
    const report: Wire.PanelReadyReport = {
      quotaProviders: registry.ids.filter((id) => registry.configured(id, quota(ctx))),
      subagentsSessionId,
      ownerToolNames: [],
      requiredExtensionsRegistered: !!required,
    };
    while (!signal.aborted) {
      try {
        const response = await fetch(`${base}/events`, local);
        if (response.status === 401) return life.abort();
        if (response.headers.get("x-yaat-panel-version") !== "1" || !response.body)
          throw new Error("Invalid panel stream");
        const input = Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]);
        for await (const line of createInterface({ input })) {
          if (!line.startsWith("data: ")) continue;
          const frame = JSON.parse(line.slice(6)) as Frame;
          if (frame.kind === "toolset") {
            apply(frame);
            pi.setActiveTools(select(pi.getActiveTools()));
            connected = true;
            report.ownerToolNames = names();
            await post({ kind: "ready", report });
          } else void answer(frame, ctx);
        }
      } catch {
        /* Reconnect and receive a fresh snapshot. */
      }
      connected = false;
      pi.setActiveTools(select(pi.getActiveTools(), false));
      await delay(250, undefined, { signal }).catch(() => undefined);
    }
  }
  // Pi serializes session_start handlers; the bus responder may be registered after us.
  pi.on("session_start", (_e, ctx) => void start(ctx).catch(() => life.abort()));
  for (const event of [
    "subagent:jobs-changed",
    "subagent:child-status",
    "subagent:async-complete",
    "subagent:process-terminal",
  ]) {
    const off = pi.events.on(event, (value) => {
      const completion = event === "subagent:async-complete" ? childCompletion(value) : undefined;
      void note({ kind: "jobs_changed", completion });
    });
    signal.addEventListener("abort", off, { once: true });
  }
  pi.on("session_shutdown", () => life.abort());
  let paired: ReturnType<typeof recovery.decodePiPairedPrompt>;
  pi.on("input", ({ source, text }) => {
    paired = started && source === "rpc" ? recovery.decodePiPairedPrompt(text, token) : undefined;
    if (paired) return { action: "transform", text: paired.userText };
  });
  pi.on("before_agent_start", (event, ctx) => {
    if (!started) return;
    const options = event.systemPromptOptions;
    options.selectedTools = select(options.selectedTools, connected);
    options.sections.agent_team_panel = connected ? (toolset?.instructions ?? "") : "";
    const instructions = provider.providerInstructions(ctx.model?.provider);
    if (instructions) options.sections.provider_panel = instructions;
    else delete options.sections.provider_panel;
    if (!paired || event.messageType !== "user" || event.prompt !== paired.userText) return;
    const { panelContext: content, reportId } = paired;
    paired = undefined;
    const customType = recovery.PI_PANEL_CONTEXT_TYPE;
    return { message: { customType, content, display: true, details: { reportId } } };
  });
  let reset: number | undefined, detail: string | undefined;
  pi.on("turn_start", () => {
    reset = detail = undefined;
  });
  pi.on("after_provider_response", ({ status, headers }) => {
    detail = undefined;
    reset = status === 429 ? headerReset(headers) : undefined;
  });
  pi.on("provider_stream_event", ({ data }) => {
    const f = object(data);
    const failed = f.type === "response.failed" ? object(f.response).error : undefined;
    const error = object(failed ?? (f.type === "error" ? (f.error ?? f) : undefined));
    const code = String(error.code ?? error.type);
    if (["usage_limit_reached", "rate_limit_exceeded", "rate_limit_error"].includes(code)) {
      detail = typeof error.message === "string" ? error.message : code;
      reset = futureReset(error.resets_at) ?? reset;
    } else reset = detail = undefined;
  });
  pi.on("message_end", ({ message }) => {
    if (!started) return;
    if (message.role === "assistant") {
      const error = message.errorMessage ?? "";
      const limited =
        (detail && error.includes(detail)) ||
        /\b(?:429|rate[ _-]limit(?:ed|_exceeded)?|usage limit|too many requests)\b/i.test(error);
      const retry = limited && !notRecoverable(error) && futureReset(reset);
      reset = detail = undefined;
      if (retry && message.stopReason === "error" && provider.allowsBoundarySteer(message.provider))
        return { message: { ...message, yaatLimitReset: retry } };
    }
    const authenticated = recovery.authenticatePiRecoveryMessage(message, token);
    if (authenticated) return { message: authenticated as typeof message };
  });
  pi.on("context", ({ messages }) => {
    const projected = recovery.projectPiRecoveryContext(messages) as typeof messages | undefined;
    return projected && { messages: projected };
  });
  pi.on("turn_end", async (event, ctx) => {
    if (!started || !ctx.model || ctx.signal?.aborted || event.outcome !== "completed") return;
    if (event.context.pendingMessages.length || !provider.allowsBoundarySteer(ctx.model.provider))
      return;
    await note({ kind: "steer", until: Date.now() + 2000 }, signal);
  });
}
