import { useLocaleOverride, setLocaleOverride } from "../ui/i18n/core";
import { tWorkspace, useWorkspaceT } from "../ui/i18n/workspace";
import { t } from "../ui/i18n/chat";
import { useEffect, useId, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import type { SystemStatus } from "../domain/client";
import { formatBytes } from "../ui/format";
import { Icon } from "../ui/Icon";
import { SidebarDisclosure } from "./SidebarDisclosure";
import { quotaTone } from "./quota";
import { usePush } from "./usePush";

interface ThemeController {
  get: () => "light" | "dark";
  subscribe: (listener: () => void) => () => void;
  toggle: () => void;
}

declare global {
  interface Window {
    // Installed synchronously by index.html, not by isolated component mounts.
    yaatTheme?: ThemeController;
  }
}

function ThemeToggle({ controller }: { controller: ThemeController }) {
  const tr = useWorkspaceT();
  const dark = useSyncExternalStore(controller.subscribe, controller.get) === "dark";
  return (
    <button
      type="button"
      aria-label={tr("darkTheme")}
      aria-pressed={dark}
      title={tr("darkTheme")}
      onClick={controller.toggle}
    >
      <Icon name={dark ? "moon" : "sun"} />
    </button>
  );
}

const STATUS_COLORS = { danger: "var(--error)", warn: "var(--warning)", normal: "var(--accent)" };

function StatusBar({ label, pct, extra }: { label: string; pct: number; extra?: string }) {
  return (
    <div className="status-item">
      <span className="clip status-label">{label}</span>
      <span className="status-value">
        <span
          className="status-bar"
          role="progressbar"
          aria-label={label}
          aria-valuenow={pct}
          aria-valuemin={0}
          aria-valuemax={100}
        >
          <span
            className="status-bar-fill"
            style={{ width: `${pct}%`, background: STATUS_COLORS[quotaTone(pct)] }}
          />
        </span>
        <span className="status-pct" title={extra}>
          {extra && <span className="status-full">{extra}</span>}
          <span className={extra ? "status-compact" : undefined}>{pct}%</span>
        </span>
      </span>
    </div>
  );
}

export function SystemStatusPanel({ status }: { status: SystemStatus }) {
  const tr = useWorkspaceT();
  const memPct = Math.round((status.memUsed / status.memTotal) * 100);

  return (
    <div className="system-status-panel">
      <div className="system-status-grid">
        <StatusBar label={tr("cpuLabel")} pct={status.cpuUsage} />
        <StatusBar
          label={tr("memLabel")}
          pct={memPct}
          extra={`${formatBytes(status.memUsed)} / ${formatBytes(status.memTotal)}`}
        />
      </div>
    </div>
  );
}

const SNAPSHOT_FEEDBACK = {
  saving: "savingSnapshot",
  saved: "savedSnapshot",
  error: "failedSnapshot",
} as const;

type SnapshotState = { phase: "idle" | "saving-dismissed" | keyof typeof SNAPSHOT_FEEDBACK };

function visibleDebugStatus(snapshot: SnapshotState, push: ReturnType<typeof usePush>["status"]) {
  const { phase } = snapshot;
  if (phase !== "idle" && phase !== "saving-dismissed") {
    return { source: "snapshot", text: tWorkspace(SNAPSHOT_FEEDBACK[phase]), tone: phase } as const;
  }
  return push && ({ source: "push", ...push } as const);
}

export function SidebarDebug({
  connected,
  sidebarOpen,
  systemStatus,
  onCreate,
  onCreateProject,
  onUsage,
  onReplayDemo,
  onDebugSnapshot,
  children,
}: {
  connected: boolean;
  sidebarOpen: boolean;
  systemStatus: SystemStatus | null;
  onCreate: () => void;
  onCreateProject?: () => void;
  onUsage: () => void;
  onReplayDemo: () => void;
  onDebugSnapshot: () => void | Promise<unknown>;
  children: ReactNode;
}) {
  const tr = useWorkspaceT();
  const push = usePush(connected);
  const debug = new URLSearchParams(window.location.search).get("debug") === "1";
  const localeOverride = useLocaleOverride();
  const [debugOpen, setDebugOpen] = useState(debug);
  const [health, setHealth] = useState<"unknown" | "healthy" | "unhealthy">("unknown");
  const [snapshot, setSnapshot] = useState<SnapshotState>({ phase: "idle" });
  const snapshotUpload = useRef<symbol | null>(null);
  const debugId = useId();
  const debugTrigger = useRef<HTMLButtonElement>(null);
  const debugStrip = useRef<HTMLDivElement>(null);
  const previousSidebarOpen = useRef(sidebarOpen);
  useEffect(
    () => () => {
      snapshotUpload.current = null;
    },
    [],
  );
  useEffect(() => {
    if (snapshot.phase !== "saved" && snapshot.phase !== "error") return;
    const timer = setTimeout(
      () => setSnapshot((current) => (current === snapshot ? { phase: "idle" } : current)),
      snapshot.phase === "error" ? 5000 : 3000,
    );
    return () => clearTimeout(timer);
  }, [snapshot]);
  useEffect(() => {
    setHealth("unknown");
    if (!connected) return;
    let request: AbortController | undefined;
    const check = async () => {
      request?.abort();
      const controller = (request = new AbortController());
      let health: "healthy" | "unhealthy" = "unhealthy";
      try {
        const response = await fetch("api/diagnostics", { signal: controller.signal });
        const report: unknown = response.ok ? await response.json() : null;
        health =
          !!report &&
          typeof report === "object" &&
          "issues" in report &&
          Array.isArray(report.issues) &&
          report.issues.every(
            (issue: unknown) =>
              !!issue &&
              typeof issue === "object" &&
              "severity" in issue &&
              issue.severity === "info",
          )
            ? "healthy"
            : "unhealthy";
      } catch {
        // An unavailable report must not hide the diagnostics attention indicator.
      }
      if (!controller.signal.aborted) setHealth(health);
    };
    void check();
    // Model/account readiness can change without reconnecting the socket.
    const timer = setInterval(() => void check(), 60_000);
    return () => {
      clearInterval(timer);
      request?.abort();
    };
  }, [connected]);
  useEffect(() => {
    if (previousSidebarOpen.current && !sidebarOpen) setDebugOpen(false);
    previousSidebarOpen.current = sidebarOpen;
  }, [sidebarOpen]);
  useEffect(() => {
    if (!debugOpen) return;
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      const strip = debugStrip.current;
      if (!strip || getComputedStyle(strip).display === "none") return;
      setDebugOpen(false);
      debugTrigger.current?.focus();
    };
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("keydown", escape);
    };
  }, [debugOpen]);

  const dismissSnapshotStatus = () => {
    // A push action takes over the feedback, not the in-flight upload guard.
    setSnapshot(({ phase }) => ({
      phase: phase === "saving" || phase === "saving-dismissed" ? "saving-dismissed" : "idle",
    }));
  };
  const saveSnapshot = () => {
    if (snapshotUpload.current) return;
    // Guard synchronously, before the button's disabled state can render.
    const upload = (snapshotUpload.current = Symbol());
    push.clearStatus();
    setSnapshot({ phase: "saving" });
    let pending: Promise<unknown>;
    try {
      pending = Promise.resolve(onDebugSnapshot());
    } catch (err) {
      pending = Promise.reject(err instanceof Error ? err : new Error(String(err)));
    }
    const settle = (phase: "saved" | "error") => {
      if (snapshotUpload.current !== upload) return;
      snapshotUpload.current = null;
      setSnapshot((current) => ({ phase: current.phase === "saving" ? phase : "idle" }));
    };
    // Rejection must not close the strip; inline status and App toast surface it.
    void pending.then(
      () => settle("saved"),
      () => settle("error"),
    );
  };
  const toggleDebug = () => setDebugOpen((v) => !v);
  const diagnosticsState = !connected ? "offline" : health === "unhealthy" ? "unhealthy" : null;
  const triggerAbnormal = diagnosticsState !== null && !debugOpen;
  const triggerLabel = triggerAbnormal
    ? tr("debugToolsStatus", { state: tr(diagnosticsState) })
    : tr("debugTools");
  const diagnosticsLabel = diagnosticsState
    ? tr("diagnosticsStatus", { state: tr(diagnosticsState) })
    : tr("serviceDiagnostics");
  const snapshotBusy = snapshot.phase === "saving" || snapshot.phase === "saving-dismissed";
  const status = visibleDebugStatus(snapshot, push.status);
  return (
    <>
      <div className="sidebar-header">
        <span className="sidebar-title clip">
          <span>{tr("workspaces")}</span>{" "}
          {!connected && <span className="disconnected">{tr("offline")}</span>}
        </span>
        <span className="sidebar-actions">
          <button
            type="button"
            className="sidebar-push"
            aria-label={tr("notifications")}
            aria-pressed={push.subscribed}
            aria-disabled={push.unavailable || push.busy}
            title={push.hint}
            onClick={() => {
              if (push.busy) return;
              dismissSnapshotStatus();
              void push.toggle().then((explain) => {
                if (explain) setDebugOpen(true);
              });
            }}
          >
            <Icon name="bell" />
          </button>
          {window.yaatTheme && <ThemeToggle controller={window.yaatTheme} />}
          <button title={tr("newSession")} onClick={() => onCreate()}>
            <Icon name="plus" />
          </button>
          {onCreateProject && (
            <button title={tr("newProject")} onClick={onCreateProject}>
              <Icon name="newProject" />
            </button>
          )}
          <button
            type="button"
            title={tr("openUsage")}
            aria-label={tr("openUsage")}
            aria-haspopup="dialog"
            onClick={onUsage}
          >
            <Icon name="usage" />
          </button>
          <button
            ref={debugTrigger}
            type="button"
            className="sidebar-debug"
            aria-label={triggerLabel}
            aria-expanded={debugOpen}
            aria-pressed={debugOpen}
            aria-controls={debugId}
            title={triggerLabel}
            onMouseDown={(e) => e.preventDefault()}
            onClick={toggleDebug}
          >
            <Icon name="debug" />
            {triggerAbnormal && <span className="sidebar-debug-dot" aria-hidden="true" />}
          </button>
        </span>
      </div>
      <SidebarDisclosure
        ref={debugStrip}
        id={debugId}
        className="sidebar-debug-strip"
        open={debugOpen}
        role="group"
        aria-label={tr("debugTools")}
      >
        <select
          className="sidebar-language"
          aria-label={tr("displayLanguage")}
          value={localeOverride ?? ""}
          onChange={({ currentTarget: { value } }) =>
            setLocaleOverride(value === "en" || value === "zh-CN" ? value : null)
          }
        >
          <option value="">{tr("serverLanguage")}</option>
          <option lang="en" value="en">
            English
          </option>
          <option lang="zh-CN" value="zh-CN">
            简体中文
          </option>
        </select>
        {status && (
          <span
            key={status.source}
            className={`sidebar-debug-status${status.tone ? ` sidebar-debug-status-${status.tone}` : ""}`}
            role="status"
            title={status.source === "push" ? status.text : undefined}
            aria-live={status.source === "snapshot" ? "polite" : undefined}
          >
            {status.text}
          </span>
        )}
        <button
          type="button"
          className="sidebar-debug-action"
          aria-label={tr("sendTestPush")}
          title={tr("sendTestPush")}
          disabled={!connected || push.testing}
          onClick={() => {
            dismissSnapshotStatus();
            void push.testPush();
          }}
        >
          <Icon name="testPush" />
        </button>
        <a
          className="sidebar-debug-action"
          href="api/diagnostics?format=text"
          target="_blank"
          rel="noopener noreferrer"
          aria-label={diagnosticsLabel}
          title={diagnosticsLabel}
        >
          <Icon name="diagnostics" />
          {diagnosticsState !== null && <span className="sidebar-debug-dot" aria-hidden="true" />}
        </a>
        <button
          type="button"
          className="sidebar-debug-action"
          aria-label={tr("replayDemoTitle")}
          title={tr("replayDemoTitle")}
          onClick={onReplayDemo}
        >
          <Icon name="play" />
        </button>
        <button
          type="button"
          className="sidebar-debug-action"
          aria-label={tr("saveDebugSnapshotTitle")}
          aria-busy={snapshotBusy}
          title={
            snapshotBusy ? t("snapshotSaving") : `${tr("saveDebugSnapshotTitle")} (Alt+Shift+S)`
          }
          aria-keyshortcuts="Alt+Shift+S"
          disabled={snapshotBusy}
          onMouseDown={(e) => e.preventDefault()}
          onClick={saveSnapshot}
        >
          <Icon name="camera" />
        </button>
      </SidebarDisclosure>
      {children}
      {systemStatus && (
        <SidebarDisclosure open={debugOpen} className="system-resources">
          <SystemStatusPanel status={systemStatus} />
        </SidebarDisclosure>
      )}
    </>
  );
}
