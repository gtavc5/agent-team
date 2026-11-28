import { expect, it, vi } from "vitest";
import { z } from "zod";
import type { PanelToolset } from "../../src/project/tools";
import { PanelBridge } from "../../src/session/panel-bridge";
import type { PanelRequest } from "../../src/session/panel-dispatch";

function panelSessionRequests(baseUrl: string, key: string, token: string) {
  const base = `${baseUrl}/v1/sessions/${encodeURIComponent(key)}`;
  return {
    get: (endpoint: string, bearer = token) =>
      fetch(`${base}/${endpoint}`, { headers: { authorization: `Bearer ${bearer}` } }),
    post: (endpoint: string, body: unknown) =>
      fetch(`${base}/${endpoint}`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
  };
}

it("publishes current toolsets on reconnect and checks the live ACL even for a stale client", async () => {
  const bridge = new PanelBridge();
  const handler = vi.fn(({ text }: Record<string, unknown>) => Promise.resolve(String(text)));
  const set: PanelToolset = {
    instructions: "Worker",
    tools: [{ name: "finish_task", description: "Report", shape: { text: z.string() }, handler }],
  };
  let tools: PanelToolset | null = set;
  try {
    const { baseUrl } = await bridge.listen();
    const token = bridge.registerSession({ sessionKey: "job", getToolset: () => tools });
    const request = panelSessionRequests(baseUrl, "job", token);
    const call = (params: unknown) =>
      request.post("rpc", { kind: "call", name: "finish_task", params, callId: "id" });
    const first = await request.get("events");
    expect(first.headers.get("x-yaat-panel-version")).toBe("1");
    const reader = first.body!.pipeThrough(new TextDecoderStream()).getReader();
    const snapshot = async () => JSON.parse((await reader.read()).value!.slice(6)) as unknown;
    expect(await snapshot()).toMatchObject({ version: 0, tools: [{ name: "finish_task" }] });
    expect(await (await call({ text: "sent" })).json()).toEqual({ text: "sent", isError: false });
    expect(await (await call({ text: 7 })).json()).toMatchObject({ isError: true });
    tools = null;
    expect((await call({ text: "stale" })).status).toBe(403);
    bridge.notifyToolsetChanged("job");
    expect(await snapshot()).toMatchObject({ version: 1, tools: [] });
    // The stream owns toolsets. There is no per-turn polling endpoint.
    expect((await request.post("rpc", { kind: "toolset", version: 0 })).status).toBe(400);
    const pending = bridge.request("job", { kind: "subagents", method: "status" });
    const failed = expect(pending).rejects.toThrow();
    await snapshot();
    const reconnected = await request.get("events");
    await failed;
    const newReader = reconnected.body!.pipeThrough(new TextDecoderStream()).getReader();
    const next = JSON.parse((await newReader.read()).value!.slice(6)) as unknown;
    expect(next).toMatchObject({ version: 1, tools: [] });
    expect(await reader.read()).toMatchObject({ done: true });
    await newReader.cancel();
    bridge.unregisterSession("job");
    tools = set;
    const fresh = bridge.registerSession({ sessionKey: "job", getToolset: () => tools });
    expect(fresh).not.toBe(token);
    expect((await call({ text: "old generation" })).status).toBe(401);
    expect((await request.get("events", "a".repeat(64))).status).toBe(401);
    expect((await request.get("toolset", fresh)).status).toBe(404);
    expect(handler).toHaveBeenCalledTimes(1);
  } finally {
    await bridge.close();
  }
});

it("requires a live Pi stream for a call and aborts the invocation when it disconnects", async () => {
  const bridge = new PanelBridge();
  let started: AbortSignal | undefined;
  try {
    const { baseUrl } = await bridge.listen();
    const token = bridge.registerSession({
      sessionKey: "revoked",
      getToolset: () => ({
        instructions: "",
        tools: [
          {
            name: "work",
            description: "Work",
            shape: {},
            handler: async (_args, signal) => {
              started = signal;
              await new Promise<void>((resolve) =>
                signal!.addEventListener("abort", () => resolve(), { once: true }),
              );
              return "done";
            },
          },
        ],
      }),
    });
    const request = panelSessionRequests(baseUrl, "revoked", token);
    expect(
      (await request.post("rpc", { kind: "call", name: "work", callId: "not-connected" })).status,
    ).toBe(403);
    const events = await request.get("events");
    const result = request.post("rpc", { kind: "call", name: "work", callId: "call" });
    await vi.waitFor(() => expect(started).toBeDefined());
    await events.body!.cancel();
    const denied = await result;
    bridge.unregisterSession("revoked");
    expect(started?.aborted).toBe(true);
    expect(denied.status).toBe(403);
    expect(await denied.text()).not.toContain("done");
  } finally {
    await bridge.close();
  }
});

it("accepts quota only from the Pi namespace and rejects an expired steer", async () => {
  const onOp = vi.fn();
  const onQuotaReaderReady = vi.fn();
  const bridge = new PanelBridge(onQuotaReaderReady);
  try {
    const { baseUrl } = await bridge.listen();
    const token = bridge.registerSession({ sessionKey: "quota", getToolset: () => null, onOp });
    const request = panelSessionRequests(baseUrl, "quota", token);
    const stream = await request.get("events");
    const reader = stream.body!.pipeThrough(new TextDecoderStream()).getReader();
    await reader.read();
    const report = {
      quotaProviders: ["openai-codex"],
      ownerToolNames: [],
      subagentsSessionId: null,
      requiredExtensionsRegistered: false,
    };
    expect((await request.post("rpc", { kind: "ready", report })).status).toBe(200);
    expect(onQuotaReaderReady).toHaveBeenCalledWith(["openai-codex"]);
    const q = bridge.quotaReader()!;
    const reply = q.read("openai-codex", { force: true });
    const operation = JSON.parse((await reader.read()).value!.slice(6)) as PanelRequest & {
      id: string;
    };
    expect(operation).toMatchObject({ kind: "quota", provider: "openai-codex", force: true });
    const snapshot = {
      provider: "openai-codex",
      availability: "unavailable",
      observedAt: Date.now(),
      groups: [],
    };
    await request.post("rpc", { kind: "reply", id: operation.id, result: snapshot });
    expect(await reply).toEqual(snapshot);
    expect(
      (
        await request.post("rpc", {
          kind: "quota",
          snapshot: { ...snapshot, provider: "native-codex" },
        })
      ).status,
    ).toBe(400);
    await request.post("rpc", { kind: "steer", until: Date.now() - 1 });
    expect(onOp).not.toHaveBeenCalled();
    await request.post("rpc", { kind: "steer", until: Date.now() + 5000 });
    expect(onOp).toHaveBeenCalledWith({ kind: "steer", open: expect.any(Function) as unknown });
    await reader.cancel();
  } finally {
    await bridge.close();
  }
});
