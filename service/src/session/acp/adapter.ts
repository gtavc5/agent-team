import type { AssistantMessage, TextContent } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { bypassLoopbackProxy } from "../../config/runtime";
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { label, observedAt, type QuotaSnapshot } from "../../quota/schema";
import { ACP, ACP_PREPARE_STEP, inspectAcpRuntime, login } from "./auth";
import type { CcpaObservation } from "../../acp-proxy/limit-evidence";
import type { CcpaProxy } from "../../acp-proxy/proxy";
import { futureReset } from "../../quota/reset";
import type { UsageRecorder } from "../usage-observation";

const instructions = [
  "You MUST NOT call `ask_question`. The panel cannot answer ACP elicitation requests, so calling it can stall or drop the interaction. Use pi_ask_questions on the pi-bridge MCP server for blocking decisions and authorization. If unavailable, ask clearly in plain text and end your turn. Wait for an explicit answer before dependent actions.",
  "You MUST NOT use `schedule` (one-shot timers or `IsDaemon=false` cron polling), or wait or poll in the background to keep the current ACP turn open for external results such as CI, builds, deployments, or long commands. While an ACP turn stays open, the panel locks the session's message queue, blocking user follow-ups and worker reports, and does not surface native timer state. Report the current status and end your turn to return control. If you are the project lead and ongoing waiting or follow-up is authorized, hand it off to a worker via `start_session` or `message_session` and end your turn; the panel delivers the worker's result asynchronously.",
].join("\n\n");

// agy_acp_server reports a wedged loopback bridge as ordinary assistant text
// with stopReason "stop" (ccpa-proxy's last observation is then HTTP 200).
// Anchor on the harness error prefix and require a transport/request signature
// so ordinary assistant prose quoting "Agent execution error" never matches.
const acpTransportError =
  /^Agent execution error:\s+(?:doRequest:\s+error sending request:|.*\b(?:dial tcp\b|connectex:|wsarecv:|wsasend:|error sending request:))/;

export const providerInstructions = (id?: string) => (id === ACP ? instructions : undefined);
// ACP manages its own multi-step agent loop behind a single Pi request, so Pi-level boundary
// steering cannot safely interleave user messages mid-turn.
export const allowsBoundarySteer = (id?: string) => id !== ACP;

export class PiProviderAdapter {
  private route?: ReturnType<CcpaProxy["registerSession"]>;
  private turn?: { model: string; observation?: CcpaObservation };
  private readinessError: () => string | undefined = () => undefined;

  explain(error: string) {
    return this.turn && /authentication required|no saved google login/i.test(error)
      ? `Antigravity ACP authentication failed. ${login}`
      : error;
  }

  constructor(private readonly proxy?: Pick<CcpaProxy, "url" | "registerSession">) {}

  bind(
    env: NodeJS.ProcessEnv,
    cwd: string,
    entry?: string,
    error?: string,
    catalogOnly = false,
    usage?: { piSessionId: string; workspaceId?: string; record: UsageRecorder["recordUsage"] },
  ) {
    this.dispose();
    const missing = `Antigravity ACP runtime is not ready. ${ACP_PREPARE_STEP}`;
    this.readinessError = () => error ?? (inspectAcpRuntime(env, cwd).ready ? undefined : missing);
    // Keep Pi offline during bootstrap when ACP is broken so startup does not hang probing it.
    if (entry && this.readinessError()) env.PI_OFFLINE = "1";
    if (entry) env.YAAT_PI_ANTIGRAVITY_ENTRY = entry;
    else delete env.YAAT_PI_ANTIGRAVITY_ENTRY;
    bypassLoopbackProxy(env);

    if (!this.proxy || env.AGY_ACP_CCPA_BASE_URL !== undefined) return;
    if (!catalogOnly)
      this.route = this.proxy.registerSession(
        (operation) => {
          if (operation !== "streamGenerateContent" || !this.turn) return;
          const active: typeof this.turn = { model: this.turn.model };
          this.turn = active;
          return (observation) => {
            if (observation.kind === "quota" || observation.model !== active.model) return;
            if (this.turn === active) active.observation = observation;
          };
        },
        usage && {
          activeModel: () => this.turn?.model,
          record: ({ reqId, ...counts }) =>
            usage.record({
              ...counts,
              source: "acp",
              channel: ACP,
              unit: "inference",
              sessionId: usage.piSessionId,
              piSessionId: usage.piSessionId,
              workspaceId: usage.workspaceId,
              id: `monitor:${reqId}`,
              price: { kind: "unpriced", usd: null },
            }),
        },
      );
    env.AGY_ACP_CCPA_BASE_URL = this.route?.url ?? this.proxy.url;
  }

