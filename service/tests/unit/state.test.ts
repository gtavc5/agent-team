import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it } from "vitest";
import { HostRegistry, LocalHost } from "../../src/session/host";
import { initializePrivateStorage, yaatLayout } from "../../src/storage/layout";
import {
  closeHistory,
  deleteWorkspaceState,
  historyFile,
  historyOf,
  loadAll,
  loadWorkspaceMessages,
  readIndexedStates,
  saveIndex,
  saveWorkspace,
} from "../../src/workspace/state";
import { type Message, type WorkspaceState } from "../../src/workspace/types";
import { Workspace } from "../../src/workspace/workspace";
import { emptyUsage } from "./fakes";
import { historyMessage, userMessage } from "./helpers/history";
import { startSeededServer } from "./helpers/seeded-server";
import { testDirectory } from "./helpers/temp-directory";

const id = "ws-1";
const agent = { id: "a", name: "A", model: "model", avatar: "", color: "", isDefault: true };
let base: string;
beforeEach(() => {
  base = testDirectory("yaat-state-");
});
afterEach(() => closeHistory(base));

function workspace(
  messages: Message[] = [userMessage("m1", 'line one\nline "two"\n\n中文')],
): WorkspaceState {
  return {
    id,
    name: "Session",
    project: "project",
    hostId: "local",
    cwd: base,
    agents: [],
    createdAt: 1,
    messages,
  };
}

function writeLegacyMetadata(value: unknown) {
  const file = yaatLayout(base).workspaceMetadataFile(id);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value));
  saveIndex(base, [id]);
  return file;
}

function stored() {
  closeHistory(base);
  return loadWorkspaceMessages(base, id);
}

const malformedBody = '{"id":"m1","cont';
function corruptHistory(body = malformedBody) {
  using db = new DatabaseSync(historyFile(base));
  db.prepare("update messages set body = ? where session = ? and id = ?").run(body, id, "m1");
}

it("refuses unmigrated inline history without rewriting the file", () => {
  const legacy = workspace();
  const file = writeLegacyMetadata(legacy);
  expect(() => loadAll(base)).toThrow("still holds its messages, from before history.db");
  expect(fs.readFileSync(file, "utf8")).toBe(JSON.stringify(legacy));
});

it.each(["{", "null", '{"workspaceIds":["../outside"]}', '{"workspaceIds":["ws-1","ws-1"]}'])(
  "refuses a corrupt index without rewriting it (%s)",
  (content) => {
    saveIndex(base, [id]);
    const file = yaatLayout(base).workspaceIndexFile;
    fs.writeFileSync(file, content);
    expect(() => [...readIndexedStates(base)]).toThrow();
    expect(() => loadAll(base)).toThrow();
    expect(fs.readFileSync(file, "utf8")).toBe(content);
  },
);

it("requires every indexed workspace for operations using strict metadata", () => {
  saveWorkspace(base, workspace());
  saveIndex(base, [id, "missing"]);
  expect(() => [...readIndexedStates(base)]).toThrow("Missing indexed workspace metadata");
  const reported: string[] = [];
  expect(loadAll(base, (id) => reported.push(id)).map((state) => state.id)).toEqual([id]);
  expect(reported).toEqual(["missing"]);
});

it.each(["explicit", "anchor-only", "invalid anchor"] as const)(
  "restores and resaves legacy Pi identity and child transcript (%s)",
  async (mode) => {
    const sessionId = "11111111-2222-4333-8444-555555555555";
    const sessionFile = path.join(base, "legacy-session.jsonl");
    const anchor = {
      explicit: { sessionId: "stale-id", sessionFile: path.join(base, "stale.jsonl") },
      "anchor-only": { sessionId, sessionFile },
      "invalid anchor": { sessionId: "", sessionFile: "" },
    }[mode];
    const oldRun = {
      mode: "single",
      asyncDir: path.join(base, "old-run"),
      startedAt: 1,
      ownerMessageId: "r",
      toolCallId: "old-tool",
      children: [],
    };
    const session = {
      config: { cwd: base, backend: "pi" as const },
      usage: emptyUsage,
      sessionId: mode === "explicit" ? sessionId : null,
      ...(mode === "explicit" && { sessionFile }),
      persistedSessionAnchor: { ...anchor, leafId: "end", entryCount: 4 },
      expectedLeafAnchorId: "end",
      minEntryCount: 4,
      activeAsyncRuns: [{ ...oldRun, runId: "old-active" }],
      settledAsyncRuns: [{ ...oldRun, runId: "old-settled" }],
    };
    const messages = [
      userMessage("u", "Previous question"),
      historyMessage("r", "Previous reply", 2, {
        events: [
          {
            kind: "subagent_start",
            content: "",
            subagent: {
              taskId: 'pi-subagent-tree:["run-1",[["subagent","child-1"]]]',
              description: "Legacy child",
              status: "completed",
              cancellable: false,
              events: [{ kind: "thinking", content: "Earlier child work" }],
            },
          },
        ],
      }),
    ];
    saveWorkspace(base, { ...workspace(messages), agents: [{ ...agent, session }] });
    saveIndex(base, [id]);
    closeHistory(base);
    const registry = new HostRegistry();
    const host = new LocalHost("local", "Local");
    registry.register(host);
    const restored = Workspace.fromState(loadAll(base)[0], registry);
    try {
      const state = restored.getState();
      const { config, ...identity } = state.agents[0].session;
      expect(config.backend).toBe("pi");
      expect(identity).toEqual({
        usage: emptyUsage,
        sessionId: mode === "invalid anchor" ? null : sessionId,
        sessionFile: mode === "invalid anchor" ? null : sessionFile,
        asyncTasks: [],
      });
      expect(state.messages).toEqual(messages);
      saveWorkspace(base, state);
      const [reloaded] = loadAll(base);
      expect(reloaded.agents[0].session).toEqual(state.agents[0].session);
      expect(reloaded.messages).toEqual(messages);
    } finally {
      await restored.dispose();
      await host.close();
    }
  },
);

