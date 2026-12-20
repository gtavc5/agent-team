import * as fs from "node:fs";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it } from "vitest";
import { yaatLayout, type YaatLayout } from "../../src/storage/layout";
import { writeDailyWorkspaceBackup } from "../../src/storage/workspace-backup";
import { closeHistory, loadAll, saveIndex, saveWorkspace } from "../../src/workspace/state";
import type { WorkspaceState } from "../../src/workspace/types";
import { userMessage } from "./helpers/history";
import { testDirectory } from "./helpers/temp-directory";

let layout: YaatLayout;
beforeEach(() => {
  layout = yaatLayout(testDirectory("yaat-workspace-backup-"));
});
afterEach(() => closeHistory(layout.root));

function day(number: number): Date {
  return new Date(`2026-01-0${number}T12:00:00Z`);
}

function saveConversation(content: string): WorkspaceState {
  const state: WorkspaceState = {
    id: "ws-1",
    name: `Workspace ${content}`,
    project: "project",
    hostId: "local",
    cwd: layout.root,
    agents: [],
    createdAt: 1,
    messages: [userMessage("message-1", content)],
  };
  saveWorkspace(layout.root, state);
  saveIndex(layout.root, [state.id]);
  return state;
}

it("restores committed WAL history and matching workspace metadata after later writes", () => {
  const original = saveConversation("original transcript");
  expect(fs.statSync(`${layout.historyFile}-wal`).size).toBeGreaterThan(0);
  fs.writeFileSync(layout.historyIndexFile, "derived index");
  fs.writeFileSync(`${layout.workspaceMetadataFile(original.id)}.tmp`, "partial metadata");
  expect(writeDailyWorkspaceBackup(layout, day(1))).toBe(true);

  saveConversation("later transcript");
  expect(writeDailyWorkspaceBackup(layout, new Date("2026-01-01T23:59:59Z"))).toBe(false);
  const snapshot = path.join(layout.backupsDir, "2026-01-01");
  expect(fs.readdirSync(snapshot).sort()).toEqual(["history.db", "index.json", "workspaces"]);
  expect(fs.readdirSync(path.join(snapshot, "workspaces"))).toEqual(["ws-1.json"]);
  if (process.platform !== "win32") {
    for (const dir of [layout.backupsDir, snapshot, path.join(snapshot, "workspaces")]) {
      expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
    }
    for (const file of ["history.db", "index.json", path.join("workspaces", "ws-1.json")]) {
      expect(fs.statSync(path.join(snapshot, file)).mode & 0o777).toBe(0o600);
    }
  }

  const restored = yaatLayout(testDirectory("yaat-restored-workspace-"));
  fs.cpSync(snapshot, restored.cacheDir, { recursive: true });
  try {
    using db = new DatabaseSync(restored.historyFile, { readOnly: true });
    expect(db.prepare("PRAGMA integrity_check").get()?.integrity_check).toBe("ok");
    expect(loadAll(restored.root)).toEqual([original]);
  } finally {
    closeHistory(restored.root);
  }
});

it("prunes only after publishing and can retry a failed daily snapshot", () => {
  expect(writeDailyWorkspaceBackup(layout, day(1))).toBe(false);
  saveConversation("retained transcript");
  for (let number = 1; number <= 3; number++) {
    expect(writeDailyWorkspaceBackup(layout, day(number))).toBe(true);
  }
  fs.mkdirSync(path.join(layout.backupsDir, "operator-copy"));
  const invalid = layout.workspaceMetadataFile("invalid-entry");
  fs.mkdirSync(invalid);
  expect(() => writeDailyWorkspaceBackup(layout, day(4))).toThrow();
  expect(fs.readdirSync(layout.backupsDir).sort()).toEqual([
    "2026-01-01",
    "2026-01-02",
    "2026-01-03",
    "operator-copy",
  ]);

  fs.rmdirSync(invalid);
  expect(writeDailyWorkspaceBackup(layout, day(4))).toBe(true);
  expect(fs.readdirSync(layout.backupsDir).sort()).toEqual([
    "2026-01-02",
    "2026-01-03",
    "2026-01-04",
    "operator-copy",
  ]);
});
