// The real Server in-process saving histories into history.db. Sessions are
// in-memory stand-ins, so no CLI is spawned.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "fs";
import { savedAgent, serverDirectories, watchClient } from "./helpers/seeded-server";
import * as path from "path";
import { createHash } from "crypto";
import { DatabaseSync } from "node:sqlite";
import WebSocket from "ws";
import type { Message, WorkspaceState } from "../../src/workspace/workspace";

import { Server } from "../../src/server/server";
import { LocalHost } from "../../src/session/host";
import { HistoryDb } from "../../src/workspace/history-db";
import { historyFile } from "../../src/workspace/state";
import { FakeSession } from "./fakes";

const ENV_KEYS = ["HOME", "https_proxy", "HTTPS_PROXY", "http_proxy", "HTTP_PROXY"];
let savedEnv: Record<string, string | undefined>;
const bases: string[] = [];

beforeEach(() => {
  savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of ENV_KEYS.slice(1)) delete process.env[k];
  vi.spyOn(LocalHost.prototype, "createSession").mockImplementation(
    (_id, config) => new FakeSession(config),
  );
  vi.spyOn(LocalHost.prototype, "restoreSession").mockImplementation(
    (_id, state) => new FakeSession(state.config),
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  for (const b of bases.splice(0)) fs.rmSync(b, { recursive: true, force: true, maxRetries: 5 });
});

const until = async (cond: () => boolean, what: string) => {
  for (let i = 0; i < 1500 && !cond(); i++) await new Promise((r) => setTimeout(r, 2));
  if (!cond()) throw new Error(`timed out waiting for ${what}`);
};

// Recent, or the sweep at start archives them.
const T0 = Date.now() - 60_000;
const msg = (
  id: string,
  content: string,
  timestamp: number,
  over: Partial<Message> = {},
): Message => ({
  id,
  kind: "agent",
  agentId: "a-1",
  content,
  timestamp: T0 + timestamp,
  status: "done",
  ...over,
});

// Workspaces as the server saves them: <id>.json, and the history in
// history.db.
function seed(workspaces: Array<{ state: WorkspaceState; messages: Message[] }>) {
  const { base, root, web } = serverDirectories("agent-team-server-history-", (dir) =>
    bases.push(dir),
  );
  const dir = path.join(base, ".agent-team", "cache", "workspaces");
  fs.mkdirSync(dir, { recursive: true });
  const db = new HistoryDb(historyFile(base));
  for (const { state: s, messages } of workspaces) {
    fs.writeFileSync(path.join(dir, `${s.id}.json`), JSON.stringify({ ...s, cwd: root }));
    db.save(s.id, messages, "all");
  }
  db.close();
  fs.writeFileSync(
    path.join(base, ".agent-team", "cache", "index.json"),
    JSON.stringify({ workspaceIds: workspaces.map((w) => w.state.id) }),
  );
  vi.spyOn(console, "log").mockImplementation(() => {});
  return { base, web, dir };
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

async function start(base: string, web: string) {
  const server = new Server(0, base, web);
  const port = await server.listening;
  const ws = new WebSocket(`ws://127.0.0.1:${port}/`);
  const { frames, send } = await watchClient(ws, until);
  const search = async (query: string) => {
    const seen = frames.length;
    send({ type: "search", query });
    const r = await waitForFrame(
      frames,
      (f) => f.type === "search_results" && f.query === query,
      `search ${query}`,
      seen,
    );
    return (r.hits as Array<{ workspaceId: string; messageId: string }>).map(
      (h) => `${h.workspaceId}/${h.messageId}`,
    );
  };
  const live = (id: string) =>
    (server as unknown as { workspaces: Map<string, { messages: Message[] }> }).workspaces.get(id)!;
  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    ws.close();
    return server.close();
  };
  return { server, port, frames, send, search, live, stop };
}

type RunningHistoryServer = Awaited<ReturnType<typeof start>>;

async function withHistoryServer(
  base: string,
  web: string,
  scenario: (running: RunningHistoryServer) => void | Promise<void>,
): Promise<void> {
  const running = await start(base, web);
  try {
    await scenario(running);
  } finally {
    await running.stop();
  }
}

type Frame = Record<string, unknown>;

async function waitForFrame(
  frames: Frame[],
  matches: (frame: Frame) => boolean,
  description: string,
  after = 0,
): Promise<Frame> {
  await until(() => frames.slice(after).some(matches), description);
  return frames.slice(after).find(matches)!;
}

