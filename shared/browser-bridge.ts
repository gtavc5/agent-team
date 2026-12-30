export type BrowserBridgeState =
  | "unconfigured"
  | "bind_failed"
  | "waiting_for_client"
  | "waiting_for_chrome"
  | "waiting_for_approval"
  | "approval_denied"
  | "connected";

export type BrowserBridgeBrowser = "chrome" | "edge";
export type BrowserBridgeTransport = "socket" | "tcp";

export interface BrowserBridgeBindError {
  code?: string;
  message: string;
}

export interface BrowserBridgeTabs {
  state: "connected" | "waiting_for_extension" | "reload_required" | "unavailable";
  extensionVersion?: string;
  expectedVersion?: string;
}

export interface BrowserBridgeStatus {
  state: BrowserBridgeState;
  browser?: BrowserBridgeBrowser;
  configured: boolean;
  configuredPort?: number;
  port?: number;
  scriptFilename?: string;
  transport?: BrowserBridgeTransport;
  socket?: string;
  endpoint?: string;
  bindError?: BrowserBridgeBindError;
  detail: string;
  nextStep?: string;
  tabs?: BrowserBridgeTabs;
  connectCommand?: string;
  scriptPath?: string;
  checkedAt: string;
}

export const BROWSER_BRIDGE_ENV_KEYS = [
  "YAAT_BROWSER_CLI",
  "YAAT_BROWSER_BRIDGE_URL",
  "YAAT_BROWSER_BRIDGE_STATUS_URL",
  "YAAT_BROWSER_BRIDGE_ERROR",
] as const;
