import type { QuestionDialogs } from "./questions";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { createServer, type AddressInfo, type Socket } from "node:net";
import type { PanelToolset } from "./panel-tools";
import { snapshotSchema } from "../quota/schema";
import { dispatchPanelTool, panelToolset, readySchema } from "./panel-dispatch";
import type { PanelEvent, PanelOp, PanelReadyReport, PanelRequest } from "./panel-dispatch";
import { PanelSocket, type ToHost } from "./panel-socket";

export type { PanelReadyReport } from "./panel-dispatch";

export interface PanelSessionRegistration {
  agentId?: string;
  compactIntent?: () => { inputId?: string; manual: boolean; pending?: string[] };
  dialogs?: QuestionDialogs;
  getToolset: () => PanelToolset | null;
  onTools?: (tools: string[]) => void;
  onReconnect?: () => Promise<void>;
  onOp?: (event: PanelEvent | { kind: "steer"; open: () => boolean }) => void | Promise<void>;
}

type Route = PanelSessionRegistration & {
  token: Buffer;
  version: number;
  abort: AbortController;
  bus: EventEmitter;
  peer?: PanelSocket;
  ready?: { peer: PanelSocket; report: PanelReadyReport };
};

// Native Codex quota uses its own app-server RPC; reject `native-*` snapshots over the Pi bridge.
const quota = snapshotSchema.refine((s) => !s.provider.startsWith("native-"));

export class PanelBridge {
  private routes = new Map<string, Route>();
  private sockets = new Set<PanelSocket>();
  private server = createServer((socket) => this.accept(socket));
  private address?: Promise<{ port: number }>;
  private closed = false;

  listen() {
    if (this.closed) return Promise.reject(new Error("Panel bridge is closed"));
    return (this.address ??= once(this.server.listen(0, "127.0.0.1"), "listening").then(() => ({
      port: (this.server.address() as AddressInfo).port,
    })));
  }

  registerSession(options: PanelSessionRegistration): string {
    if (this.closed) throw new Error("Cannot register panel generation");
    const token = randomBytes(32);
    const credential = token.toString("hex");
    if (this.routes.has(credential)) throw new Error("Cannot register panel generation");
    this.routes.set(credential, {
      ...options,
      token,
      version: 0,
      bus: new EventEmitter(),
      abort: new AbortController(),
    });
    return credential;
  }

