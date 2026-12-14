import type { AssistantMessage } from "@earendil-works/pi-ai";
import { bypassLoopbackProxy } from "../../config/runtime";
import { performance } from "node:perf_hooks";
import { ACP, ACP_PREPARE_STEP } from "../../acp-provider/constants";
import { inspectAcpRuntime } from "../../acp-provider/agy";
import { propagateAgyLogout } from "../../acp-provider/auth";
import type { CcpaObservation, CcpaOperation, ProxyFailure } from "../../acp-proxy/limit-evidence";
import type { CcpaProxy } from "../../acp-proxy/proxy";
import { futureReset, notRecoverable } from "../../quota/reset";
import {
  acpDiagnostic,
  blocksTransportRetry,
  hasAuthOrQuotaFailure,
  isTransientTransportFailure,
} from "../network-failure";
import type { UsageRecorder } from "../usage-observation";

const instructions = [
  "When pi_panel_tool is available on pi-bridge, use its describe and call actions to access the panel tools listed there.",
  "For Pi delegation, use `subagent` as `pi_subagent` on pi-bridge (`mcp_pi-bridge_pi_subagent` or via `pi_panel_tool` when listed there) instead of native `invoke_subagent`.",
  "You MUST NOT call `ask_question`. The panel cannot answer ACP elicitation requests, so calling it can stall or drop the interaction. Use pi_ask_questions on the pi-bridge MCP server for blocking decisions and authorization. If unavailable, ask clearly in plain text and end your turn. Wait for an explicit answer before dependent actions.",
  "You MUST NOT use `schedule` (one-shot timers or `IsDaemon=false` cron polling), or wait or poll in the background to keep the current ACP turn open for external results such as CI, builds, deployments, or long commands. While an ACP turn stays open, the panel locks the session's message queue, blocking user follow-ups and worker reports, and does not surface native timer state. Report the current status and end your turn to return control. If you are the project lead and ongoing waiting or follow-up is authorized, hand it off to a worker via `start_session` or `manage_session` with action message and end your turn; the panel delivers the worker's result asynchronously.",
].join("\n\n");

export const providerInstructions = (id?: string) => (id === ACP ? instructions : undefined);
export const allowsBoundarySteer = (id: string, acpBoundarySteer: boolean) =>
  id !== ACP || acpBoundarySteer;

function atReceipt(failure: ProxyFailure) {
  return failure.status === 503
    ? { ...failure, deadline: performance.now() + failure.retryAfterMs }
    : failure;
}

type ObservedFailure = ReturnType<typeof atReceipt>;
type TurnObservation = Exclude<CcpaObservation, ProxyFailure> | ObservedFailure;
export type PiFailure = {
  raw: string;
  content: string;
  proxyFailure?: ProxyFailure;
  diagnostics?: AssistantMessage["diagnostics"];
};
type AcpClassification =
  | { resetsAt: number | undefined; error?: never }
  | { error: string; refusalText: string; localTransport?: true; resetsAt?: never };

export class PiProviderAdapter {
  private route?: ReturnType<CcpaProxy["registerSession"]>;
  private turn?: {
    model: string;
    primaryModels: Set<string>;
    admitted: number;
    observed: number;
    onRetry?: (content: string) => void;
    proxyBanner?: boolean;
    observation?: TurnObservation;
    decoding?: { request: number; drained: Promise<void> };
  };
  private metadata = new Map<CcpaOperation, { failure?: ObservedFailure }>();
  private readinessError: () => string | undefined = () => undefined;

  explain(error: string) {
    return this.diagnose(error).content;
  }