const workspaceFrame = (type: string, workspaceId: string) => (frame: Frame) =>
  frame.type === type && frame.workspaceId === workspaceId;

async function archiveWorkspace({ send, frames }: RunningHistoryServer, workspaceId: string) {
  send({ type: "archive_workspace", workspaceId });
  await waitForFrame(frames, workspaceFrame("workspace_archived", workspaceId), "archived");
}

async function withFreshClient(
  port: number,
  scenario: (frames: Array<Record<string, unknown>>) => void,
): Promise<void> {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/`);
  try {
    const { frames } = await watchClient(socket, until);
    scenario(frames);
  } finally {
    socket.close();
  }
}

function initialAgent(frames: Array<Record<string, unknown>>, workspaceId: string) {
  const init = frames.find((f) => f.type === "init") as {
    workspaces: Array<{ id: string; agents: Array<Record<string, unknown>> }>;
  };
  return init.workspaces.find((w) => w.id === workspaceId)!.agents[0];
}

// history.db as it is on disk, through a connection of its own.
function rows(base: string, session: string): Array<Pick<Message, "id" | "status" | "content">> {
  const db = new DatabaseSync(historyFile(base), { readOnly: true });
  try {
    return (
      db.prepare("select body from messages where session = ? order by seq").all(session) as Array<{
        body: string;
      }>
    ).map((r) => {
      const m = JSON.parse(r.body) as Message;
      return { id: m.id, status: m.status, content: m.content };
    });
  } finally {
    db.close();
  }
}

describe("a real server saving histories", () => {
  it("saves a finished message an event changes later (a background task's end)", async () => {
    const { base, web } = seed([ws("ws-a", [msg("a1", "started a task", 1000)])]);
    await withHistoryServer(base, web, async ({ live }) => {
      const w = live("ws-a") as unknown as {
        messages: Message[];
        streamed: (m: Message, e: { kind: string; content: string }) => void;
      };
      const done = w.messages[0];
      done.content = "started a task; it finished";
      w.streamed(done, { kind: "notice", content: "task done" });
      await until(
        () => rows(base, "ws-a")[0].content === "started a task; it finished",
        "the late change saved",
      );
    });
  });

  it("broadcasts and persists a cleared failure when a failed session resumes", async () => {
    const seeded = ws("ws-a", [msg("u1", "previous turn", 1000)]);
    seeded.state.attention = { unread: 1, lastResult: "failed", awaitsUser: false };
    const { base, web, dir } = seed([seeded]);
    const restore = vi.spyOn(LocalHost.prototype, "restoreSession");
    await withHistoryServer(base, web, async ({ frames }) => {
      const session = restore.mock.results.at(-1)!.value as FakeSession;
      session.isRunning = true;
      session.emit("event", { kind: "text_delta", content: "resuming externally" });
      const update = await waitForFrame(
        frames,
        workspaceFrame("workspace_attention", "ws-a"),
        "cleared attention broadcast",
      );
      expect(update).toMatchObject({ workspaceId: "ws-a", unread: 1 });
      expect(update).not.toHaveProperty("lastResult");

      const stateFile = path.join(dir, "ws-a.json");
      await until(() => {
        const saved = JSON.parse(fs.readFileSync(stateFile, "utf8")) as WorkspaceState;
        return saved.attention?.unread === 1 && saved.attention.lastResult === undefined;
      }, "cleared attention persisted");
    });

    await withHistoryServer(base, web, (fresh) => {
      const init = fresh.frames.find((f) => f.type === "init") as {
        workspaces: Array<Record<string, unknown>>;
      };
      const restored = init.workspaces.find((w) => w.id === "ws-a")!;
      expect(restored).toMatchObject({ unread: 1 });
      expect(restored).not.toHaveProperty("lastResult");
    });
  });

  it("broadcasts enrichment of an unloaded tool owner and persists the authoritative child transcript", async () => {
    const workspaceId = "ws-a";
    const taskId = "child";
    const messageId = "owner";
    const toolUseId = "tool";
    const { base, web } = seed([
      ws(workspaceId, [
        msg(messageId, "before after", 1000, {
          events: [{ kind: "tool_use", content: "call", toolUseId, contentOffset: 6 }],
        }),
      ]),
    ]);
    const restore = vi.spyOn(LocalHost.prototype, "restoreSession");
    const subagent = { taskId, description: "review" };
    const events = [{ kind: "text", content: "authoritative child output" }];
    await withHistoryServer(base, web, async ({ live, frames }) => {
      const session = restore.mock.results.at(-1)!.value as FakeSession;
      session.emit("event", { kind: "text_delta", content: "Unrelated current turn" });
      session.emit("event", {
        kind: "subagent_start",
        content: "",
        toolUseId,
        subagent: { ...subagent, status: "queued" },
      });
      session.emit("event", {
        kind: "subagent_progress",
        content: "",
        subagent: { ...subagent, status: "running" },
      });
      expect(live(workspaceId).messages[0].events?.[1].subagent?.status).toBe("running");
      session.emit("event", {
        kind: "subagent_done",
        content: "",
        subagent: { ...subagent, status: "partial", events: [{ kind: "text", content: "stale" }] },
      });
      session.emit("event", { kind: "result", content: "" });
      session.emit("event", {
        kind: "subagent_enrichment",
        content: "",
        subagent: { taskId, description: "", durationMs: 300 },
      });
      (live(workspaceId) as unknown as { unloadMessages(): void }).unloadMessages();
      session.emit("event", {
        kind: "subagent_enrichment",
        content: "",
        subagent: {
          taskId,
          description: "",
          model: "provider/model",
          effort: "high",
          durationMs: 500,
          summary: "final summary",
          events,
        },
      });
      await until(
        () =>
          frames.some(
            (f) =>
              f.type === "stream_event" &&
              (f.event as { subagent?: { transcriptRevision?: number } }).subagent
                ?.transcriptRevision === 3,
          ),
        "enrichment frame",
      );
      expect(
        frames.filter(
          (f) =>
            f.type === "stream_event" && (f.event as { kind: string }).kind.startsWith("subagent_"),
        ),
      ).toMatchObject([
        { messageId, event: { kind: "subagent_start", contentOffset: 6 } },
        { messageId, event: { kind: "subagent_progress" } },
        { messageId, event: { kind: "subagent_done" } },
        {
          messageId,
          event: {
            kind: "subagent_enrichment",
            subagent: { transcriptRevision: 2, durationMs: 300 },
          },
        },
        {
          messageId,
          event: {
            kind: "subagent_enrichment",
            subagent: { taskId, eventCount: 1, summary: "final summary", transcriptRevision: 3 },
          },
        },
      ]);
      const last = frames
        .filter((f) => (f.event as { kind: string } | undefined)?.kind === "subagent_enrichment")
        .at(-1)!;
      expect((last.event as { subagent: unknown }).subagent).not.toHaveProperty("events");
    });
    await withHistoryServer(base, web, async (fresh) => {
      fresh.send({ type: "open_workspace", workspaceId });
      fresh.send({ type: "load_message_details", workspaceId, messageId });
      fresh.send({
        type: "load_subagent_trace",
        requestId: 17,
        limit: 1,
        workspaceId,
        messageId,
        taskId,
      });
      await until(
        () => fresh.frames.some((f) => f.type === "subagent_trace_page"),
        "fresh child details",
      );
      const reply = (
        fresh.frames.find((f) => f.type === "workspace_messages")!.messages as Message[]
      ).find((m) => m.id === messageId)!;
      expect(reply.events!.map((e) => e.kind)).toEqual([
        "tool_use",
        "subagent_start",
        "subagent_done",
      ]);
      for (const e of reply.events!.slice(1)) {
        expect(e.subagent).toMatchObject({
          ...subagent,
          status: "partial",
          model: "provider/model",
          effort: "high",
          durationMs: 500,
          summary: "final summary",
          eventCount: 1,
          transcriptRevision: 3,
        });
      }
      const detail = fresh.frames.find((f) => f.type === "message_details")!.events as NonNullable<
        Message["events"]
      >;
      for (const e of detail.slice(1)) {
        expect(e.subagent).toMatchObject({ summary: "final summary", transcriptRevision: 3 });
      }
      expect(fresh.frames.find((f) => f.type === "subagent_trace_page")).toMatchObject({
        events,
        requestId: 17,
        totalEvents: 1,
        revision: 3,
      });
    });
  });

  it("the sidebar finds what was said in live and archived histories", async () => {
    const { base, web } = seed([
      ws("ws-a", [msg("u1", "the zeppelin bug again", 1000, { kind: "user", agentId: null })]),
      ws("ws-b", [msg("b1", "a narwhal in the archive", 900)], 5),
    ]);
    await withHistoryServer(base, web, async ({ search }) => {
      expect(await search("NARWHAL")).toEqual(["ws-b/b1"]);
      expect(await search("zeppelin")).toEqual(["ws-a/u1"]);
    });
  });

  // What history.db holds when the server died mid-turn: the turn as last
  // saved, still streaming.
  function crashMidTurn(base: string, session: string, m: Message): void {
    const db = new DatabaseSync(historyFile(base));
    const body = JSON.stringify(m);
    const hash = createHash("sha1").update(body).digest("base64");
    const { seq } = db
      .prepare("select max(seq) + 1 as seq from messages where session = ?")
      .get(session) as { seq: number };
    db.prepare("insert into messages values (?, ?, ?, ?, ?, ?, ?, ?)").run(
      session,
      m.id,
      seq,
      m.timestamp,
      m.kind,
      m.status,
      hash,
      body,
    );
    db.close();
  }

  async function restartedMidTurn() {
    const { base, web } = seed([
      ws("ws-a", [msg("u1", "hello", 1000, { kind: "user", agentId: null })]),
    ]);
    await (await start(base, web)).stop();
    crashMidTurn(
      base,
      "ws-a",
      msg("a1", "half an answer about quokkas", 1001, { status: "streaming" }),
    );
    return { base, web };
  }

  it("writes and indexes a turn a restart cut short at once, naming only it", async () => {
    const { base, web } = await restartedMidTurn();
    const save = vi.spyOn(HistoryDb.prototype, "save");
    await withHistoryServer(base, web, async ({ search }) => {
      const saved = rows(base, "ws-a").find((m) => m.id === "a1")!;
      expect(saved).toMatchObject({
        status: "done",
        content: "half an answer about quokkas\n\n*\\[interrupted\\]*",
      });
      const calls = save.mock.calls.filter(([s]) => s === "ws-a");
      expect(calls).toHaveLength(1);
      expect(calls[0][2]).toBeInstanceOf(Set);
      expect([...(calls[0][2] as Set<string>)]).toEqual(["a1"]);
      expect(await search("quokkas")).toEqual(["ws-a/a1"]);
    });
  });

  it("writes only what was marked as it goes, and compares every message before archiving and on shutdown", async () => {
    const { base, web } = seed([
      ws("ws-a", [
        msg("u1", "first", 1000, { kind: "user", agentId: null }),
        msg("a1", "reply", 1001),
      ]),
      ws("ws-c", [msg("c1", "other", 1000)]),
    ]);
    const save = vi.spyOn(HistoryDb.prototype, "save");
    await withHistoryServer(base, web, async (running) => {
      const { send, live } = running;
      // Changed in memory by a path that did not mark it.
      live("ws-a").messages[0].content = "first, edited";
      live("ws-c").messages[0].content = "other, edited";
      send({ type: "clear_context", workspaceId: "ws-a", agentId: "a-1" });
      await until(
        () => rows(base, "ws-a").some((m) => m.content.includes("context cleared")),
        "the system message saved",
      );
      expect(rows(base, "ws-a")[0].content).toBe("first");

      save.mockClear();
      await archiveWorkspace(running, "ws-a");
      expect(save.mock.calls.filter(([s]) => s === "ws-a").map((c) => c[2])).toEqual(["all"]);
      expect(rows(base, "ws-a")[0].content).toBe("first, edited");
      expect(rows(base, "ws-c")[0].content).toBe("other");
    });
    expect(rows(base, "ws-c")[0].content).toBe("other, edited");
  });

  it("an interrupted turn at shutdown is saved as such", async () => {
    const { base, web } = seed([ws("ws-a", [])]);
    await withHistoryServer(base, web, async ({ send, frames }) => {
      send({ type: "send_message", workspaceId: "ws-a", content: "tell me about axolotls" });
      await until(
        () =>
          frames.some(
            (f) =>
              f.type === "new_message" &&
              (f.message as Message).kind === "agent" &&
              (f.message as Message).status === "streaming",
          ),
        "the turn started",
      );
    });
    const saved = rows(base, "ws-a").filter((m) => m.content !== "tell me about axolotls");
    expect(saved.map((m) => m.status)).toEqual(["done"]);
    expect(saved[0].content).toContain("interrupted");
  });

  it("never saves an empty history over one it could not read", async () => {
    const { base, web } = seed([ws("ws-a", [msg("a1", "kept", 1000)])]);
    vi.spyOn(console, "error").mockImplementation(() => {});
    const db = new DatabaseSync(historyFile(base));
    db.prepare("insert into messages values (?, ?, ?, ?, ?, ?, ?, ?)").run(
      "ws-a",
      "a2",
      99,
      2000,
      "agent",
      "done",
      "x",
      '{"id":"a2","cont',
    );
    db.close();
    await (await start(base, web)).stop();
    const saved = new DatabaseSync(historyFile(base), { readOnly: true });
    try {
      expect(
        saved.prepare("select id from messages where session = 'ws-a' order by seq").all(),
      ).toEqual([{ id: "a1" }, { id: "a2" }]);
    } finally {
      saved.close();
    }
  });

  for (const state of ["idle", "waiting"] as const) {
    it(`omits context on clear_context (${state}) so live and fresh clients match`, async () => {
      const { base, web } = seed([
        ws("ws-a", [
          msg("u1", "first", 1000, { kind: "user", agentId: null }),
          msg("a1", "reply", 1001, { context: { tokens: 96_000, window: 1_000_000 } }),
        ]),
      ]);
      await withHistoryServer(base, web, async ({ port, frames, send, live }) => {
        if (state === "waiting") {
          const w = live("ws-a") as unknown as {
            agents: Map<string, { session: FakeSession }>;
          };
          w.agents.get("a-1")!.session.emit("runState", "waiting");
          await until(
            () =>
              frames.some(
                (f) =>
                  f.type === "agent_updated" &&
                  f.workspaceId === "ws-a" &&
                  (f.agent as { state?: string }).state === "waiting",
              ),
            "waiting state update",
          );
        } else {
          expect(initialAgent(frames, "ws-a").context).toEqual({
            tokens: 96_000,
            window: 1_000_000,
          });
        }

        const beforeClear = frames.length;
        const updates = () => frames.slice(beforeClear);
        const agentUpdated = workspaceFrame("agent_updated", "ws-a");
        const isClearMessage = (f: Frame) =>
          f.type === "new_message" && (f.message as Message).content.includes("context cleared");
        send({ type: "clear_context", workspaceId: "ws-a", agentId: "a-1" });
        await until(
          () =>
            updates().some(agentUpdated) &&
            updates().some((f) => f.workspaceId === "ws-a" && isClearMessage(f)),
          "live clear_context frames",
        );

        const liveUpdate = updates().find(agentUpdated)!;
        expect(liveUpdate.agent).toMatchObject({ state, busy: false });
        expect(liveUpdate.agent).not.toHaveProperty("context");
        const clearMessage = updates().find(isClearMessage)!;
        expect(clearMessage.message).not.toHaveProperty("context");

        await withFreshClient(port, (freshFrames) => {
          expect(initialAgent(freshFrames, "ws-a")).toEqual(liveUpdate.agent);
        });
      });
    });
  }

  it("omits context for fresh and archived workspaces, including loaded archived history", async () => {
    const { base, web } = seed([
      ws("ws-fresh", []),
      ws("ws-archived", [msg("a1", "reply", 1001, { context: null })], 5),
    ]);
    await withHistoryServer(base, web, async ({ port, frames, send }) => {
      for (const id of ["ws-fresh", "ws-archived"]) {
        const agent = initialAgent(frames, id);
        expect(agent.context).toBeUndefined();
        expect(agent).not.toHaveProperty("context");
      }

      send({ type: "open_workspace", workspaceId: "ws-archived" });
      await waitForFrame(
        frames,
        workspaceFrame("workspace_messages", "ws-archived"),
        "archived history loaded",
      );
      await withFreshClient(port, (freshFrames) => {
        const archived = initialAgent(freshFrames, "ws-archived");
        expect(archived.context).toBeUndefined();
        expect(archived).not.toHaveProperty("context");
      });
    });
  });

  it("re-sends context occupancy after an archived workspace is reloaded", async () => {
    const { base, web } = seed([
      ws("ws-a", [msg("a1", "reply", 1001, { context: { tokens: 96_000, window: 1_000_000 } })]),
    ]);
    await withHistoryServer(base, web, async (running) => {
      const { frames, send } = running;
      await archiveWorkspace(running, "ws-a");
      const beforeRestore = frames.length;
      send({ type: "unarchive_workspace", workspaceId: "ws-a" });
      const restored = await waitForFrame(
        frames,
        workspaceFrame("agent_updated", "ws-a"),
        "restored agent snapshot",
        beforeRestore,
      );
      expect(restored.agent).toMatchObject({
        context: { tokens: 96_000, window: 1_000_000 },
      });
    });
  });
});