it("rolls back disk-full history writes and retries them on the next save", () => {
  const messages = [userMessage("a", "one"), userMessage("b", "two")];
  const state = workspace(messages);
  saveWorkspace(base, state);
  // Cap the real SQLite database rather than throwing from a mocked writer.
  const { db } = historyOf(base) as unknown as { db: DatabaseSync };
  const { page_count } = db.prepare("pragma page_count").get() as { page_count: number };
  db.exec(`pragma max_page_count = ${page_count}`);
  messages[0] = { ...messages[0], content: "one, edited" };
  messages.push(userMessage("c", randomBytes(16_384).toString("base64")));
  expect(() => saveWorkspace(base, state, new Set(["a"]))).toThrow(/full/);
  expect(loadWorkspaceMessages(base, id).map((m) => m.content)).toEqual(["one", "two"]);
  db.exec("pragma max_page_count = 1073741823");
  saveWorkspace(base, state, new Set(["a"]));
  expect(stored()).toEqual(messages);
});

it("writes only named edits, always discovers new and removed rows, and skips unchanged saves", () => {
  const a = userMessage("a", "one");
  const b = userMessage("b", "two");
  const c = userMessage("c", "three");
  const messages = [a, b];
  const state = workspace(messages);
  expect(saveWorkspace(base, state)).toBe(true);
  messages.splice(0, 2, { ...a, content: "edited a" }, { ...b, content: "edited b" }, c);
  expect(saveWorkspace(base, state, new Set(["b"]))).toBe(true);
  expect(stored()).toEqual([a, messages[1], c]);
  expect(saveWorkspace(base, state, new Set())).toBe(false);
  expect(saveWorkspace(base, state, "all")).toBe(true);
  expect(saveWorkspace(base, state, "all")).toBe(false);
  messages.splice(1, 1);
  expect(saveWorkspace(base, state, new Set())).toBe(true);
  expect(stored()).toEqual(messages);
});

it.each([false, true])(
  "resaving an unloaded archive preserves history (corrupt: %s)",
  (corrupt) => {
    const state = workspace();
    saveWorkspace(base, state);
    saveIndex(base, [id]);
    if (corrupt) corruptHistory();

    saveWorkspace(base, { ...state, messages: undefined, archivedAt: 42 });
    expect(loadAll(base)[0]).toMatchObject({ archivedAt: 42 });
    expect(loadAll(base)[0].messages).toBeUndefined();
    if (!corrupt) {
      expect(stored()).toEqual(state.messages);
    } else {
      using db = new DatabaseSync(historyFile(base));
      expect(db.prepare("select body from messages").get()).toEqual({ body: malformedBody });
      expect(() => loadWorkspaceMessages(base, id)).toThrow();
      expect(loadWorkspaceMessages(base, "missing")).toEqual([]);
    }
  },
);

it("leaves malformed archived history unloaded across reopen and shutdown", async () => {
  fs.writeFileSync(path.join(base, "config.toml"), "[pi]\nenabled = false\n");
  fs.writeFileSync(path.join(base, "index.html"), "<html></html>");
  saveWorkspace(base, { ...workspace(), archivedAt: 42 });
  saveIndex(base, [id]);
  const malformed = JSON.stringify({ ...workspace().messages![0], content: 123 });
  corruptHistory(malformed);
  closeHistory(base);
  {
    await using running = await startSeededServer(base);
    running.send({ type: "open_workspace", workspaceId: id });
    expect((await running.next("error")).message).toContain(
      'History of "Session" could not be read',
    );
    expect(running.all("workspace_messages")).toEqual([]);
  }
  using db = new DatabaseSync(historyFile(base), { readOnly: true });
  expect(db.prepare("select body from messages").get()).toEqual({ body: malformed });
});

