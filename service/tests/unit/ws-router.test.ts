import { expect, it, onTestFinished, vi } from "vitest";
import type WebSocket from "ws";
import {
  isServerWsMessage,
  MAX_ADMITTED_REQUEST_IDS,
  parseClientWsMessage,
} from "../../../shared/ws-protocol";
import { newMessageFrame } from "../../src/server/transcript-wire";
import { WorkspaceHub, type WorkspaceHubDeps } from "../../src/server/workspace-hub";
import { WorkspaceRegistry } from "../../src/server/workspace-registry";
import { WsMessageRouter, type WsRouterDeps } from "../../src/server/ws-router";
import { QuestionDialogs } from "../../src/session/questions";
import { RunGate } from "../../src/storage/run-gate";
import { makeUserMessage } from "../../src/workspace/dispatcher";
import { closeHistory, loadAll, saveIndex, saveWorkspace } from "../../src/workspace/state";
import { Workspace } from "../../src/workspace/workspace";
import { FakeHost } from "./fakes";
import { testDirectory } from "./helpers/temp-directory";
import { createWorkspace } from "./helpers/workspace-fixture";
import { setupProjects } from "./projectHarness";

it.each(["root", "aside"] as const)(
  "returns late and missing receipts for standalone Chat %s questions",
  async (kind) => {
    const h = setupProjects();
    const registry = new WorkspaceRegistry();
    const chat = new Workspace("chat", "Chat", "repo", "local", h.root, h.registry);
    h.workspaces.set(chat.id, chat);
    registry.add(chat);
    const ws =
      kind === "root" ? chat : new Workspace("aside", "Aside", "repo", "local", h.root, h.registry);
    if (kind === "aside") {
      ws.aside = {
        parentWorkspaceId: chat.id,
        anchorMessageId: "m",
        anchor: { messageId: "m", author: "A", content: "Hi" },
        advisors: {},
      };
      registry.add(ws);
    }
    h.host.addAgent(ws, "Assistant", "gpt-5.4", "a", "#333");
    const agent = ws.resolveAgent()!.info;
    const owner = { workspaceId: ws.id, agentId: agent.id, processGeneration: 1 };
    const session = h.session(ws);
    const dialogs = new QuestionDialogs(
      () => owner,
      (event, dialog, reason) => session.emit(event, dialog, reason),
      () => 0,
    );
    Object.assign(session, { respondToUiDialog: dialogs.respond.bind(dialogs) });
    const questions = [{ id: "q", question: "Where?", options: [] }];
    const signal = new AbortController().signal;
    // Read-only Asides accept session UI requests but never gain a write tool.
    const result =
      kind === "root"
        ? session.projectTool("ask_questions").handler({ questions }, signal, undefined, dialogs)
        : dialogs.ask(questions, signal);
    const { requestId } = dialogs.requests[0];
    const identity = { ...owner, requestId };
    const sent: unknown[] = [];
    const router = new WsMessageRouter({
      registry,
      workspaceHub: { isProjectSealed: () => false },
      dispatchAllowed: () => true,
      wsHub: { sendJson: (_ws: WebSocket, frame: unknown) => sent.push(frame) },
    } as unknown as WsRouterDeps);
    const answer = { requestId, answers: [{ id: "q", selected: [], other: "Here" }] };
    expect(ws.respondToUiDialog(agent.id, 1, requestId, answer, "lead")).toBe("forbidden");
    const send = () =>
      router.handleMessage({} as WebSocket, {
        type: "ui_dialog_response",
        ...identity,
        answers: answer.answers,
      });
    send();
    expect(JSON.parse(await result)).toMatchObject({ status: "timed_out" });
    send();
    await Promise.resolve();
    expect(sent).toMatchObject([
      { type: "ui_dialog_rejected", ...identity, expired: true },
      { type: "ui_dialog_resolved", ...identity, reason: "not_found" },
    ]);
    expect(sent.every(isServerWsMessage)).toBe(true);
  },
);

