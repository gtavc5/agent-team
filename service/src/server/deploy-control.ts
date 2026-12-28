import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as net from "node:net";
import {
  assertDeploySocketPath,
  restrictSocket,
  yaatLayout,
  ensurePrivateDir,
} from "../storage/layout";
import type { RunGate } from "../storage/run-gate";
import { performance } from "node:perf_hooks";

export const DEPLOY_RETRY = "Deployment is sealing this server. Retry shortly.";
export type Blockers = Record<string, number>;
export type BlockerDetails = Record<string, string[]>;
export interface BlockingWorkspace {
  id: string;
  title?: string;
  reason?: string;
}
export interface DeployTarget {
  installedRepoDir: string;
  releaseId: string;
  baseDir: string;
  label: string;
  port: number;
}

interface Lease {
  id: string;
  expires: number;
  ready: boolean;
  controller: AbortController;
  timer?: NodeJS.Timeout;
}

export class DeployControl {
  private readonly bootId = randomUUID();
  private lease?: Lease;
  private retiring = false;
  private retirement?: Promise<void>;
  private closed = false;
  private server?: net.Server;
  private socketFile?: string;
  private readonly clients = new Set<net.Socket>();

  constructor(
    private readonly target: DeployTarget,
    private readonly blockers: () => Blockers,
    private readonly retire: (signal: AbortSignal) => Promise<void>,
    private readonly resumed: () => void,
    private readonly leaseMs = 20_000,
    private readonly blockingWorkspaces?: () => BlockingWorkspace[],
    private readonly blockerDetails?: () => BlockerDetails,
    private readonly memory?: (top?: number) => Promise<unknown>,
    private readonly gate?: RunGate,
  ) {}

  get sealed(): boolean {
    return !!this.lease || this.retiring;
  }

  private release(lease = this.lease): void {
    if (!lease || lease !== this.lease) return;
    clearTimeout(lease.timer);
    this.lease = undefined;
    if (!this.retiring) this.gate?.unseal();
    lease.controller.abort();
    if (!this.retiring && !this.closed) queueMicrotask(this.resumed);
  }

  // Called on unsolicited events, not only at the next status poll: a short
  // turn can start and end while the controller waits on child retirement.
  observe(busy = Object.values(this.blockers()).some(Boolean)): void {
    if (this.lease && busy) this.release();
  }

  status() {
    if (this.lease && performance.now() >= this.lease.expires) this.release();
    if (!this.retiring) this.observe();
    const blockingWorkspaces = this.blockingWorkspaces?.();
    const rawDetails = this.blockerDetails?.();
    const blockerDetails = rawDetails
      ? Object.fromEntries(
          Object.entries(rawDetails).filter(
            ([, items]) => Array.isArray(items) && items.length > 0,
          ),
        )
      : undefined;
    return {
      ...this.target,
      pid: process.pid,
      bootId: this.bootId,
      sealed: this.sealed,
      deployId: this.lease?.id,
      commitReady: this.lease?.ready === true,
      leaseRemainingMs: this.lease ? Math.floor(this.lease.expires - performance.now()) : 0,
      blockers: { ...this.blockers(), ...(this.retiring ? { retirement: 1 } : {}) },
      ...(blockingWorkspaces?.length ? { blockingWorkspaces } : {}),
      ...(blockerDetails && Object.keys(blockerDetails).length ? { blockerDetails } : {}),
    };
  }

