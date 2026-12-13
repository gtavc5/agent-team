import type { TelemetryAction } from "../../../shared/telemetry";
import {
  isServerWsMessage,
  type ClientWsMessage,
  type ServerWsMessage,
} from "../../../shared/ws-protocol";
import { configureTelemetry, recordTelemetry } from "../ui/telemetry";

// A parked mobile page can lose its socket without a close event.
export const PROBE_TIMEOUT_MS = 5_000;
export const HEARTBEAT_MS = 30_000;
export const RECONNECT_DELAY_MS = 2_000;

export function resolveWsUrl(): string {
  const loc = window.location;
  if (loc.port === "5173" || loc.port === "9800") {
    return `ws://${loc.hostname}:9800`;
  }
  const proto = loc.protocol === "https:" ? "wss:" : "ws:";
  return `${proto}//${loc.host}${loc.pathname}`;
}

export function wsTelemetryAction(data: ClientWsMessage): TelemetryAction | undefined {
  switch (data.type) {
    case "interrupt":
    case "abort":
    case "cancel_subagent":
      return "chat.stop";
    case "cancel_queued":
      return "chat.cancel_queued";
    case "steer_queued":
      return "chat.steer_queued";
    case "load_message_details":
      return "trace.load_details";
    case "archive_workspace":
      return "workspace.archive";
    case "unarchive_workspace":
      return "workspace.restore";
    case "refresh_quota":
      return data.force === true ? "quota.refresh" : undefined;
    default:
      return undefined;
  }
}

export interface WsTransportHandlers {
  onConnecting?: () => void;
  onOpen: (epoch: number) => void;
  onClose: () => void;
  onFrame: (msg: ServerWsMessage) => void;
  onVisible?: () => void;
}

export class WsTransport {
  private ws: WebSocket | null = null;
  private epoch = 0;
  private stopped = true;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private probeTimer: ReturnType<typeof setTimeout> | undefined;
  private probeWaiters: Array<() => void> = [];
  private heartbeatInterval: ReturnType<typeof setInterval> | undefined;

  constructor(private readonly handlers: WsTransportHandlers) {}

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.connect();
    if (this.stopped) return;
    document.addEventListener("visibilitychange", this.onVisible);
    // Back/forward cache restores and network changes bypass visibilitychange.
    window.addEventListener("pageshow", this.onVisible);
    window.addEventListener("online", this.onVisible);
    this.heartbeatInterval = setInterval(() => {
      if (document.visibilityState === "visible") this.probe();
    }, HEARTBEAT_MS);
  }

  stop(): void {
    this.stopped = true;
    configureTelemetry(false);
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    clearInterval(this.heartbeatInterval);
    this.heartbeatInterval = undefined;
    document.removeEventListener("visibilitychange", this.onVisible);
    window.removeEventListener("pageshow", this.onVisible);
    window.removeEventListener("online", this.onVisible);
    // Detached first, or its onclose could schedule a reconnect.
    const ws = this.ws;
    this.ws = null;
    ws?.close();
    this.settleProbe();
  }

  send(data: ClientWsMessage, userIntent = false): boolean {
    if (userIntent) {
      const action = wsTelemetryAction(data);
      if (action) recordTelemetry(action);
    }
    if (this.ws?.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify(data));
    return true;
  }

  getEpoch(): number {
    return this.epoch;
  }

  isOpen(): boolean {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  isProbing(): boolean {
    return this.probeTimer !== undefined;
  }

  waitForProbe(): Promise<void> {
    if (this.probeTimer === undefined) return Promise.resolve();
    return new Promise<void>((wake) => this.probeWaiters.push(wake));
  }

  probe(): void {
    if (this.stopped) return;
    const ws = this.ws;
    if (!ws) {
      // Between attempts: skip the rest of the back-off.
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
      const attempt = this.connect();
      if (attempt) this.watchSocket(attempt, true);
      return;
    }
    if (this.probeTimer !== undefined) return;
    const state: number = ws.readyState;
    const connecting = state === WebSocket.CONNECTING;
    if (!connecting && state !== WebSocket.OPEN) return;
    if (!connecting) ws.send(JSON.stringify({ type: "ping" }));
    this.watchSocket(ws, connecting);
  }

  private readonly onVisible = (): void => {
    if (document.visibilityState !== "visible") return;
    this.handlers.onVisible?.();
    this.probe();
  };

  private settleProbe(): void {
    clearTimeout(this.probeTimer);
    this.probeTimer = undefined;
    const waiters = this.probeWaiters;
    this.probeWaiters = [];
    for (const wake of waiters) wake();
  }

  // Any frame proves liveness; a watched connection attempt can also pass
  // by opening. Otherwise watch the replacement under the same deadline.
  private watchSocket(sock: WebSocket, attempt: boolean): void {
    this.probeTimer = setTimeout(() => {
      const dead = this.ws === sock && !(attempt && sock.readyState === WebSocket.OPEN);
      if (dead) {
        this.ws = null;
        sock.close();
        this.handlers.onClose();
      }
      this.settleProbe();
      if (dead && !this.stopped && !this.ws) {
        const replacement = this.connect();
        if (replacement) this.watchSocket(replacement, true);
      }
    }, PROBE_TIMEOUT_MS);
  }

  private connect(): WebSocket | null {
    configureTelemetry(false);
    this.handlers.onConnecting?.();
    if (this.stopped) return null;
    const ws = new WebSocket(resolveWsUrl());
    this.ws = ws;
    ws.onopen = () => {
      if (this.ws !== ws) return;
      this.handlers.onOpen(++this.epoch);
    };
    ws.onclose = () => {
      // A socket already replaced by a failed probe must not reconnect again.
      if (this.ws !== ws) return;
      configureTelemetry(false);
      this.ws = null;
      this.settleProbe();
      this.handlers.onClose();
      if (!this.stopped && !this.ws) {
        this.reconnectTimer = setTimeout(() => {
          this.reconnectTimer = undefined;
          this.connect();
        }, RECONNECT_DELAY_MS);
      }
    };
    ws.onerror = () => ws.close();
    ws.onmessage = (e) => {
      if (this.ws !== ws) return;
      this.settleProbe();
      if (typeof e.data !== "string") return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(e.data);
      } catch {
        return;
      }
      if (isServerWsMessage(parsed)) this.handlers.onFrame(parsed);
    };
    return ws;
  }
}