it("requires an explicit archive purge scope", () => {
  const type = "purge_archived";
  for (const raw of [{}, { projectId: "" }, { projectId: " " }, { projectId: 1 }]) {
    expect(parseClientWsMessage({ type, ...raw })).toEqual({
      ok: false,
      error: "Invalid purge_archived scope",
    });
  }
  for (const projectId of [null, "project-1"]) {
    const message = { type, projectId };
    expect(parseClientWsMessage(message)).toEqual({ ok: true, message });
  }
});

it("rejects incomplete or ambiguous archive selections", () => {
  const type = "delete_archived_matches";
  const target = { workspaceId: "one", projectId: null, archivedAt: 1 };
  for (const targets of [
    undefined,
    [],
    [target, null],
    [target, { ...target, archivedAt: 2 }],
    [{ ...target, workspaceId: " " }],
    [{ ...target, projectId: undefined }],
    [{ ...target, projectId: "" }],
    [{ ...target, archivedAt: null }],
    [{ ...target, archivedAt: "1" }],
    [{ ...target, archivedAt: -1 }],
    [{ ...target, archivedAt: Infinity }],
  ])
    expect(parseClientWsMessage({ type, targets }).ok).toBe(false);
});

it("parses set_default_agent and optional promote_chat.primaryAgentId", () => {
  const workspaceId = "room";
  for (const message of [
    { type: "set_default_agent", workspaceId, agentId: "agent" },
    { type: "promote_chat", workspaceId },
    { type: "promote_chat", workspaceId, primaryAgentId: "agent" },
  ])
    expect(parseClientWsMessage(message)).toEqual({ ok: true, message });
  for (const raw of [
    { type: "set_default_agent", workspaceId },
    { type: "set_default_agent", workspaceId, agentId: 1 },
    { type: "set_default_agent", agentId: "agent" },
    { type: "promote_chat", workspaceId, primaryAgentId: null },
    { type: "promote_chat", workspaceId, primaryAgentId: 1 },
  ])
    expect(parseClientWsMessage(raw)).toEqual({ ok: false, error: `Invalid ${raw.type} payload` });
});

it("rejects default changes outside a live main room and refuses unknown agents", () => {
  const h = sends();
  const first = h.ws.resolveAgent()!;
  const other = h.ws.addAgent("Standby", first.info.model, "S", "blue", {});
  const aside = new Workspace("aside", "Aside", h.ws.cwd, h.ws.hostId, h.dir, h.hostRegistry);
  aside.aside = {
    parentWorkspaceId: h.ws.id,
    anchorMessageId: "anchor",
    anchor: { messageId: "anchor", author: "User", content: "Anchor" },
    advisors: {},
  };
  h.registry.add(aside);
  const change = (workspaceId: string, agentId = other.id) =>
    h.handle({ type: "set_default_agent", workspaceId, agentId });
  change(aside.id);
  h.ws.archivedAt = 1;
  change(h.ws.id);
  h.ws.archivedAt = null;
  h.ws.sealed = true;
  change(h.ws.id);
  h.ws.sealed = false;
  change(h.ws.id, "unknown");
  expect(h.frames.filter((f) => f.type === "error").map((f) => f.message)).toEqual([
    "Operation not supported on aside room",
    "Workspace is archived",
    "Project is sealed",
    "Agent not found",
  ]);
  expect(h.ws.resolveAgent()).toBe(first);
  expect(h.save).not.toHaveBeenCalled();
});

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

