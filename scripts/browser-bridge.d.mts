import type { Server } from "node:http";
import type { BrowserBridgeBrowser } from "../shared/browser-bridge";

export function browserTargets(
  platform: NodeJS.Platform,
  home: string,
  env: NodeJS.ProcessEnv,
): Array<{ browser: BrowserBridgeBrowser; channel: string; userDataDir: string }>;

export function createBridgeServer(options: {
  userDataDir: string;
  browser?: BrowserBridgeBrowser;
  socketPath?: string;
  token?: string;
}): {
  server: Server;
  listen(port?: number): Promise<number>;
  close(): Promise<void>;
};

export function shellQuoteRemotePath(remotePath: string): string;

export const socketProbe: string;