  diagnose(error: string, diagnostics?: AssistantMessage["diagnostics"]): PiFailure {
    const raw = { raw: error, content: error, diagnostics };
    const diagnostic = acpDiagnostic(diagnostics);
    const code = diagnostic?.error?.code;
    if (blocksTransportRetry(code)) {
      const summary = diagnostic?.details?.summary;
      return code === "auth" && typeof summary === "string" && summary
        ? { ...raw, content: `${error}\n${summary}` }
        : raw;
    }
    // agy appends stderr on the same line after the timeout duration, or on later lines.
    const prefix = error.split(/(?<=\dms):\s|[\r\n]/, 1)[0];
    const primary = code !== undefined && this.turn?.observation?.kind === "proxy_error";
    if (
      hasAuthOrQuotaFailure(prefix) ||
      notRecoverable(prefix) ||
      /\b(?:429|quota|authentication|resource[_ ]exhausted|(?:rate|usage)[_ -]limit(?:ed)?)\b/i.test(
        prefix,
      )
    )
      return raw;

    const timeout = /\bAntigravity ACP session\/prompt timed out: no progress for \d+ms$/i.test(
      prefix,
    );
    const reported =
      timeout || /\bstreamGenerateContent failed\b/i.test(prefix)
        ? "streamGenerateContent"
        : /\bfetchAvailableModels failed\b/i.test(prefix)
          ? "fetchAvailableModels"
          : /\bretrieveUserQuotaSummary failed\b/i.test(prefix)
            ? "retrieveUserQuotaSummary"
            : /\bloadCodeAssist failed\b/i.test(prefix)
              ? "loadCodeAssist"
              : undefined;
    const unknownModel = !reported && /\bUnknown model ID\b/i.test(prefix);
    const operation = reported ?? (primary && !unknownModel ? "streamGenerateContent" : undefined);
    if (!operation && !unknownModel) return raw;
    const observation = unknownModel
      ? (this.metadata.get("loadCodeAssist")?.failure ??
        this.metadata.get("fetchAvailableModels")?.failure)
      : operation === "streamGenerateContent"
        ? this.turn?.observation
        : this.metadata.get(operation!)?.failure;
    if (
      observation?.kind !== "proxy_error" ||
      (unknownModel
        ? observation.operation !== "loadCodeAssist" &&
          observation.operation !== "fetchAvailableModels"
        : observation.operation !== operation)
    )
      return raw;
    const status =
      /\b(?:HTTP(?:\/\d(?:\.\d)?)?\s+|status(?: code)?[ :=]+|failed:\s*)([45]\d\d)\b/i.exec(prefix);
    if (status && Number(status[1]) !== observation.status) return raw;
    const diagnosed = (diagnosis: string): PiFailure => ({
      ...raw,
      content: timeout ? `${diagnosis}\n${error}` : `${error}. ${diagnosis}`,
      proxyFailure: this.turn ? observation : undefined,
    });

    if (observation.status === 503) {
      const remainingSec = Math.ceil((observation.deadline - performance.now()) / 1000);
      const wait = remainingSec > 0 ? ` Retry after ${remainingSec}s.` : "";
      const detail = `YAAT's local proxy paused retries for ${observation.operation} (HTTP 503, circuit breaker). No upstream connection was attempted.${wait}`;
      return diagnosed(unknownModel ? `agy reported Unknown model ID because ${detail}` : detail);
    }
    const reasons: Record<string, string> = {
      pre_header_eof: "upstream closed before response headers",
      ping_timeout: "upstream ping timed out",
      connect_error: "upstream connection failed",
      h2_goaway: "upstream closed the HTTP/2 session before response headers",
      h2_error: "upstream HTTP/2 request failed before response headers",
      tls_eof: "upstream TLS connection closed",
      upstream_error: "upstream request failed before response headers",
      proxy_error: "local proxy failed before sending response headers",
    };
    const reason = reasons[observation.errorClass] ?? observation.errorClass;
    return diagnosed(
      unknownModel
        ? `agy reported Unknown model ID because YAAT's local proxy failed ${observation.operation} (HTTP 502: ${reason}).`
        : `YAAT proxy HTTP 502 for ${observation.operation}: ${reason}.`,
    );
  }

  constructor(private readonly proxy?: Pick<CcpaProxy, "url" | "registerSession">) {}

