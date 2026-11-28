import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { PanelToolset } from "../project/tools";
import { json, readJson } from "../server/response";
import { snapshotSchema } from "../quota/schema";
import { quotaRoutes } from "../server/quota";
import { dispatchPanelTool, panelToolset, readySchema } from "./panel-dispatch";
import type { PanelEvent, PanelOp, PanelReadyReport, PanelRequest } from "./panel-dispatch";

export type { PanelReadyReport } from "./panel-dispatch";
export type PanelHttpAddress = { baseUrl: string; port: number };
export interface PanelSessionRegistration {
  sessionKey: string;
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
  stream?: { res: ServerResponse; abort: AbortController };
  ready?: PanelReadyReport;
};
const send = (res: ServerResponse, data: unknown) => res.write(`data: ${JSON.stringify(data)}\n\n`);
const quota = snapshotSchema.refine((s) => !s.provider.startsWith("native-"));

export class PanelBridge {
  private routes = new Map<string, Route>();
  private server = createServer((req, res) => void this.handle(req, res));
  private address?: Promise<PanelHttpAddress>;
  private closed = false;
  constructor(private readonly onQuotaReaderReady?: (providers: string[]) => void) {}

  listen(): Promise<PanelHttpAddress> {
    if (this.closed) return Promise.reject(new Error("Panel bridge is closed"));
    return (this.address ??= once(this.server.listen(0, "127.0.0.1"), "listening").then(() => {
      const { port } = this.server.address() as AddressInfo;
      return { baseUrl: `http://127.0.0.1:${port}`, port };
    }));
  }
  registerSession(options: PanelSessionRegistration): string {
    if (this.closed || this.routes.has(options.sessionKey))
      throw new Error("Cannot register panel generation");
    const token = randomBytes(32);
    const session = {
      ...options,
      token,
      version: 0,
      bus: new EventEmitter(),
      abort: new AbortController(),
    };
    this.routes.set(options.sessionKey, session);
    return token.toString("hex");
  }
  unregisterSession(key: string): void {
    const route = this.routes.get(key);
    this.routes.delete(key);
    route?.abort.abort(new Error("Panel generation revoked"));
    route?.stream?.res.end();
  }
  async close(): Promise<void> {
    this.closed = true;
    for (const key of this.routes.keys()) this.unregisterSession(key);
    await this.address?.catch(() => undefined);
    if (!this.server.listening) return;
    const done = once(this.server.close(), "close");
    this.server.closeAllConnections();
    await done;
  }
  private require(key: string): Route {
    const route = this.routes.get(key);
    if (!route) throw new Error(`Unknown panel session: ${key}`);
    return route;
  }
  notifyToolsetChanged(key: string): void {
    const route = this.require(key);
    route.version++;
    if (route.stream) send(route.stream.res, panelToolset(route.version, route.getToolset()));
  }
  async waitForReady(key: string, ms: number): Promise<PanelReadyReport> {
    const route = this.require(key);
    const signal = AbortSignal.any([route.abort.signal, AbortSignal.timeout(ms)]);
    return route.ready ?? ((await once(route.bus, "ready", { signal }))[0] as PanelReadyReport);
  }
  async request(key: string, control: PanelRequest, ms = 3000): Promise<unknown> {
    const route = this.require(key);
    if (!route.stream) throw new Error("Panel stream unavailable");
    const id = randomUUID();
    const signal = AbortSignal.any([
      route.abort.signal,
      route.stream.abort.signal,
      AbortSignal.timeout(ms),
    ]);
    const reply = once(route.bus, id, { signal });
    send(route.stream.res, { ...control, id });
    const { result, error } = (await reply)[0] as Extract<PanelOp, { kind: "reply" }>;
    if (error !== undefined) throw new Error(error);
    return result;
  }
  quotaReader() {
    const routes = [...this.routes.values()].reverse().filter((r) => r.stream && r.ready);
    return quotaRoutes(
      routes,
      (r) => r.ready!.quotaProviders,
      async (r, provider, options) => {
        if (r.abort.signal.aborted) throw Error("Quota provider not configured");
        const control = { kind: "quota" as const, provider, force: !!options?.force };
        const sample = quota.parse(await this.request(r.sessionKey, control, 50_000));
        if (sample.provider !== provider) throw Error("Unexpected quota provider");
        return sample;
      },
    );
  }
  private async handle(req: IncomingMessage, res: ServerResponse) {
    const match = /^\/v1\/sessions\/([^/]+)\/(events|rpc)$/.exec(req.url ?? "");
    if (!match) return json(res, 404);
    try {
      const route = this.routes.get(decodeURIComponent(match[1]));
      const bearer = /^Bearer ([\da-f]{64})$/.exec(req.headers.authorization ?? "")?.[1];
      if (!route || !bearer || !timingSafeEqual(Buffer.from(bearer, "hex"), route.token))
        return json(res, 401);
      if (req.method === "GET" && match[2] === "events") return this.connect(route, res);
      if (req.method !== "POST" || match[2] !== "rpc") return json(res, 405);
      const body = await readJson(req, res, 1024 * 1024);
      if (!body) return;
      if (route.abort.signal.aborted) return json(res, 403);
      await this.dispatch(route, res, body.value as PanelOp);
    } catch {
      if (!res.headersSent) json(res, 400);
    }
  }
  private connect(route: Route, res: ServerResponse) {
    const snapshot = panelToolset(route.version, route.getToolset());
    route.stream?.abort.abort();
    route.stream?.res.end();
    const stream = (route.stream = { res, abort: new AbortController() });
    res.once("close", () => {
      stream.abort.abort();
      if (route.stream === stream) route.stream = undefined;
    });
    res.writeHead(200, { "content-type": "text/event-stream", "x-yaat-panel-version": "1" });
    send(res, snapshot);
    if (route.ready) {
      this.onQuotaReaderReady?.(route.ready.quotaProviders);
      void route.onReconnect?.().catch(() => undefined);
    }
  }
  private async dispatch(route: Route, res: ServerResponse, op: PanelOp) {
    if (op.kind === "call") {
      if (!route.stream) return json(res, 403);
      const abort = new AbortController();
      res.once("close", () => abort.abort());
      const signal = AbortSignal.any([abort.signal, route.abort.signal, route.stream.abort.signal]);
      const result = await dispatchPanelTool(route.getToolset(), op, signal);
      return result && !signal.aborted ? json(res, 200, result) : json(res, 403);
    }
    if (op.kind === "reply" && /^[\da-f-]{36}$/.test(op.id)) route.bus.emit(op.id, op);
    else if (op.kind === "ready") {
      if (!route.stream) return json(res, 400);
      const previous = this.quotaReader()?.configured;
      const ready = (route.ready = readySchema.parse(op.report));
      route.onTools?.(ready.ownerToolNames);
      route.bus.emit("ready", ready);
      const added = ready.quotaProviders.filter((id) => !previous?.includes(id));
      if (!previous || added.length) this.onQuotaReaderReady?.(added);
    } else if (op.kind === "steer") {
      const open = () => !res.destroyed && !route.abort.signal.aborted && Date.now() < op.until;
      if (open()) await route.onOp?.({ kind: "steer", open });
    } else if (op.kind === "quota")
      await route.onOp?.({ ...op, snapshot: quota.parse(op.snapshot) });
    else if (op.kind === "jobs_changed") await route.onOp?.(op);
    else return json(res, 400);
    json(res, 200);
  }
}
