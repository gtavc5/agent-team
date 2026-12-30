import { useEffect, useRef, useState } from "react";
import type {
  BrowserBridgeState,
  BrowserBridgeStatus as BrowserBridgeStatusPayload,
} from "../../../shared/browser-bridge";
import { CopyButton } from "../ui/CopyButton";
import { Icon, type IconName } from "../ui/Icon";

const STATE_META: Record<
  BrowserBridgeState,
  { label: string; icon: IconName; tone: "ok" | "warn" | "error" | "muted" }
> = {
  connected: { label: "Connected", icon: "check", tone: "ok" },
  waiting_for_approval: { label: "Waiting for approval", icon: "clock", tone: "warn" },
  approval_denied: { label: "Approval denied", icon: "alert", tone: "warn" },
  waiting_for_chrome: { label: "Waiting for browser", icon: "alert", tone: "warn" },
  waiting_for_client: { label: "Waiting for client", icon: "clock", tone: "muted" },
  bind_failed: { label: "Bind failed", icon: "alert", tone: "error" },
  unconfigured: { label: "Unconfigured", icon: "info", tone: "muted" },
};

function isBridgeStatus(value: unknown): value is BrowserBridgeStatusPayload {
  if (!value || typeof value !== "object") return false;
  const row = value as Record<string, unknown>;
  return (
    typeof row.state === "string" &&
    row.state in STATE_META &&
    typeof row.configured === "boolean" &&
    typeof row.detail === "string"
  );
}

export function BrowserBridgePanel({
  connected,
  refreshKey,
  onLoadingChange,
}: {
  connected: boolean;
  refreshKey: number;
  onLoadingChange: (loading: "initial" | "refresh" | null) => void;
}) {
  const [status, setStatus] = useState<BrowserBridgeStatusPayload | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const previousRefresh = useRef(refreshKey);

  useEffect(() => {
    const manual = refreshKey !== previousRefresh.current;
    previousRefresh.current = refreshKey;
    if (!connected) {
      setStatus(null);
      setError("Server offline");
      setLoading(false);
      onLoadingChange(null);
      return;
    }
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    onLoadingChange(manual ? "refresh" : "initial");
    let timer: number;
    async function poll() {
      try {
        const res = await fetch("api/browser-bridge/status", {
          signal: controller.signal,
          cache: "no-store",
        });
        const body: unknown = res.ok ? await res.json() : null;
        if (controller.signal.aborted) return;
        if (!isBridgeStatus(body)) throw new Error("Invalid bridge status");
        setStatus(body);
        setError(null);
      } catch {
        if (!controller.signal.aborted) {
          setStatus(null);
          setError("Browser bridge status unavailable");
        }
      } finally {
        if (!controller.signal.aborted) {
          setLoading(false);
          onLoadingChange(null);
          timer = window.setTimeout(() => void poll(), 2600);
        }
      }
    }
    void poll();
    return () => {
      window.clearTimeout(timer);
      controller.abort();
      onLoadingChange(null);
    };
  }, [connected, refreshKey, onLoadingChange]);

  if (loading && !status) {
    return (
      <div className="browser-bridge-body">
        <p className="browser-bridge-detail" role="status">
          Checking browser bridge...
        </p>
      </div>
    );
  }

  if (error || !status) {
    return (
      <div className="browser-bridge-body">
        <p className="browser-bridge-detail browser-bridge-tone-error" role="status">
          {error ?? "Browser bridge status unavailable"}
        </p>
      </div>
    );
  }

  const meta = STATE_META[status.state];
  const endpointSummary = status.port
    ? `127.0.0.1:${status.port}`
    : status.configuredPort
      ? `port ${status.configuredPort}`
      : null;

  return (
    <div className="browser-bridge-body">
      <div className="browser-bridge-summary" role="status">
        <span className={`browser-bridge-state browser-bridge-tone-${meta.tone}`}>
          <Icon name={meta.icon} />
          <span>{meta.label}</span>
        </span>
        {endpointSummary && (
          <span className="browser-bridge-meta tnum clip" title={endpointSummary}>
            {endpointSummary}
            {status.transport ? ` (${status.transport})` : ""}
          </span>
        )}
      </div>
      <p className="browser-bridge-detail">{status.detail}</p>
      {status.tabs && status.tabs.state !== "unavailable" && (
        <p className="browser-bridge-next">
          Tabs ·{" "}
          {status.tabs.state === "connected"
            ? "Connected"
            : status.tabs.state === "reload_required"
              ? "Reload required"
              : "Optional · Not connected"}
        </p>
      )}
      {status.bindError && (
        <p className="browser-bridge-error tnum">
          {status.bindError.code ? `${status.bindError.code}: ` : ""}
          {status.bindError.message}
        </p>
      )}
      {status.nextStep && <p className="browser-bridge-next">{status.nextStep}</p>}
      {status.scriptPath && (
        <div className="browser-bridge-actions">
          <a
            className="btn-ghost browser-bridge-download"
            href={status.scriptPath}
            download={status.scriptFilename ?? "yaat-browser-bridge.mjs"}
          >
            <Icon name="download" />
            <span>Download script</span>
          </a>
        </div>
      )}
      {status.connectCommand && (
        <div className="browser-bridge-command-block">
          <div className="browser-bridge-command-head">
            <span>Install &amp; start (Ctrl-C to stop)</span>
            <CopyButton
              label="Copy connect command"
              className="browser-bridge-copy"
              text={() => status.connectCommand!}
              source={status.connectCommand}
            />
          </div>
          <pre className="browser-bridge-cmd">
            <code>{status.connectCommand}</code>
          </pre>
        </div>
      )}
    </div>
  );
}
