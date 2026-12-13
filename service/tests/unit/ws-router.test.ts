import * as fs from "node:fs";
import * as http from "node:http";
import * as net from "node:net";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { WebSocket } from "ws";
import {
  ASIDE_BLOCKED_WS_TYPES,
  WsMessageRouter,
  fetchRemoteImages,
  type RemoteImage,
  type WsRouterDeps,
} from "../../src/server/ws-router";
import { WsClientHub } from "../../src/server/ws-hub";
import { WorkspaceRegistry } from "../../src/server/workspace-registry";
import type { Workspace } from "../../src/workspace/workspace";
import { closeLoopback, listenOnLoopback } from "./helpers/http-test-scenarios";
import { testDirectory } from "./helpers/temp-directory";

const LIMIT = 50 * 1024 * 1024;
const image = (dir: string, name: string): RemoteImage => ({
  name,
  url: `/uploads/${name}`,
  path: path.join(dir, name),
});

describe("fetchRemoteImages", () => {
  let server: http.Server;
  let origin: string;
  let unreachable: string;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      if (req.url === "/redirect.png") return res.writeHead(302, { location: "/image.png" }).end();
      if (req.url === "/image.png") return res.end("image bytes");
      if (req.url === "/declared.png")
        return res.writeHead(200, { "content-length": LIMIT + 1 }).end();
      if (req.url === "/streamed.png") {
        res.writeHead(200);
        res.write(Buffer.alloc(LIMIT + 1));
        return res.end();
      }
      return res.writeHead(404).end();
    });
    origin = `http://127.0.0.1:${await listenOnLoopback(server)}`;
    const closed = net.createServer();
    unreachable = `http://127.0.0.1:${await listenOnLoopback(closed)}`;
    await closeLoopback(closed);
  });

  afterAll(() => {
    server.closeAllConnections();
    return closeLoopback(server);
  });

  it("follows redirects and writes only the final private image", async () => {
    const dir = testDirectory("yaat-remote-image-");
    const target = image(dir, "redirect.png");
    await fetchRemoteImages(origin, [target]);
    expect(fs.readFileSync(target.path, "utf8")).toBe("image bytes");
    expect(fs.readdirSync(dir)).toEqual(["redirect.png"]);
    if (process.platform !== "win32") expect(fs.statSync(target.path).mode & 0o777).toBe(0o600);
  });

  it("contains HTTP, size, and network failures without leaving files", async () => {
    for (const name of ["missing.png", "declared.png", "streamed.png", "unreachable.png"]) {
      const dir = testDirectory("yaat-remote-image-");
      const base = name === "unreachable.png" ? unreachable : origin;
      await expect(fetchRemoteImages(base, [image(dir, name)])).resolves.toBeUndefined();
      expect(fs.readdirSync(dir)).toEqual([]);
    }
  });
});

function makeRouterHarness(opts?: { asideId?: string }) {
  const sent: Array<Record<string, unknown>> = [];
  const ws = {
    readyState: 1,
    send: (raw: string) => sent.push(JSON.parse(raw) as Record<string, unknown>),
  } as unknown as WebSocket;
  const registry = new WorkspaceRegistry();
  if (opts?.asideId) {
    registry.add({
      id: opts.asideId,
      aside: { parentWorkspaceId: "ws-parent", anchorMessageId: "m-1" },
    } as unknown as Workspace);
  }
  const wsHub = new WsClientHub();
  const router = new WsMessageRouter({
    uploadsDir: "/tmp",
    registry,
    wsHub,
    workspaceHub: {
      isProjectSealed: () => false,
    } as unknown as WsRouterDeps["workspaceHub"],
    transcript: {} as WsRouterDeps["transcript"],
    residency: {} as WsRouterDeps["residency"],
    schedules: {} as WsRouterDeps["schedules"],
    projects: {} as WsRouterDeps["projects"],
    catalog: {} as WsRouterDeps["catalog"],
    quotaService: {} as WsRouterDeps["quotaService"],
    dispatchAllowed: () => true,
    track: (work) => work,
    fetchRemoteImages: () => Promise.resolve(),
    restartServer: () => Promise.resolve(),
  });
  return { router, ws, sent };
}

