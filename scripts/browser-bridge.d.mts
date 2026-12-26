import type { Server } from "node:http";

export function createBridgeServer(options?: {
  userDataDir?: string;
  socketPath?: string;
  token?: string;
}): {
  server: Server;
  listen(port?: number): Promise<number>;
  close(): Promise<void>;
};

export const socketProbe: string;
