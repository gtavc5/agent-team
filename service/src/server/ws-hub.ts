import { WebSocket } from "ws";
import type { ServerWsMessage } from "../../../shared/ws-protocol";
import type { ModelDiscoveryIssue } from "../session/model-selection";
import type { CommandInfo } from "../session/types";
import type { AgentRuntimeInfo } from "../workspace/types";

// Protocol-level ping cadence; a client that misses one round is dropped.
const HEARTBEAT_INTERVAL_MS = 30_000;

export class WsClientHub {
  private readonly clients = new Set<WebSocket>();
  // Clients that answered the last protocol-level ping. Mobile browsers drop
  // sockets without a close frame (screen off, network switch); without this
  // the server keeps writing into a dead socket forever.
  private readonly alive = new WeakSet<WebSocket>();
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;

  get size(): number {
    return this.clients.size;
  }

  startHeartbeat(): void {
    if (this.heartbeatTimer) return;
    this.heartbeatTimer = setInterval(() => this.sweepDeadClients(), HEARTBEAT_INTERVAL_MS);
  }

  stopHeartbeat(): void {
    if (!this.heartbeatTimer) return;
    clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
  }

  terminateAll(): void {
    for (const ws of this.clients) ws.terminate();
  }

  attach(ws: WebSocket, onMessage: (ws: WebSocket, msg: unknown) => void): void {
    this.clients.add(ws);
    this.alive.add(ws);
    ws.on("pong", () => this.alive.add(ws));
    // ws emits 'error' for frames it cannot parse (invalid UTF-8, bad
    // opcode); unhandled, that is an uncaught exception that kills every turn.
    ws.on("error", () => ws.terminate());

    ws.on("message", (raw) => {
      try {
        const buf = Buffer.isBuffer(raw)
          ? raw
          : Array.isArray(raw)
            ? Buffer.concat(raw)
            : Buffer.from(raw);
        const msg: unknown = JSON.parse(buf.toString());
        onMessage(ws, msg);
      } catch (e) {
        this.sendError(ws, `Invalid message: ${String(e)}`);
      }
    });

    ws.on("close", () => {
      this.clients.delete(ws);
    });
  }

  sendJson(ws: WebSocket, msg: ServerWsMessage): void {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
  }

  sendError(
    ws: WebSocket,
    message: string,
    details?: { retryable: boolean; requestId: unknown } | { issue: ModelDiscoveryIssue },
  ): void {
    this.sendJson(ws, { type: "error", message, ...details });
  }

  broadcastError(message: string): void {
    this.broadcastUI({ type: "error", message });
  }

  broadcastUI(msg: ServerWsMessage): void {
    const data = JSON.stringify(msg);
    for (const ws of this.clients) {
      if (ws.readyState === WebSocket.OPEN) ws.send(data);
    }
  }

  broadcastMessageRemoved(workspaceId: string, messageId: string, queued?: boolean): void {
    this.broadcastUI({ type: "message_removed", workspaceId, messageId, queued });
  }

  broadcastAgentUpdated(workspaceId: string, agent: AgentRuntimeInfo): void {
    this.broadcastUI({ type: "agent_updated", workspaceId, agent });
  }

  broadcastAgentCommands(workspaceId: string, agentId: string, commands: CommandInfo[]): void {
    this.broadcastUI({ type: "agent_commands_update", workspaceId, agentId, commands });
  }

  private sweepDeadClients(): void {
    for (const ws of this.clients) {
      if (!this.alive.has(ws)) {
        ws.terminate();
        continue;
      }
      this.alive.delete(ws);
      ws.ping();
    }
  }
}