  unregisterSession(token: string): void {
    const route = this.routes.get(token);
    this.routes.delete(token);
    route?.abort.abort(new Error("Panel generation revoked"));
    route?.peer?.close(true);
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const token of this.routes.keys()) this.unregisterSession(token);
    await this.address?.catch(() => undefined);
    if (!this.server.listening) return;
    const done = once(this.server.close(), "close");
    for (const peer of this.sockets) peer.close(true);
    await done;
  }

  private require(token: string): Route {
    const route = this.routes.get(token);
    if (!route) throw new Error("Unknown panel session");
    return route;
  }

  notifyToolsetChanged(token: string): void {
    const route = this.require(token);
    route.version++;
    route.peer?.send(panelToolset(route.version, route.getToolset()));
  }

  async waitForReady(token: string, ms: number): Promise<PanelReadyReport> {
    const route = this.require(token);
    const signal = AbortSignal.any([route.abort.signal, AbortSignal.timeout(ms)]);
    if (route.ready && route.ready.peer === route.peer) return route.ready.report;
    return (await once(route.bus, "ready", { signal }))[0] as PanelReadyReport;
  }

  async reload(token: string, ms: number, request: (instanceId: string) => Promise<void>) {
    const route = this.require(token);
    const previous = route.ready;
    if (!previous?.report.instanceId || previous.peer !== route.peer)
      throw Error("Pi reload is unavailable");
    const signal = AbortSignal.any([route.abort.signal, AbortSignal.timeout(ms)]);
    // A toolset update reannounces readiness; a transport reconnect even replaces
    // the socket. Only a new extension instance on a new peer proves reload.
    const replacement = async () => {
      for (;;) {
        await once(route.bus, "ready", { signal });
        const next = route.ready;
        if (
          next?.report.instanceId &&
          next.peer === route.peer &&
          next.peer !== previous.peer &&
          next.report.instanceId !== previous.report.instanceId
        )
          return next;
      }
    };
    const [{ peer, report }] = await Promise.all([
      replacement(),
      request(previous.report.instanceId),
    ]);
    peer.signal.throwIfAborted();
    return { report, signal: peer.signal };
  }

  async request(token: string, control: PanelRequest, ms = 3000): Promise<unknown> {
    const { peer } = this.require(token);
    if (!peer) throw new Error("Panel connection unavailable");
    return peer.request(control, AbortSignal.timeout(ms));
  }

  private accept(socket: Socket) {
    const peer = new PanelSocket(socket);
    const calls = new Map<string, AbortController>();
    let route: Route | undefined;
    const deny = () => peer.close(true);
    const deadline = setTimeout(deny, 5000).unref();
    this.sockets.add(peer);

    peer.signal.addEventListener(
      "abort",
      () => {
        clearTimeout(deadline);
        this.sockets.delete(peer);
        if (route?.peer === peer) route.peer = undefined;
        for (const call of calls.values()) call.abort();
        calls.clear();
      },
      { once: true },
    );

    peer.read<ToHost>(
      (op) => {
        if (!route) {
          if (
            op?.kind !== "auth" ||
            typeof op.token !== "string" ||
            !/^[\da-f]{64}$/.test(op.token)
          )
            return deny();
          const presented = Buffer.from(op.token, "hex");
          // Scan every route without early exit so auth timing does not leak matching credentials.
          let target: Route | undefined;
          for (const candidate of this.routes.values()) {
            if (timingSafeEqual(presented, candidate.token)) target = candidate;
          }
          if (!target) return deny();
          clearTimeout(deadline);
          route = target;
          route.peer?.close();
          route.peer = peer;
          peer.send(panelToolset(route.version, route.getToolset()));
          if (route.ready) void route.onReconnect?.().catch(() => undefined);
        } else if (op.kind === "cancel") calls.get(op.id)?.abort();
        else if (op.kind === "call" || op.kind === "steer" || op.kind === "continuity") {
          if (typeof op.id !== "string" || !op.id || op.id.length > 128 || calls.has(op.id))
            return peer.close();
          const abort = new AbortController();
          calls.set(op.id, abort);
          const invocation = this.invoke(route, op, abort.signal);
          void invocation
            .then((result) => {
              if (!abort.signal.aborted) peer.send({ kind: "call_reply", id: op.id, result });
            })
            .catch((error: unknown) => {
              if (!abort.signal.aborted)
                peer.send({ kind: "call_reply", id: op.id, error: String(error).slice(0, 1024) });
            })
            .finally(() => calls.delete(op.id));
        } else if (op.kind === "reply") peer.resolve(op);
        else if (op.kind !== "auth") void this.notify(route, peer, op).catch(() => undefined);
        else peer.close();
      },
      () => peer.close(!route),
    );
  }

  private async invoke(
    route: Route,
    op: Extract<PanelOp, { kind: "call" | "steer" | "continuity" }>,
    signal: AbortSignal,
  ) {
    if (op.kind === "continuity") {
      const tools = route.getToolset();
      const { inputId, manual, pending } = route.compactIntent?.() ?? { manual: false };
      if (
        route.agentId &&
        tools?.continuity &&
        Array.isArray(op.keys) &&
        op.keys.length <= 2048 &&
        op.keys.every((k) => typeof k === "string" && k.length < 80)
      )
        return {
          ...(await tools.continuity(route.agentId, op.keys, op.task === true, inputId)),
          manual,
          pending,
        };
      return { activeWork: "", references: {}, manual, pending };
    }
    if (op.kind === "steer") {
      const open = () => !signal.aborted && Date.now() < op.until;
      if (open()) await route.onOp?.({ kind: "steer", open });
      return;
    }
    const result = await dispatchPanelTool(route.getToolset(), op, signal, route.dialogs);
    if (!result) throw new Error("Panel tool unavailable");
    return result;
  }

  private async notify(
    route: Route,
    peer: PanelSocket,
    op: Extract<PanelOp, { kind: "ready" | "quota" | "jobs_changed" }>,
  ) {
    if (op.kind === "ready") {
      const ready = readySchema.parse(op.report);
      route.ready = { peer, report: ready };
      route.onTools?.(ready.ownerToolNames);
      route.bus.emit("ready", ready);
    } else if (op.kind === "quota")
      await route.onOp?.({ ...op, snapshot: quota.parse(op.snapshot) });
    else if (op.kind === "jobs_changed") await route.onOp?.(op);
  }
}
