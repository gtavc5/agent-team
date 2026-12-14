import type { AssistantMessage } from "@earendil-works/pi-ai";
import { ERROR_DIAGNOSTIC_TYPE } from "../acp-provider/constants";
import type { DispatchedReportProbeResult, SendReceipt } from "./types";
import type { ProxyFailure } from "../acp-proxy/limit-evidence";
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
// Only classes emitted for a confirmed failure before the upstream response.
const proxyTransport = new Set([
  "pre_header_eof",
  "ping_timeout",
  "connect_error",
  "h2_goaway",
  "h2_error",
  "tls_eof",
]);

function proxyTransportFailure({ status, errorClass }: ProxyFailure): boolean {
  // The breaker opens only after the proxy records confirmed transport failures.
  if (status === 503) return errorClass === "circuit_breaker";
  return status === 502 && proxyTransport.has(errorClass);
}

const codexTransport = new Set([
  "httpConnectionFailed",
  "responseStreamConnectionFailed",
  "responseStreamDisconnected",
]);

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

export function acpDiagnostic(diagnostics: AssistantMessage["diagnostics"]) {
  return Array.isArray(diagnostics)
    ? diagnostics.find((item) => item?.type === ERROR_DIAGNOSTIC_TYPE)
    : undefined;
}

export function blocksTransportRetry(code: unknown): boolean {
  return (
    code === "auth" ||
    code === "quota" ||
    code === "overflow" ||
    code === "invalid_input" ||
    code === "aborted" ||
    code === "spawn"
  );
}

export function hasAuthOrQuotaFailure(
  text: string,
  diagnostics?: AssistantMessage["diagnostics"],
): boolean {
  const code = acpDiagnostic(diagnostics)?.error?.code;
  if (code === "auth" || code === "quota") return true;
  // OAuth and token endpoints can themselves have transport failures. Reject
  // denial evidence, not the name of the operation that failed.
  if (
    /\b(?:certificate|self[- ]signed|unknown ca|cert_has_expired|err_tls_cert_altname_invalid)\b/i.test(
      text,
    )
  )
    return true;
  return /\b(?:401|402|403|407|429|unauthori[sz]ed|unauthenticated|forbidden|invalid[ -](?:grant|client)|quota|billing)\b|(?:invalid|expired|missing|incorrect|revoked)\s+(?:[\w-]+\s+){0,2}(?:credentials?|api[ -]?key|tokens?)\b|(?:credentials?|api[ -]?key|tokens?)\s+(?:(?:is|are|has)\s+)?(?:invalid|expired|missing|revoked)\b|(?:authentication|authorization)\s+(?:required|denied)\b|(?:usage|rate)[ -]?limit|too[ -]many[ -]requests|insufficient[ -]credits/i.test(
    text.replaceAll("_", " "),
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
    ) ||
    // Go net/http surfaced Windows Winsock dial failures verbatim through
    // localharness_external.exe / agy_acp_server.exe.
    /\bconnectex:\s*(?:A connection attempt failed because the connected party did not properly respond after a period of time|No connection could be made because the target machine actively refused it)\b/i.test(
      text,
    ) ||
    /\b(?:wsarecv|wsasend):\s+(?:An existing connection was forcibly closed by the remote host|An established connection was aborted)\b/i.test(
      text,
    ) ||
    /\bdial tcp\b.*:\s+i\/o timeout\b/i.test(text)
  );
}

export function classifyNetworkFailure(evidence: NetworkFailureEvidence): NetworkFailure {
  const message = evidence.errorMessage ?? "";
  const code =
    evidence.backend === "pi" ? acpDiagnostic(evidence.diagnostics)?.error?.code : undefined;
  if (blocksTransportRetry(code)) return "not-transient";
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
