// Real Server and history.db, with offline sessions.
import { describe, it, expect, beforeEach, afterEach, onTestFinished, vi } from "vitest";
import * as fs from "fs";
import { deferred } from "./helpers/async";
import {
  connectClient,
  savedAgent,
  serverDirectories,
  startSeededServer,
} from "./helpers/seeded-server";
import { createHash } from "crypto";
import { DatabaseSync } from "node:sqlite";
import type { Message, WorkspaceState } from "../../src/workspace/workspace";

import type { StreamEvent } from "../../src/session/types";
import { LocalHost } from "../../src/session/host";
import { HistoryDb } from "../../src/workspace/history-db";
import { closeHistory, historyFile, saveIndex, saveWorkspace } from "../../src/workspace/state";
import { FakeSession } from "./fakes";
import { historyMessage, userMessage } from "./helpers/history";
import {
  expectNoContext,
  initialWorkspace,
  workspaceFrame,
  type Frame,
} from "./helpers/workspace-test-frames";

beforeEach(() => {
  for (const key of ["https_proxy", "HTTPS_PROXY", "http_proxy", "HTTP_PROXY"])
    vi.stubEnv(key, undefined);
  vi.spyOn(LocalHost.prototype, "createSession").mockImplementation(
    (_id, config) => new FakeSession(config),
  );
  vi.spyOn(LocalHost.prototype, "restoreSession").mockImplementation(
    (_id, state) => new FakeSession(state.config),
  );
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

// Recent, or the sweep at start archives them.
const T0 = Date.now() - 60_000;
const msg = (id: string, content: string, offset: number, over: Partial<Message> = {}) =>
  historyMessage(id, content, T0 + offset, { agentId: "a-1", ...over });
const userMsg = (id: string, content: string, offset: number) =>
  userMessage(id, content, T0 + offset);

function seed(workspaces: Array<{ state: WorkspaceState; messages: Message[] }>) {
  const home = process.env.HOME;
  const { base, root, web } = serverDirectories("agent-team-server-history-", (dir) => {
    onTestFinished(() => {
      if (home === undefined) delete process.env.HOME;
      else process.env.HOME = home;
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    });
  });
  for (const { state, messages } of workspaces)
    saveWorkspace(base, { ...state, cwd: root, messages });
  closeHistory(base);
  saveIndex(
    base,
    workspaces.map(({ state }) => state.id),
  );
  return { base, web };
}

const ws = (id: string, messages: Message[], archivedAt: number | null = null) => ({
  state: {
    id,
    name: id,
    project: "repo",
    hostId: "local",
    cwd: "",
    agents: [savedAgent("a-1", "A", "")],
    createdAt: T0,
    archivedAt,
  } as WorkspaceState,
  messages,
});

async function start({ base, web }: { base: string; web: string }) {
  const running = await startSeededServer(base, web);
  const { server, send } = running;
  const search = async (query: string) => {
    send({ type: "search", query });
    const result = await running.next("search_results");
    expect(result.query).toBe(query);
    const hits = result.hits as { workspaceId: string; messageId: string }[];
    return hits.map((h) => `${h.workspaceId}/${h.messageId}`);
  };
  return { ...running, search, live: (id: string) => server["workspaces"].get(id)! };
}

async function waitForFrame(frames: Frame[], matches: (frame: Frame) => boolean, after = 0) {
  return vi.waitFor(
    () => {
      const frame = frames.slice(after).find(matches);
      if (!frame) throw new Error("Missing expected server frame");
      return frame;
    },
    { timeout: 3000 },
  );
}

const initialAgent = (frames: Frame[], workspaceId: string) =>
  initialWorkspace(frames, workspaceId).agents[0];

function rows(base: string, session: string): Message[] {
  using db = new DatabaseSync(historyFile(base), { readOnly: true });
  return db
    .prepare("select body from messages where session = ? order by seq")
    .all(session)
    .map(({ body }) => JSON.parse(body as string) as Message);
}

// Bypass save() to reproduce a streaming or torn row left on disk.
function insertSavedRow(base: string, message: Message, body: string, seq: number) {
  using db = new DatabaseSync(historyFile(base));
  const hash = createHash("sha1").update(body).digest("base64");
  db.prepare("insert into messages values ('ws-a', ?, ?, ?, ?, ?, ?, ?)").run(
    message.id,
    seq,
    message.timestamp,
    message.kind,
    message.status,
    hash,
    body,
  );
}

const occupancy = { tokens: 96_000, window: 1_000_000 };
const firstTurn = [userMsg("u1", "first", 1000), msg("a1", "reply", 1001, { context: occupancy })];

describe("a real server saving histories", () => {
  it("persists a cleared failure after external resumption", async () => {
    const w = ws("ws-a", [userMsg("u1", "previous turn", 1000)]);
    w.state.attention = { unread: 1, lastResult: "failed", awaitsUser: false };
    const fixture = seed([w]);
    {
      await using server = await start(fixture);
      const session = server.live("ws-a").agents.get("a-1")!.session as FakeSession;
      session.isRunning = true;
      session.emit("event", { kind: "text_delta", content: "resuming externally" });
      const update = await waitForFrame(
        server.frames,
        workspaceFrame("workspace_attention", "ws-a"),
      );
      expect(update.unread).toBe(1);
      expect(update).not.toHaveProperty("lastResult");
    }
    await using fresh = await start(fixture);
    const restored = initialWorkspace(fresh.frames, "ws-a");
    expect(restored).toMatchObject({ unread: 1 });
    expect(restored).not.toHaveProperty("lastResult");
  });

  it("routes late enrichment to an unloaded owner and restores the authoritative trace", async () => {
    const owner = { workspaceId: "ws-a", messageId: "owner", taskId: "child" };
    const { workspaceId, messageId, taskId } = owner;
    const toolUseId = "tool";
    const seeded = seed([
      ws(workspaceId, [
        msg(messageId, "before after", 1000, {
          events: [{ kind: "tool_use", content: "call", toolUseId, contentOffset: 6 }],
        }),
      ]),
    ]);
    const card = { taskId, description: "review" };
    const events: StreamEvent[] = [{ kind: "text", content: "authoritative child output" }];
    const metadata = {
      model: "provider/model",
      effort: "high",
      durationMs: 500,
      summary: "final summary",
    };
    {
      await using server = await start(seeded);
      const { live, frames } = server;
      const workspace = live(workspaceId);
      const session = workspace.agents.get("a-1")!.session;
      const emit = (kind: StreamEvent["kind"], subagent?: StreamEvent["subagent"], extra = {}) =>
        session.emit("event", { kind, content: "", subagent, ...extra });
      emit("text_delta", undefined, { content: "Unrelated current turn" });
      emit("subagent_start", { ...card, status: "queued" }, { toolUseId });
      emit("subagent_progress", { ...card, status: "running" });
      expect(workspace.messages[0].events?.[1].subagent?.status).toBe("running");
      emit("subagent_done", {
        ...card,
        status: "partial",
        events: [{ kind: "text", content: "stale" }],
      });
      emit("result");
      emit("subagent_enrichment", { ...card, durationMs: 300 });
      workspace.unloadMessages();
      emit("subagent_enrichment", { ...card, ...metadata, events });
      const last = await waitForFrame(
        frames,
        (f) =>
          f.type === "stream_event" && (f.event as StreamEvent).subagent?.transcriptRevision === 3,
      );
      const childFrames = frames.filter(
        (f) => f.type === "stream_event" && (f.event as StreamEvent).kind.startsWith("subagent_"),
      );
      expect(childFrames.map((f) => f.messageId)).toEqual(Array(5).fill(messageId));
      expect(childFrames.map((f) => (f.event as StreamEvent).kind)).toEqual([
        "subagent_start",
        "subagent_progress",
        "subagent_done",
        "subagent_enrichment",
        "subagent_enrichment",
      ]);
      expect((childFrames[0].event as StreamEvent).contentOffset).toBe(6);
      expect(childFrames[3].event).toMatchObject({
        subagent: { transcriptRevision: 2, durationMs: 300 },
      });
      const finalCard = (last.event as StreamEvent).subagent;
      expect(finalCard).toMatchObject({
        ...metadata,
        taskId,
        transcriptRevision: 3,
        eventCount: 1,
      });
      expect(finalCard).not.toHaveProperty("events");
    }
    await using server = await start(seeded);
    const { send, next } = server;
    send({ type: "open_workspace", workspaceId });
    send({ type: "load_message_details", workspaceId, messageId });
    send({ type: "load_subagent_trace", requestId: 17, limit: 1, ...owner });
    const page = await next("workspace_messages");
    const reply = (page.messages as Message[]).find((m) => m.id === messageId)!;
    const details = (await next("message_details")).events as StreamEvent[];
    for (const projection of [reply.events!, details]) {
      expect(projection.map((e) => e.kind)).toEqual([
        "tool_use",
        "subagent_start",
        "subagent_done",
      ]);
      for (const { subagent } of projection.slice(1)) {
        expect(subagent).toMatchObject({
          ...card,
          ...metadata,
          status: "partial",
          eventCount: 1,
          transcriptRevision: 3,
        });
      }
    }
    expect(await next("subagent_trace_page")).toMatchObject({
      events,
      requestId: 17,
      totalEvents: 1,
      revision: 3,
    });
  });

  it("writes and indexes a turn a restart cut short at once, naming only it", async () => {
    const seeded = seed([
      ws("ws-a", [userMsg("u1", "hello", 1000)]),
      ws("ws-b", [msg("b1", "a narwhal in the archive", 900)], 5),
    ]);
    const { base } = seeded;
    const cut = msg("a1", "half an answer about quokkas", 1001, { status: "streaming" });
    insertSavedRow(base, cut, JSON.stringify(cut), 2);
    const save = vi.spyOn(HistoryDb.prototype, "save");
    await using server = await start(seeded);
    const { search } = server;
    const saved = rows(base, "ws-a").find((m) => m.id === "a1")!;
    expect(saved).toMatchObject({
      status: "done",
      content: "half an answer about quokkas\n\n*\\[interrupted\\]*",
    });
    const calls = save.mock.calls.filter(([s]) => s === "ws-a");
    expect(calls).toHaveLength(1);
    expect(calls[0][2]).toEqual(new Set(["a1"]));
    expect(await search("quokkas")).toEqual(["ws-a/a1"]);
    expect(await search("NARWHAL")).toEqual(["ws-b/b1"]);
  });

  it("writes only what was marked as it goes, and compares every message before archiving and on shutdown", async () => {
    const seeded = seed([ws("ws-a", firstTurn), ws("ws-c", [msg("c1", "other", 1000)])]);
    const { base } = seeded;
    const save = vi.spyOn(HistoryDb.prototype, "save");
    {
      await using running = await start(seeded);
      const { send, live, frames } = running;
      // Changed in memory by a path that did not mark it.
      live("ws-a").messages[0].content = "first, edited";
      live("ws-c").messages[0].content = "other, edited";
      send({ type: "send_message", workspaceId: "ws-a", content: "new prompt" });
      await vi.waitFor(() =>
        expect(rows(base, "ws-a").some((m) => m.content === "new prompt")).toBe(true),
      );
      const session = live("ws-a").agents.get("a-1")!.session;
      session.emit("event", { kind: "result", content: "", context: occupancy });
      (session as FakeSession).isRunning = false;
      session.emit("runState", "idle");
      expect(rows(base, "ws-a")[0].content).toBe("first");

      save.mockClear();
      send({ type: "archive_workspace", workspaceId: "ws-a" });
      await running.next("workspace_archived");
      expect(save.mock.calls.filter(([s]) => s === "ws-a").map((c) => c[2])).toEqual(["all"]);
      expect(rows(base, "ws-a")[0].content).toBe("first, edited");
      expect(rows(base, "ws-c")[0].content).toBe("other");
      send({ type: "open_workspace", workspaceId: "ws-a" });
      await waitForFrame(frames, workspaceFrame("workspace_messages", "ws-a"));
      expectNoContext(initialAgent((await connectClient(running.port)).frames, "ws-a"));
      const before = frames.length;
      send({ type: "unarchive_workspace", workspaceId: "ws-a" });
      const restored = await waitForFrame(frames, workspaceFrame("agent_updated", "ws-a"), before);
      expect(restored.agent).toMatchObject({ context: occupancy });
      expect(live("ws-a").messages[0].content).toBe("first, edited");
      send({ type: "send_message", workspaceId: "ws-c", content: "fresh" });
      const started = await waitForFrame(
        frames,
        (f) =>
          workspaceFrame("new_message", "ws-c")(f) && (f.message as Message).status === "streaming",
      );
      expect((started.message as Message).kind).toBe("agent");
    }
    const saved = rows(base, "ws-c");
    expect(saved[0].content).toBe("other, edited");
    expect(saved.at(-1)).toMatchObject({ kind: "agent", status: "done" });
    expect(saved.at(-1)?.content).toContain("interrupted");
  });

  it("keeps a history resident if archive eviction cannot save, then sweeps and reopens it", async () => {
    const workspaceId = "ws-a";
    const seeded = seed([ws(workspaceId, firstTurn)]);
    await using running = await start(seeded);
    const { send, next, live, server } = running;
    const workspace = live(workspaceId);
    workspace.messages[0].content = "an edit kept in memory";
    workspace.touch([workspace.messages[0].id]);
    vi.spyOn(HistoryDb.prototype, "save").mockImplementationOnce(() => {
      throw new Error("simulated archive write failure");
    });
    send({ type: "archive_workspace", workspaceId });
    expect((await next("error")).message).toContain("archive write failure");
    expect(workspace.messagesLoaded).toBe(true);
    expect(workspace.hasChanges()).toBe(true);
    expect(rows(seeded.base, workspaceId)[0].content).toBe("first");
    expect(running.all("workspace_archived")).toEqual([]);

    server["sweepArchives"]();
    expect(workspace.messagesLoaded).toBe(false);
    expect(rows(seeded.base, workspaceId)[0].content).toBe("an edit kept in memory");
    send({ type: "open_workspace", workspaceId });
    const page = await next("workspace_messages");
    expect((page.messages as Message[]).map((message) => message.content)).toEqual([
      "an edit kept in memory",
      "reply",
    ]);
    expect(workspace.isArchived).toBe(true);
  });

  it("never saves an empty history over one it could not read", async () => {
    const seeded = seed([ws("ws-a", [msg("a1", "kept", 1000)])]);
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { base } = seeded;
    insertSavedRow(base, msg("a2", "", 2000), '{"id":"a2","cont', 99);
    await (await start(seeded)).stop();
    using saved = new DatabaseSync(historyFile(base), { readOnly: true });
    expect(
      saved.prepare("select id from messages where session = 'ws-a' order by seq").all(),
    ).toEqual([{ id: "a1" }, { id: "a2" }]);
  });

  it("refuses to clear while working; clearing while waiting converges with a fresh client", async () => {
    await using server = await start(seed([ws("ws-a", firstTurn)]));
    const { port, frames, send, live } = server;
    const workspace = live("ws-a");
    const session = workspace.agents.get("a-1")!.session as FakeSession;
    expect(initialAgent(frames, "ws-a").context).toEqual(occupancy);
    session.isRunning = true;
    expect(workspace.clearContext("a-1")).toBe(false);
    expect(workspace.getInfo(false).agents[0].context).toEqual(occupancy);
    session.isRunning = false;
    session.emit("runState", "waiting");
    expect(workspace.isIdle).toBe(false);
    const update = workspaceFrame("agent_updated", "ws-a");
    await waitForFrame(
      frames,
      (f) => update(f) && (f.agent as { state?: string }).state === "waiting",
    );
    const before = frames.length;
    send({ type: "clear_context", workspaceId: "ws-a", agentId: "a-1" });
    const cleared = await waitForFrame(frames, update, before);
    expect(cleared.agent).toMatchObject({ state: "waiting", busy: false });
    expect(cleared.agent).not.toHaveProperty("context");
    const note = await waitForFrame(frames, workspaceFrame("new_message", "ws-a"), before);
    expect(note.message).not.toHaveProperty("context");
    expect(initialAgent((await connectClient(port)).frames, "ws-a")).toEqual(cleared.agent);
  });

  it("drops stale search replies when a newer search arrives from the same client", async () => {
    await using running = await start(
      seed([ws("ws-a", [msg("m1", "alpha first", 1000), msg("m2", "beta second", 2000)])]),
    );
    const { HistoryService } = await import("../../src/workspace/history-service");
    const first = deferred<Awaited<ReturnType<typeof HistoryService.prototype.searchNamed>>>();
    vi.spyOn(HistoryService.prototype, "searchNamed").mockReturnValueOnce(first.promise);

    const before = running.frames.length;
    running.send({ type: "search", query: "alpha" });
    running.send({ type: "search", query: "beta" });
    const latest = await waitForFrame(running.frames, (f) => f.type === "search_results", before);
    expect(latest.query).toBe("beta");
    expect(latest.hits).toMatchObject([{ workspaceId: "ws-a", messageId: "m2" }]);
    first.resolve({ hits: [], more: false, pending: 0 });
    running.send({ type: "ping" });
    // The released promise settles before the server handles the next socket message.
    await waitForFrame(running.frames, (f) => f.type === "pong", before);
    const replies = running.frames.slice(before).filter((f) => f.type === "search_results");
    expect(replies.map((f) => f.query)).toEqual(["beta"]);
  });
});