describe("WsMessageRouter inbound protocol guard", () => {
  it("rejects non-object, missing-type, and unknown-type frames without throwing", () => {
    const { router, ws, sent } = makeRouterHarness();
    for (const malformed of [null, undefined, 42, "ping", [], {}, { type: 123 }]) {
      expect(() => router.handleMessage(ws, malformed)).not.toThrow();
    }
    expect(sent).toHaveLength(7);
    expect(sent.every((f) => f.type === "error")).toBe(true);

    router.handleMessage(ws, { type: "not_a_real_frame" });
    expect(sent.at(-1)).toMatchObject({
      type: "error",
      message: "Unknown message type: not_a_real_frame",
    });
  });

  it("rejects malformed typed payloads with correlated replies and never throws", () => {
    const { router, ws, sent } = makeRouterHarness();

    router.handleMessage(ws, { type: "send_message", workspaceId: "ws-1", requestId: "req-1" });
    expect(sent.at(-1)).toMatchObject({
      type: "error",
      requestId: "req-1",
      message: "Invalid send_message payload",
    });

    router.handleMessage(ws, {
      type: "send_message",
      workspaceId: "ws-1",
      content: "hi",
      images: [{ name: "bad" }],
      requestId: "req-2",
    });
    expect(sent.at(-1)).toMatchObject({
      type: "error",
      requestId: "req-2",
      message: "Invalid images",
    });

    router.handleMessage(ws, {
      type: "set_effort",
      workspaceId: "ws-1",
      agentId: "a-1",
      effort: "   ",
      requestId: "eff-1",
    });
    expect(sent.at(-1)).toMatchObject({
      type: "set_effort_result",
      workspaceId: "ws-1",
      requestId: "eff-1",
      ok: false,
      error: "Invalid set_effort payload",
    });

    router.handleMessage(ws, {
      type: "steer_queued",
      workspaceId: "ws-1",
      messageId: "m-1",
      requestId: "steer-1",
    });
    expect(sent.at(-1)).toMatchObject({
      type: "steer_queued_result",
      workspaceId: "ws-1",
      messageId: "m-1",
      requestId: "steer-1",
      ok: false,
    });

    router.handleMessage(ws, {
      type: "aside_send",
      parentWorkspaceId: "ws-1",
      anchorMessageId: "m-1",
      content: "check",
      advisors: [null],
      requestId: "aside-1",
    });
    expect(sent.at(-1)).toMatchObject({
      type: "aside_result",
      requestId: "aside-1",
      ok: false,
      error: "Invalid aside_send payload",
    });

    const beforeSilent = sent.length;
    router.handleMessage(ws, { type: "ui_dialog_response", workspaceId: "ws-1" });
    router.handleMessage(ws, { type: "load_subagent_trace", requestId: "not-a-number" });
    expect(sent).toHaveLength(beforeSilent);

    router.handleMessage(ws, { type: "ping" });
    expect(sent.at(-1)).toEqual({ type: "pong" });
  });

  it("blocks every ASIDE_BLOCKED_WS_TYPES action on an aside workspace", () => {
    const { router, ws, sent } = makeRouterHarness({ asideId: "aside-1" });
    for (const type of ASIDE_BLOCKED_WS_TYPES) {
      router.handleMessage(ws, { type, workspaceId: "aside-1", requestId: `r-${type}` });
      const last = sent.at(-1)!;
      if (type === "steer_queued") {
        expect(last).toMatchObject({
          type: "steer_queued_result",
          ok: false,
          error: "Operation not supported on aside room",
        });
      } else {
        expect(last).toMatchObject({
          type: "error",
          message: "Operation not supported on aside room",
        });
      }
    }
  });
});
