import type { Server } from "node:http";

export function createBridgeServer(options?: {
  userDataDir?: string;
  channel?: string;
  token?: string;
}): {
  server: Server;
  listen(port?: number): Promise<number>;
  close(): Promise<void>;
};

export function readDevToolsActivePort(userDataDir: string): { port: number; wsPath: string };
export const socketProbe: string;