  request(msg: { cmd: "memory"; top?: number }): Promise<unknown>;
  request(msg: Record<string, unknown>): Promise<ReturnType<DeployControl["status"]>>;
  async request(msg: Record<string, unknown>): Promise<unknown> {
    if (msg.cmd === "memory") {
      if (!this.memory) throw new Error("Unavailable command");
      const rawTop = msg.top;
      if (
        rawTop !== undefined &&
        (typeof rawTop !== "number" || !Number.isInteger(rawTop) || rawTop < 1 || rawTop > 100)
      )
        throw new Error("Invalid top value");
      return this.memory(rawTop);
    }
    const state = this.status();
    if (msg.cmd === "status") {
      // A sealed dependency install can outlast the crash-recovery lease.
      const lease = this.lease;
      if (lease?.ready && msg.renew === lease.id && msg.bootId === this.bootId) {
        lease.expires = performance.now() + this.leaseMs;
        lease.timer?.refresh();
        return this.status();
      }
      return state;
    }
    if (this.closed || !["seal", "unseal"].includes(String(msg.cmd)))
      throw new Error("Unavailable command");
    for (const key of [
      "pid",
      "bootId",
      "releaseId",
      "installedRepoDir",
      "baseDir",
      "label",
      "port",
    ] as const)
      if (msg[key] !== state[key]) throw new Error("Target identity mismatch");
    const id = msg.deployId;
    if (typeof id !== "string" || !/^[a-zA-Z0-9-]{1,80}$/.test(id))
      throw new Error("Invalid deploy ID");
    if (msg.cmd === "unseal") {
      if (this.lease && this.lease.id !== id) throw new Error("Seal owner mismatch");
      this.release();
      return this.status();
    }
    if (this.sealed || Object.values(state.blockers).some(Boolean)) return state;
    if (this.gate && !this.gate.seal()) return state;
    const lease: Lease = {
      id,
      expires: performance.now() + this.leaseMs,
      ready: false,
      controller: new AbortController(),
    };
    lease.timer = setTimeout(() => this.release(lease), this.leaseMs);
    this.lease = lease;
    this.retiring = true;
    try {
      this.retirement = this.retire(lease.controller.signal);
      await this.retirement;
      this.observe();
      lease.ready = true;
    } catch {
      this.release(lease);
    } finally {
      this.retiring = false;
      this.retirement = undefined;
      if (!this.lease) this.gate?.unseal();
      if (!this.lease && !this.closed) queueMicrotask(this.resumed);
    }
    return this.status();
  }

  async listen(): Promise<void> {
    if (this.closed) return;
    const { root, runDir: dir, deploySocketFile: socketFile } = yaatLayout(this.target.baseDir);
    assertDeploySocketPath(socketFile);
    ensurePrivateDir(dir, root);
    // A forced exit may leave the socket name; never unlink a live listener.
    const old = fs.lstatSync(socketFile, { throwIfNoEntry: false });
    if (old) {
      if (!old.isSocket() || old.uid !== process.getuid?.())
        throw new Error("Invalid deploy control socket");
      await new Promise<void>((resolve, reject) => {
        const probe = net.createConnection(socketFile);
        probe.setTimeout(1000, () => probe.destroy(new Error("Socket probe timed out")));
        probe.once("connect", () => {
          probe.destroy();
          reject(new Error("Deploy control already listening"));
        });
        probe.once("error", (e: NodeJS.ErrnoException) =>
          e.code === "ECONNREFUSED" ? resolve() : reject(e),
        );
      });
      if (fs.lstatSync(socketFile, { throwIfNoEntry: false })?.ino === old.ino)
        fs.unlinkSync(socketFile);
    }
    if (this.closed) return;
    const server = net.createServer((client) => {
      this.clients.add(client);
      client.on("close", () => this.clients.delete(client));
      client.on("error", () => client.destroy());
      client.setTimeout(25_000, () => client.destroy());
      let line = "";
      client.on("data", (chunk: Buffer) => {
        line += chunk.toString();
        if (line.length > 8192) return client.destroy();
        if (!line.includes("\n")) return;
        client.pause();
        const respond = (value: unknown) => client.end(JSON.stringify(value) + "\n");
        void Promise.resolve()
          .then(() => {
            const message: unknown = JSON.parse(line);
            if (!message || typeof message !== "object" || Array.isArray(message))
              throw new Error("Invalid request");
            return this.request(message as Record<string, unknown>);
          })
          .then(respond, (err: unknown) =>
            respond({ error: err instanceof Error ? err.message : "Invalid request" }),
          );
      });
    });
    this.server = server;
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketFile, () => {
        this.socketFile = socketFile;
        try {
          restrictSocket(socketFile);
        } catch (error) {
          server.close();
          reject(error instanceof Error ? error : new Error(String(error)));
          return;
        }
        if (this.closed) server.close();
        resolve();
      });
    });
  }

  close(): Promise<void> | undefined {
    this.closed = true;
    this.release();
    for (const client of this.clients) client.destroy();
    // Node removes its own Unix socket on server.close().
    if (this.socketFile) this.server?.close();
    return this.retirement?.catch(() => undefined);
  }
}
