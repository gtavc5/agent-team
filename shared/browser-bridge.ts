export type BrowserBridgeState =
  "unconfigured" | "bind_failed" | "waiting_for_client" | "waiting_for_chrome" | "connected";

export type BrowserBridgeTransport = "socket" | "tcp";

export interface BrowserBridgeBindError {
  code?: string;
  message: string;
}

export interface BrowserBridgeChromeInfo {
  browser?: string;
  protocolVersion?: string;
}

export interface BrowserBridgeStatus {
  state: BrowserBridgeState;
  configured: boolean;
  configuredPort?: number;
  port?: number;
  cdpUrl?: string;
  transport?: BrowserBridgeTransport;
  socket?: string;
  wsEndpoint?: string;
  bindError?: BrowserBridgeBindError;
  detail: string;
  nextStep?: string;
  chrome?: BrowserBridgeChromeInfo;
  connectCommand?: string;
  scriptPath?: string;
  checkedAt: string;
}

export const BROWSER_BRIDGE_ENV_KEYS = [
  "YAAT_BROWSER_CDP_PORT",
  "YAAT_BROWSER_CDP_URL",
  "YAAT_BROWSER_BRIDGE_STATUS_URL",
  "YAAT_BROWSER_BRIDGE_ERROR",
] as const;

export type BrowserBridgeEnvKey = (typeof BROWSER_BRIDGE_ENV_KEYS)[number];