it("checkpoints closed history, then deletes both durable rows and workspace metadata", () => {
  const layout = yaatLayout(base);
  const state = workspace();
  saveWorkspace(base, state);
  closeHistory(base);
  const wal = `${historyFile(base)}-wal`;
  expect(fs.existsSync(wal) ? fs.statSync(wal).size : 0).toBe(0);
  expect(loadWorkspaceMessages(base, id)).toEqual(state.messages);
  deleteWorkspaceState(base, id);
  expect(fs.existsSync(layout.workspaceMetadataFile(id))).toBe(false);
  expect(stored()).toEqual([]);
});

it.skipIf(process.platform === "win32")("keeps workspace state and SQLite files private", () => {
  const layout = yaatLayout(base);
  saveWorkspace(base, workspace());
  saveIndex(base, [id]);
  const metadata = layout.workspaceMetadataFile(id);
  expect(fs.statSync(path.dirname(metadata)).mode & 0o777).toBe(0o700);
  const history = historyFile(base);
  for (const file of [
    metadata,
    layout.workspaceIndexFile,
    history,
    `${history}-wal`,
    `${history}-shm`,
  ])
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
});

it.skipIf(process.platform === "win32")("never chmods an outside hard link on startup", () => {
  const layout = yaatLayout(base);
  const external = path.join(testDirectory("yaat-outside-"), "operator-note");
  fs.writeFileSync(external, "keep", { mode: 0o644 });
  fs.mkdirSync(layout.projectsDir);
  fs.linkSync(external, path.join(layout.projectsDir, "note"));
  const mode = fs.statSync(external).mode;
  expect(() => initializePrivateStorage(layout)).toThrow("hard-linked");
  expect(fs.statSync(external).mode).toBe(mode);
});

it.skipIf(process.platform === "win32")("tightens indexed file permissions on restore", () => {
  saveWorkspace(base, workspace());
  saveIndex(base, [id]);
  const file = yaatLayout(base).workspaceMetadataFile(id);
  fs.chmodSync(file, 0o664);
  expect(loadAll(base)[0].id).toBe(id);
  expect(fs.statSync(file).mode & 0o777).toBe(0o600);
});

it("forgets in-memory history maps while preserving seq ordering and incremental saves", () => {
  const a = userMessage("a", "one");
  const b = userMessage("b", "two");
  const c = userMessage("c", "three");
  const d = userMessage("d", "four");
  const e = userMessage("e", "five");

  saveWorkspace(base, workspace([a, b, c]));
  // Remove the middle row so seq has a gap (0, 2) before forgetting.
  saveWorkspace(base, workspace([a, c]), new Set());

  const history = historyOf(base);
  const caches = history as unknown as {
    written: Map<string, Map<string, string>>;
    nextSeq: Map<string, number>;
  };
  history.forget(id);
  expect(caches.written.has(id)).toBe(false);
  expect(caches.nextSeq.has(id)).toBe(false);

  // Direct saveWorkspace after forget() preserves seq=2 for c and assigns seq=3 to d.
  const cEdited = { ...c, content: "three edited" };
  expect(saveWorkspace(base, workspace([a, cEdited, d]), new Set(["c"]))).toBe(true);
  expect(stored()).toEqual([a, cEdited, d]);

  // loadWorkspaceMessages() -> saveWorkspace() after forget() also preserves seq ordering and incremental edits.
  history.forget(id);
  expect(caches.written.has(id)).toBe(false);
  expect(caches.nextSeq.has(id)).toBe(false);

  const loaded = loadWorkspaceMessages(base, id);
  expect(loaded).toEqual([a, cEdited, d]);
  const dEdited = { ...loaded[2], content: "four edited" };
  expect(saveWorkspace(base, workspace([loaded[1], dEdited, e]), new Set(["d"]))).toBe(true);
  expect(stored()).toEqual([cEdited, dEdited, e]);
});
it.each(["workspaceIndexFile", "historyFile"] as const)(
  "refuses to initialize over a missing %s in an existing instance",
  (key) => {
    saveWorkspace(base, workspace());
    saveIndex(base, [id]);
    closeHistory(base);
    const file = yaatLayout(base)[key];
    fs.renameSync(file, file + ".moved");
    expect(() => loadAll(base)).toThrow();
    expect(fs.existsSync(file)).toBe(false);
  },
);
