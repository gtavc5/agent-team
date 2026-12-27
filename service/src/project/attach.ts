import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { stagePiCwd, verifySessionHeader } from "../session/pi-storage";
import { readJson, writeAtomicJson } from "../storage/atomic-write";
import {
  ensurePrivateDir,
  privateDirectoryExists,
  yaatLayout,
  type YaatLayout,
} from "../storage/layout";
import { diskSpelling } from "../storage/path-identity";
import { saveWorkspace } from "../workspace/state";
import type { WorkspaceState } from "../workspace/types";
import type { Project } from "./store";

interface Replacement {
  workspaceId: string;
  file: string;
  id: string;
  from: string;
  before: string;
  after: string;
}

interface AttachIntent {
  project: Project;
  workspaces: WorkspaceState[];
  nonce: string;
  files: Replacement[];
}

function syncDirectory(dir: string) {
  if (process.platform === "win32") return;
  const fd = fs.openSync(dir, "r");
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function managed(layout: YaatLayout, workspaceId: string, file: string) {
  const dir = layout.piSessionDir(workspaceId);
  if (
    !/^[\w-]+$/.test(workspaceId) ||
    path.dirname(diskSpelling(file)) !== diskSpelling(dir) ||
    !file.endsWith(".jsonl") ||
    !privateDirectoryExists(dir, layout.root)
  )
    throw new Error("Not a managed Pi session");
}
function identity(file: string) {
  const s = fs.lstatSync(file, { bigint: true });
  if (!s.isFile() || s.nlink !== 1n || (process.getuid && BigInt(process.getuid()) !== s.uid))
    throw new Error("Invalid Pi file ownership");
  return `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}`;
}

// This journal contains metadata only, never transcript or native body bytes.
// No target is replaced until every agent and fork has passed preflight.
export function prepareAttach(
  baseDir: string,
  project: Project,
  workspaces: WorkspaceState[],
  oldCwds: Map<string, string>,
) {
  const layout = yaatLayout(baseDir);
  const nonce = randomUUID();
  const files: Replacement[] = [];
  const temps: string[] = [];
  if (fs.existsSync(layout.attachIntent)) throw new Error("Unfinished project attachment");
  try {
    for (const ws of workspaces) {
      const from = diskSpelling(oldCwds.get(ws.id)!);
      if (from === ws.cwd) continue;
      for (const { session } of ws.agents) {
        const { sessionFile: file, sessionId: id } = session;
        if (!file) continue;
        if (!id || session.config.backend !== "pi")
          throw new Error("Unknown native session ownership");
        managed(layout, ws.id, file);
        const before = identity(file);
        const temp = `${file}.${nonce}.tmp`;
        temps.push(temp);
        stagePiCwd({ file, id }, from, ws.cwd, temp);
        syncDirectory(path.dirname(file));
        files.push({ workspaceId: ws.id, file, id, from, before, after: identity(temp) });
      }
    }
    writeAtomicJson(layout.attachIntent, {
      project,
      workspaces,
      files,
      nonce,
    } satisfies AttachIntent);
  } catch (error) {
    for (const file of temps) fs.rmSync(file, { force: true });
    throw error;
  }
  syncDirectory(layout.stateDir);
}

export function recoverAttach(baseDir: string) {
  const layout = yaatLayout(baseDir);
  const intent = readJson<AttachIntent>(layout.attachIntent, undefined, layout.root);
  if (!intent) return;
  const { project, workspaces, files, nonce } = intent;
  if (
    !/^[\w-]+$/.test(project.id) ||
    !/^[\da-f-]+$/.test(nonce) ||
    workspaces.some((w) => !/^[-\w]+$/.test(w.id) || w.messages)
  )
    throw new Error("Invalid project attachment");
  for (const native of files) {
    const { file, id, workspaceId, before, after } = native;
    managed(layout, workspaceId, file);
    const ws = workspaces.find((w) => w.id === workspaceId);
    if (!ws?.agents.some((a) => a.session.sessionId === id && a.session.sessionFile === file))
      throw new Error("Pi binding changed");
    const current = identity(file);
    if (current !== after) {
      const temp = `${file}.${nonce}.tmp`;
      if (current !== before || identity(temp) !== after)
        throw new Error("Pi file changed during attachment");
      verifySessionHeader(native, native.from);
      verifySessionHeader({ file: temp, id }, ws.cwd);
      fs.renameSync(temp, file);
    } else verifySessionHeader(native, ws.cwd);
    syncDirectory(path.dirname(file));
  }
  for (const ws of workspaces) saveWorkspace(baseDir, ws);
  syncDirectory(layout.workspaceCacheDir);
  const dir = layout.projectDir(project.id);
  for (const child of ["notes", "objectives"]) ensurePrivateDir(path.join(dir, child), layout.root);
  writeAtomicJson(path.join(dir, "project.json"), project);
  syncDirectory(dir);
  syncDirectory(layout.projectsDir);
  fs.unlinkSync(layout.attachIntent);
  syncDirectory(layout.stateDir);
}