  bind(
    env: NodeJS.ProcessEnv,
    entry?: string,
    catalogOnly = false,
    usage?: { piSessionId: string; workspaceId?: string; record: UsageRecorder["recordUsage"] },
  ) {
    this.dispose();
    this.readinessError = () => {
      try {
        if (entry) propagateAgyLogout(env);
      } catch {
        return "Cannot synchronize agy logout. Check the host and private ACP home permissions.";
      }
      return inspectAcpRuntime(env).error;
    };
    // Keep Pi offline during bootstrap when ACP is broken so startup does not hang probing it.
    if (entry && this.readinessError()) env.PI_OFFLINE = "1";
    if (entry) env.YAAT_PI_ANTIGRAVITY_ENTRY = entry;
    else delete env.YAAT_PI_ANTIGRAVITY_ENTRY;
    bypassLoopbackProxy(env);

    if (!this.proxy || env.AGY_ACP_CCPA_BASE_URL !== undefined) return;
    if (!catalogOnly)
      this.route = this.proxy.registerSession(
        (operation) => {
          if (operation !== "streamGenerateContent") {
            // A retry may still be in flight when ACP reports the previous failure.
            // Late completions update only their own request, even across begin().
            const request = { failure: this.metadata.get(operation)?.failure };
            this.metadata.set(operation, request);
            return (observation) => {
              request.failure =
                observation.kind === "proxy_error" ? atReceipt(observation) : undefined;
            };
          }
          const turn = this.turn;
          if (!turn) return;
          const request = ++turn.admitted;
          return (observation) => {
            // Sidecars share the session route. Only a newer primary request can
            // supersede a primary result, even when responses arrive out of order.
            if (
              turn !== this.turn ||
              request < turn.observed ||
              observation.kind === "quota" ||
              !turn.primaryModels.has(observation.model)
            )
              return;
            if (request > turn.observed) {
              turn.decoding = undefined;
              // Starting a probe fences late callbacks but has no result of its own yet.
              if (observation.kind !== "probing" || turn.observation?.kind !== "proxy_error")
                turn.observation = undefined;
              turn.observed = request;
            }
            // Headers on the same probe now supersede the previous proxy failure.
            if (observation.kind === "streaming") turn.observation = undefined;
            if (observation.kind === "proxy_error" || observation.kind === "probing") {
              turn.proxyBanner = true;
              turn.onRetry?.(
                observation.kind === "probing"
                  ? "YAAT is reconnecting to the upstream service."
                  : observation.status === 503
                    ? "YAAT paused upstream requests (HTTP 503). Waiting for a retry."
                    : "YAAT proxy request failed (HTTP 502). Waiting for a retry.",
              );
            } else if (
              turn.proxyBanner &&
              (observation.kind === "streaming" ||
                observation.kind === "response" ||
                observation.kind === "rejected")
            ) {
              turn.proxyBanner = false;
              turn.onRetry?.("");
            }
            if (observation.kind === "streaming" || observation.kind === "probing") return;
            if (observation.kind === "decoding") {
              if (!turn.decoding || turn.decoding.request <= request) {
                const decoding = { request, drained: observation.drained };
                turn.decoding = decoding;
                void decoding.drained.then(() => {
                  if (turn.decoding === decoding) turn.decoding = undefined;
                });
              }
              return;
            }
            if (turn.decoding && turn.decoding.request <= request) turn.decoding = undefined;
            turn.observation =
              observation.kind === "proxy_error" ? atReceipt(observation) : observation;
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

  begin(
    provider?: string,
    model?: string,
    variants: readonly string[] = [],
    onRetry?: (content: string) => void,
  ) {
    this.metadata.clear();
    this.turn =
      provider === ACP && model
        ? { model, primaryModels: new Set([model, ...variants]), admitted: 0, observed: 0, onRetry }
        : undefined;
  }

  retry() {
    // Pi emits auto_retry_start before the backoff and before the next run starts.
    // Replace the admission owner so late completions cannot cross that boundary.
    this.metadata.clear();
    if (this.turn) {
      const { model, primaryModels, onRetry } = this.turn;
      this.turn = { model, primaryModels, admitted: 0, observed: 0, onRetry };
    }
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

  get draining() {
    return this.turn?.decoding?.drained;
  }

  classify(message: AssistantMessage): AcpClassification | undefined {
    const observation = this.turn?.observation;
    if (message.provider !== ACP || (this.turn && message.model !== this.turn.model)) return;
    const code = acpDiagnostic(message.diagnostics)?.error?.code;
    if (code !== "quota" && blocksTransportRetry(code)) return;
    if (observation?.kind === "response" && observation.limited && message.stopReason === "error")
      return { resetsAt: futureReset(observation.resetsAt) };

    // Pi reports cumulative usage across tool steps, including on a swallowed final rejection.
    if (message.stopReason !== "stop") return;
    if (!Array.isArray(message.content) || message.content.some((b) => b.type === "toolCall"))
      return;
    if (observation?.kind === "interrupted")
      return {
        error:
          "Antigravity ACP stream interrupted (upstream read failed before the reply completed).",
        refusalText: "",
      };
    const text = message.content
      .filter((b) => b.type === "text")
      .map((b) => b.text)
      .join("");
    if (observation?.kind === "rejected") {
      if (observation.streamMessage && !text.endsWith(observation.streamMessage)) return;
      return {
        error: observation.streamMessage
          ? `Antigravity ACP stream interrupted (API ${observation.status} inside HTTP 200).`
          : `Antigravity ACP request failed (HTTP ${observation.status}).`,
        refusalText: observation.streamMessage ?? text,
      };
    }
    // A wedged local harness can report a transport failure after HTTP 200,
    // with no matching failure at the proxy. Plain text alone never authorizes replay.
    const harnessError = text.trim();
    if (
      /^Agent execution error:\s+/.test(harnessError) &&
      isTransientTransportFailure(harnessError)
    )
      return { error: harnessError, refusalText: text, localTransport: true };
  }

  end() {
    this.metadata.clear();
    this.turn = undefined;
  }

  dispose() {
    this.end();
    this.route?.dispose();
    this.route = undefined;
  }
}

const CLAUDE_AND_GPT_MODELS = /^claude\s+and\s+gpt(?:\s+models)?$/i;

export const normalizeAcpGroupName = (name: string): string =>
  CLAUDE_AND_GPT_MODELS.test(name.trim()) ? "Claude" : name;

export function normalizeAcpNamedItems<T extends { name: string }>(items: readonly T[]): T[] {
  const seen = new Set(items.map((item) => item.name));
  return items.map((item) => {
    const name = normalizeAcpGroupName(item.name);
    if (name === item.name || seen.has(name)) return item;
    seen.add(name);
    return { ...item, name };
  });
}
