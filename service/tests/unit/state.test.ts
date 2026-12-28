import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it } from "vitest";
import { HostRegistry, LocalHost } from "../../src/session/host";
import { yaatLayout } from "../../src/storage/layout";
import { Workspace } from "../../src/workspace/workspace";
import {
  closeHistory,
  historyFile,
  historyOf,
  loadAll,
  loadWorkspaceMessages,
  readIndexedStates,
  saveIndex,
  saveWorkspace,
} from "../../src/workspace/state";
import { type Message, type WorkspaceState } from "../../src/workspace/types";
import { userMessage } from "./helpers/history";
import { startSeededServer } from "./helpers/seeded-server";
import { testDirectory } from "./helpers/temp-directory";

const id = "ws-1";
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
    running.send({ type: "load_messages", workspaceId: id });
    expect((await running.next("error")).message).toContain(
      'History of "Session" could not be read',
    );
    expect(running.all("workspace_messages")).toEqual([]);
  }
  using db = new DatabaseSync(historyFile(base), { readOnly: true });
  expect(db.prepare("select body from messages").get()).toEqual({ body: malformed });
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

it.skipIf(process.platform === "win32")("tightens indexed file permissions on restore", () => {
  saveWorkspace(base, workspace());
  saveIndex(base, [id]);
  const file = yaatLayout(base).workspaceMetadataFile(id);
  fs.chmodSync(file, 0o664);
  expect(loadAll(base)[0].id).toBe(id);
  expect(fs.statSync(file).mode & 0o777).toBe(0o600);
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

it("persists workspace sealed state across reload and rejects non-boolean values", async () => {
  const registry = new HostRegistry();
  registry.register(new LocalHost("local", "Local"));
  const ws = new Workspace(id, "Sealed", "project", "local", base, registry);
  expect(ws.sealed).toBe(false);
  expect("sealed" in ws.getState()).toBe(false);

  await ws.seal();
  expect(ws.sealed).toBe(true);
  expect(ws.deployBusyReason).toBeUndefined();
  saveWorkspace(base, ws.getState());
  saveIndex(base, [id]);
  closeHistory(base);

  const [loaded] = loadAll(base);
  expect(loaded.sealed).toBe(true);
  expect(loaded.messages).toBeUndefined();
  const restored = Workspace.fromState(loaded, registry);
  expect(restored.sealed).toBe(true);
  expect(restored.deployBusyReason).toBeUndefined();
  expect(restored.getState().sealed).toBe(true);

  const file = yaatLayout(base).workspaceMetadataFile(id);
  const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
  fs.writeFileSync(file, JSON.stringify({ ...raw, sealed: "yes" }));
  expect(() => [...readIndexedStates(base)]).toThrow("Invalid workspace metadata");
});