  begin(provider?: string, model?: string) {
    this.turn = provider === ACP && model ? { model } : undefined;
  }

  preflight(input: string, model?: string) {
    const [command, arg, value] = input.split(/\s+/);
    if ([`/${ACP}`, "/gemini-acp"].includes(command)) {
      if (["setup", "qualify", "update", "update-runtime"].includes(arg)) return ACP_PREPARE_STEP;
      if (["permissions", "tool-activity"].includes(arg) || (arg === "updates" && value))
        return "Antigravity ACP permissions and runtime update policy are managed by YAAT. Configure [pi.acp] and restart YAAT.";
      return arg === "quota" ? this.readinessError() : undefined;
    }
    if (command !== "/quota" && model?.startsWith(`${ACP}/`)) return this.readinessError();
  }

  classify(
    message: AssistantMessage,
  ): { resetsAt?: number; error?: string; recycle?: boolean } | undefined {
    const observation = this.turn?.observation;
    if (observation) {
      if (message.provider !== ACP || message.model !== this.turn?.model) return;
      if (observation.kind === "response" && observation.limited && message.stopReason === "error")
        return { resetsAt: futureReset(observation.resetsAt) };
      // ACP can swallow upstream HTTP rejections into a normal "stop" message.
      if (observation.kind === "rejected") {
        if (message.stopReason !== "stop" || !message.usage) return;
        const { input, output, totalTokens, cacheRead, cacheWrite, reasoning = 0 } = message.usage;
        if (![input, output, totalTokens, cacheRead, cacheWrite, reasoning].every((n) => n === 0))
          return;
        if (Array.isArray(message.content) && !message.content.some((b) => b.type === "toolCall"))
          return { error: `Antigravity ACP request failed (HTTP ${observation.status}).` };
        return;
      }
    }
    // A transport failure can arrive after a normal HTTP 200 observation (or
    // with no observation at all) because agy_acp_server never lets ccpa-proxy
    // see the failed request. Match only a terminal harness error with no tool
    // calls; PiSession then recycles the process and resumes from its file.
    if (
      message.provider !== ACP ||
      (this.turn && message.model !== this.turn.model) ||
      message.stopReason !== "stop" ||
      !Array.isArray(message.content) ||
      message.content.some((b) => b.type === "toolCall")
    )
      return;
    const text = message.content
      .filter((b): b is TextContent => b.type === "text")
      .map((b) => b.text)
      .join("")
      .trim();
    if (acpTransportError.test(text)) return { error: text, recycle: true };
  }

  dispose() {
    this.turn = undefined;
    this.route?.dispose();
    this.route = undefined;
  }
}

export async function registerAcpChildExtension(root: string | undefined, sessionId: string) {
  const entry = process.env.YAAT_PI_ANTIGRAVITY_ENTRY;
  if (!root || !entry) return;
  const module = pathToFileURL(path.join(root, "bundle/required-child-extensions.js"));
  const options = { sessionId, extensions: [{ id: ACP, path: fs.realpathSync(entry) }] };
  type Register = (opts: typeof options) => { dispose(): void };
  const api = (await import(module.href)) as { registerRequiredChildExtensions: Register };
  return api.registerRequiredChildExtensions(options);
}

const bucket = z.object({
  window: label,
  remainingFraction: z.number().min(0).max(1),
  resetTime: z.string().max(48).optional(),
});
const group = z.object({ displayName: label, buckets: z.array(bucket).max(16) });
const reply = z.object({
  ok: z.literal(true),
  quota: z.object({ at: observedAt, groups: z.array(group).min(1).max(32) }),
});

type AcpQuotaContext = Pick<ExtensionContext, "modelRegistry"> & Pick<ExtensionAPI, "events">;

export const antigravityAdapter = {
  id: ACP,
  isConfigured: (ctx: AcpQuotaContext) => Boolean(ctx.modelRegistry.getProvider(ACP)),
  async fetchQuota(ctx: AcpQuotaContext): Promise<QuotaSnapshot> {
    if (!inspectAcpRuntime().ready) throw new Error(ACP_PREPARE_STEP);
    const raw = await new Promise<unknown>((resolve) =>
      ctx.events.emit(`${ACP}:quota:request`, { reply: resolve }),
    );
    const { at, groups } = reply.parse(raw).quota;
    const samples = groups
      .filter((g) => g.buckets.length)
      .map(({ displayName: name, buckets }) => {
        const windows = buckets.map(({ window: label, remainingFraction, resetTime }) => ({
          label,
          usedPct: Math.round(100 * (1 - remainingFraction)),
          ...(resetTime && { resetsAt: Date.parse(resetTime) }),
        }));
        return { name, windows };
      });
    return { provider: ACP, observedAt: at, availability: "available", groups: samples };
  },
};