function holdImage() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function sends() {
  const dir = testDirectory("yaat-router-intents-");
  const host = new FakeHost();
  const gate = new RunGate();
  const registry = new WorkspaceRegistry();
  const dispatchAllowed = () => gate.allowed;
  const frames: Array<Record<string, unknown>> = [];
  const { ws, registry: hostRegistry } = createWorkspace(host, {
    canDispatch: () => gate.allowed && !registry.isRelocating(ws.id),
    onSaveNow: () => save(),
    onNewMessage: (id, msg) => frames.push(newMessageFrame(id, msg)),
  });
  const save = vi.fn(() => saveWorkspace(dir, ws.getState()));
  frames.length = 0;
  registry.add(ws);
  saveIndex(dir, [ws.id]);
  onTestFinished(async () => {
    await ws.dispose();
    closeHistory(dir);
  });

  const wsHub = {
    sendJson: (_socket: WebSocket, frame: Record<string, unknown>) => {
      frames.push(frame);
    },
    sendError: (_socket: WebSocket, message: string, opts?: Record<string, unknown>) => {
      frames.push({ type: "error", message, ...opts });
    },
  };
  const workspaceHub = new WorkspaceHub({
    registry,
    wsHub,
    dispatchAllowed,
    residency: { load: () => true, schedule: () => {} },
    config: () => ({ presets: [], user: { name: "Test", avatar: "" } }),
    catalog: { models: [], auth: null },
    quotaService: { state: () => null },
    globalFast: { current: () => null },
    hostRegistry,
    projects: () => ({
      list: () => [],
      issueSets: () => ({}),
      awaitsUser: () => false,
      attentionState: () => ({ pendingDecision: false, needsReview: false }),
    }),
    schedules: { list: () => [] },
  } as unknown as WorkspaceHubDeps);
  const fetchImages = vi.fn(async () => {});
  const works: Promise<unknown>[] = [];
  const router = new WsMessageRouter({
    registry,
    workspaceHub,
    wsHub,
    uploadsDir: dir,
    dispatchAllowed,
    track: <T>(work: Promise<T>) => {
      const tracked = gate.track(work);
      works.push(tracked);
      return tracked;
    },
    fetchRemoteImages: fetchImages,
  } as unknown as WsRouterDeps);
  const flush = async () => {
    while (works.length) await Promise.all(works.splice(0));
  };
  const tabs = [{} as WebSocket, {} as WebSocket];
  const send = (requestId: string, content: string, tab = 0, withImage = false) =>
    router.handleMessage(tabs[tab], {
      type: "send_message",
      workspaceId: ws.id,
      requestId,
      content,
      ...(withImage && { images: [{ name: "missing.png", url: "/uploads/missing.png" }] }),
    });
  return {
    ws,
    registry,
    hostRegistry,
    workspaceHub,
    dir,
    gate,
    frames,
    save,
    fetchImages,
    flush,
    send,
    handle: (message: object) => router.handleMessage(tabs[0], message),
  };
}

const receipt = (requestId: string) => ({ type: "send_receipt", requestId, conversational: true });

it("admits distinct tab intents and returns the same conversational receipt for one repeated UUID", async () => {
  const h = sends();
  const image = holdImage();
  h.fetchImages.mockReturnValueOnce(image.promise);
  h.send(uuid(1), "from tab one", 0, true);
  h.send(uuid(1), "from tab one", 1);
  h.send(uuid(2), "from tab two", 1);
  image.resolve();
  await h.flush();
  h.send(uuid(1), "must not send again", 1, true);
  await h.flush();
  expect(h.frames.filter((f) => f.type === "send_receipt")).toEqual([
    receipt(uuid(1)),
    receipt(uuid(1)),
    receipt(uuid(2)),
    receipt(uuid(1)),
  ]);
  expect(h.ws.messages.filter((m) => m.kind === "user").map((m) => m.content)).toEqual([
    "from tab one",
    "from tab two",
  ]);
  expect(h.fetchImages).toHaveBeenCalledOnce();
  expect(h.workspaceHub.initPayload("test", false).admittedRequestIds).toEqual({
    [h.ws.id]: { [uuid(1)]: true, [uuid(2)]: true },
  });
});

