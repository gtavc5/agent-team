import { expectNoContext } from "./helpers/workspace-test-frames";
import { describe, it, expect, onTestFinished, vi } from "vitest";
import { LocalHost } from "../../src/session/host";
import type { StreamEvent } from "../../src/session/types";
import { Workspace } from "../../src/workspace/workspace";
import { createWorkspace } from "./helpers/workspace-fixture";
import { FakeHost } from "./fakes";

function makeLocalWorkspace(model = "gpt-5.6-terra") {
  const host = new LocalHost("local", "Local");
  onTestFinished(() => host.close());
  const { ws, agent, registry } = createWorkspace(host, {}, model, {
    backend: model.startsWith("gpt-") ? "codex" : "pi",
  });
  const session = ws.agents.get(agent.id)!.session;
  const emit = (event: StreamEvent) => session.emit("event", event);
  const agentMsgs = () => ws.messages.filter((m) => m.kind === "agent");
  return { ws, emit, agentMsgs, session, host, registry };
}

describe("unread results", () => {
  it("counts only a conclusion or a failure, without counting output mid-turn or a tool-only result", () => {
    const { ws, emit, registry } = makeLocalWorkspace();
    ws.postSystemMessage("note");
    emit({ kind: "text_delta", content: "I will read the file" });
    emit({ kind: "tool_use", content: "Read /a", toolUseId: "t1" });
    emit({ kind: "tool_result", content: "file output", toolUseId: "t1" });
    expect(ws.getInfo(false).unread).toBe(0);
    emit({ kind: "result", content: "" });
    expect(ws.getInfo(false).unread).toBe(0);

    emit({ kind: "text_delta", content: "Interrupted partial answer" });
    emit({ kind: "result", content: "", interrupted: true });
    expect(ws.getInfo(false).unread).toBe(0);
    emit({ kind: "text_delta", content: "Final answer" });
    expect(ws.getInfo(false).unread).toBe(0);
    emit({ kind: "result", content: "" });
    expect(ws.getInfo(false)).toMatchObject({ unread: 1, lastResult: "done" });
    emit({ kind: "text_delta", content: "partial" });
    emit({ kind: "error", content: "failed" });
    expect(ws.messages.at(-1)).toMatchObject({
      status: "error",
      content: "partial",
      events: [{ kind: "error", content: "failed", contentOffset: 7 }],
    });
    expect(Workspace.fromState(ws.getState(), registry).getInfo(false)).toMatchObject({
      unread: 2,
      lastResult: "failed",
    });
  });
});

it("distinguishes unknown context from absent fresh and unloaded context", () => {
  const { ws, emit } = makeLocalWorkspace();
  expectNoContext(ws.getInfo(false).agents[0]);
  emit({ kind: "text_delta", content: "reply" });
  emit({ kind: "result", content: "", context: null });
  expect(ws.getInfo(false).agents[0].context).toBeNull();
  ws.unloadMessages();
  expectNoContext(ws.getInfo(false).agents[0]);
});

it.each(["gpt-6-astra[1m]", "deepseek-v4-pro"])(
  "only enables /fast for supported models (%s)",
  async (model) => {
    let notice: string | undefined;
    const { ws, session, emit, agentMsgs } = makeLocalWorkspace(model);
    ws.on((event) => {
      if (event.type === "extension_ui" && event.event.change.kind === "notify")
        notice = event.event.change.message;
    });
    const before = ws.messages.length;
    await ws.sendMessage("/fast on");
    expect(ws.messages).toHaveLength(before);
    if (model === "deepseek-v4-pro") {
      expect(notice).toContain("does not support Fast");
      expect(session.getState().config.fast).toBeUndefined();
      return;
    }
    expect(notice).toContain("Local Fast on");
    expect(ws.getInfo(false).agents[0].fast).toBe(true);
    emit({ kind: "text_delta", content: "hi" });
    expect(agentMsgs().at(-1)?.fast).toBe(true);
    await ws.sendMessage("/fast off");
    expect(session.getState().config.fast).toBeUndefined();
  },
);

describe("interrupting a workspace", () => {
  it("fully stops when the backend declines the interrupt", async () => {
    const host = new FakeHost();
    const { ws } = createWorkspace(host, {}, "gpt-5.6-terra", { backend: "codex" });
    const session = host.lastSession!;
    Object.assign(session, { interrupt: () => Promise.resolve(false) });
    const abort = vi.spyOn(session, "abort");
    await ws.sendMessage("long job");
    const agentMsgs = () => ws.messages.filter((m) => m.kind === "agent");
    expect(agentMsgs()[0].status).toBe("streaming");
    await ws.interruptAll();
    expect(abort).toHaveBeenCalledOnce();
    expect(agentMsgs()[0]).toMatchObject({ status: "done", content: "*\\[interrupted\\]*" });
  });
});
