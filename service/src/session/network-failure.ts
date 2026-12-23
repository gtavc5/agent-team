import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
  acpDiagnostic,
  blocksTransportRetry,
  hasAuthOrQuotaFailure,
  proxyTransportFailure,
  type ProxyFailure,
} from "./acp/failure";
import type { DispatchedReportProbeResult, SendReceipt } from "./types";

import type { CodexErrorInfo } from "./codex-rpc";
// Pass terminal backend evidence, not a retry banner or transcript text.
export type NetworkFailureEvidence =
  | {
      backend: "pi";
      errorMessage?: string | null;
      proxyFailure?: ProxyFailure;
      diagnostics?: AssistantMessage["diagnostics"];
    }
  | { backend: "codex"; codexErrorInfo?: CodexErrorInfo | null; errorMessage?: string | null };

export type NetworkFailure = "transient" | "not-transient";

const gatewayErrors = new Set([502, 503, 504]);
const codexTransport = new Set([
  "httpConnectionFailed",
  "responseStreamConnectionFailed",
  "responseStreamDisconnected",
]);

export const CODEX_TERMINAL_SPEND_LIMITS: Readonly<Record<string, string>> = {
  sessionBudgetExceeded: "Session budget exceeded",
  apiKeySpendLimitExceeded: "API key spend limit exceeded",
  projectSpendLimitExceeded: "Project spend limit exceeded",
  organizationSpendLimitExceeded: "Organization spend limit exceeded",
  gatewaySpendLimitExceeded: "Gateway spend limit exceeded",
};

function codexTransportFailure(info: CodexErrorInfo | null | undefined): boolean {
  if (!info || typeof info !== "object") return false;
  const entries = Object.entries(info);
  if (entries.length !== 1) return false;
  const [[kind, detail]] = entries;
  if (!detail || typeof detail !== "object" || !("httpStatusCode" in detail)) return false;
  const status = detail.httpStatusCode;
  return (
    codexTransport.has(kind) &&
    (status === null ||
      (typeof status === "number" &&
        ((Number.isInteger(status) && status >= 200 && status < 300) || gatewayErrors.has(status))))
  );
}

export function isTransientTransportFailure(text: string): boolean {
  if (hasAuthOrQuotaFailure(text)) return false;
  const error = text.trimStart();
  return (
    /(?:^|[:(=\["']\s*|\b(?:connect|read|write|getaddrinfo)\s+)(?:ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|EPIPE|UND_ERR_(?:SOCKET|CONNECT_TIMEOUT|HEADERS_TIMEOUT|BODY_TIMEOUT)|ERR_STREAM_PREMATURE_CLOSE)\b/.test(
      error,
    ) ||
    /(?:^|:\s*|\b(?:connect|read|write)\s+)ECONNABORTED\b|["']code["']:\s*["']ECONNABORTED["']/.test(
      error,
    ) ||
    /(?:^|:\s*)(?:connection aborted\.?(?=$|:)|ConnectionAbortedError(?=\(|:)|\(['"]connection aborted\.['"],\s*ConnectionAbortedError\()/i.test(
      error,
    ) ||
    /(?:^|:\s*)(?:i\/o timeout|context deadline exceeded|no such host|temporary failure in name resolution)\b/i.test(
      error,
    ) ||
    /\b(?:TLS handshake (?:failed|failure|timed out|timeout|error)|socket (?:hang up|disconnected|closed unexpectedly|timed out)|(?:response )?stream (?:disconnected|closed prematurely|ended unexpectedly|reset)|connection (?:reset|refused|timed out|closed unexpectedly))\b/i.test(
      text,
    )
  );
}

export function classifyNetworkFailure(evidence: NetworkFailureEvidence): NetworkFailure {
  const message = evidence.errorMessage ?? "";
  const code =
    evidence.backend === "pi" ? acpDiagnostic(evidence.diagnostics)?.error?.code : undefined;
  if (blocksTransportRetry(code)) return "not-transient";
  if (
    evidence.backend === "codex" &&
    typeof evidence.codexErrorInfo === "string" &&
    Object.hasOwn(CODEX_TERMINAL_SPEND_LIMITS, evidence.codexErrorInfo)
  )
    return "not-transient";
  const transient =
    evidence.backend === "codex" && evidence.codexErrorInfo != null
      ? !hasAuthOrQuotaFailure(message) && codexTransportFailure(evidence.codexErrorInfo)
      : evidence.backend === "pi" && evidence.proxyFailure
        ? !hasAuthOrQuotaFailure(message) &&
          !/^Retry cancelled$/i.test(message.trim()) &&
          proxyTransportFailure(evidence.proxyFailure)
        : isTransientTransportFailure(message);
  return transient ? "transient" : "not-transient";
}

export interface ProbeDeliveryEvidence {
  result?: Pick<DispatchedReportProbeResult, "found" | "anchorMissing"> | null;
  receipt?: Pick<SendReceipt, "disposition"> | null;
  // Only set false if the sender observed that the write was never attempted.
  writeClaimed?: boolean;
}

export type ProbeDelivery = "delivered" | "definitively-undelivered" | "ambiguous";

export function classifyProbeDelivery({
  result,
  receipt,
  writeClaimed,
}: ProbeDeliveryEvidence): ProbeDelivery {
  // All evidence must refer to the same attempt. Report presence beats an
  // earlier transport outcome; history absence is never proof of rejection.
  if (result?.found === true) return result.anchorMissing === false ? "delivered" : "ambiguous";
  if (receipt?.disposition === "rejected" || (!receipt && writeClaimed === false))
    return "definitively-undelivered";
  return "ambiguous";
}