it("blocks both waiting duplicates and cached receipts during attachment and preserves admission after reopening", async () => {
  const h = sends();
  h.send(uuid(1), "/model");
  await h.flush();
  expect(h.frames).toContainEqual({ type: "send_receipt", requestId: uuid(1) });
  const image = holdImage();
  h.fetchImages.mockReturnValueOnce(image.promise);
  h.send(uuid(2), "during attachment", 0, true);
  h.send(uuid(2), "during attachment", 1);
  const { ws, registry, workspaceHub } = h;
  registry.relocating = new Set([ws.id]);
  expect(workspaceHub.getRequestAdmission(ws.id, uuid(1))).toBeUndefined();
  h.send(uuid(1), "/model", 1);
  h.send(uuid(2), "during attachment", 1);
  await ws.closeForAttachment();
  image.resolve();
  await h.flush();
  expect(
    h.frames.filter((f) => f.type === "error").map((f) => [f.requestId, f.message, f.retryable]),
  ).toEqual([
    [uuid(1), "Project attachment in progress", true],
    [uuid(2), "Project attachment in progress", true],
    [uuid(2), "Project attachment in progress", true],
    [uuid(2), "Project attachment in progress", true],
  ]);
  ws.reopenAfterAttachment(ws.attachmentState("Promoted", ws.cwd));
  registry.relocating = undefined;
  h.gate.seal();
  expect(workspaceHub.getRequestAdmission(ws.id, uuid(1))).toBeUndefined();
  h.gate.unseal();
  ws.sealed = true;
  expect(workspaceHub.getRequestAdmission(ws.id, uuid(1))).toBeUndefined();
  ws.sealed = false;
  h.send(uuid(1), "must not send again", 1);
  expect(h.frames.filter((f) => f.type === "send_receipt")).toEqual([
    { type: "send_receipt", requestId: uuid(1) },
    { type: "send_receipt", requestId: uuid(1) },
  ]);
  expect(ws.messages.filter((m) => m.kind === "user").map((m) => m.content)).toEqual(["/model"]);
});

it("rejects both sockets retryably when attachment starts during an asynchronous reload", async () => {
  const h = sends();
  const reload = holdImage();
  h.ws.resolveAgent()!.session.reload = () => reload.promise;
  h.send(uuid(1), "/reload");
  h.send(uuid(1), "/reload", 1);
  h.registry.relocating = new Set([h.ws.id]);
  reload.resolve();
  await h.flush();
  expect(h.frames).toEqual(
    [0, 1].map(() => ({
      type: "error",
      message: "Project attachment in progress",
      requestId: uuid(1),
      retryable: true,
    })),
  );
});

it("does not expose failed writes as admissions for a waiting duplicate or a handled slash command", async () => {
  const h = sends();
  const image = holdImage();
  h.fetchImages.mockReturnValueOnce(image.promise);
  const priorMessages = h.ws.messages.slice();
  h.save.mockImplementation(() => {
    throw new Error("disk full");
  });
  h.send(uuid(1), "not admitted", 0, true);
  h.send(uuid(1), "not admitted", 1);
  image.resolve();
  await h.flush();
  h.send(uuid(2), "/model invalid");
  await h.flush();
  expect(h.frames).toEqual(
    [uuid(1), uuid(1), uuid(2)].map((requestId) => ({
      type: "error",
      message: "disk full",
      requestId,
      retryable: false,
    })),
  );
  expect(h.ws.messages).toEqual(priorMessages);
  expect(h.workspaceHub.initPayload("test", false).admittedRequestIds).toEqual({});
  h.save.mockReset();
  h.send(uuid(1), "admitted now");
  await h.flush();
  expect(h.frames).toContainEqual(receipt(uuid(1)));
});

it("loads a bounded set of UUID admissions from history, including the original receipt kind", async () => {
  const h = sends();
  for (let i = 0; i < MAX_ADMITTED_REQUEST_IDS; i++) {
    h.ws.messages.push(
      makeUserMessage(`prior ${i}`, "done", { clientRequestId: uuid(i), timestamp: i }),
    );
  }
  const latest = uuid(MAX_ADMITTED_REQUEST_IDS);
  h.send(latest, "last admitted");
  await h.flush();
  closeHistory(h.dir);
  const restored = Workspace.fromState(loadAll(h.dir)[0], h.hostRegistry);
  onTestFinished(() => restored.dispose());
  const ids = Object.keys(restored.getRecentAdmissions() ?? {});
  expect(ids).toHaveLength(MAX_ADMITTED_REQUEST_IDS);
  expect(ids[0]).toBe(uuid(1));
  expect(ids.at(-1)).toBe(latest);
  expect(restored.getRequestAdmission(latest)).toBe(true);
  expect(restored.getMessages().find((m) => m.clientRequestId === latest)?.content).toBe(
    "last admitted",
  );
});
