import * as fs from "node:fs";
import * as path from "node:path";
import {
  ensurePrivateDir,
  openPrivateDatabase,
  privateDirectoryExists,
  PRIVATE_FILE_MODE,
  removePrivateDirectory,
  type YaatLayout,
} from "./layout";
import { readRegularUnderRoot } from "./regular";

const DAYS_TO_KEEP = 3;
const SNAPSHOT_DATE = /^\d{4}-\d{2}-\d{2}$/;

function syncPath(file: string, flags: "r" | "r+"): void {
  const fd = fs.openSync(file, flags);
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function syncDirectory(dir: string): void {
  // Windows does not allow opening a directory through Node's fs.openSync.
  if (process.platform !== "win32") syncPath(dir, "r");
}

function copyPrivateFile(layout: YaatLayout, source: string, destDir: string): void {
  const bytes = readRegularUnderRoot(layout.root, source, (fd) => fs.readFileSync(fd));
  fs.writeFileSync(path.join(destDir, path.basename(source)), bytes, {
    mode: PRIVATE_FILE_MODE,
    flag: "wx",
    flush: true,
  });
}

function writeHistory(layout: YaatLayout, dir: string): void {
  const target = path.join(dir, path.basename(layout.historyFile));
  // SQLite accepts a pre-created empty file, so it never chooses the mode.
  fs.writeFileSync(target, "", { mode: PRIVATE_FILE_MODE, flag: "wx" });
  const source = openPrivateDatabase(layout.historyFile, { readOnly: true }, layout.root);
  try {
    source.prepare("VACUUM INTO ?").run(target);
  } finally {
    source.close();
  }
  // VACUUM INTO does not guarantee that the output has reached stable storage.
  syncPath(target, "r+");
}

function pruneSnapshots(backupsDir: string): void {
  const days = fs
    .readdirSync(backupsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && SNAPSHOT_DATE.test(entry.name))
    .map((entry) => entry.name)
    .sort();
  for (const day of days.slice(0, Math.max(0, days.length - DAYS_TO_KEEP))) {
    removePrivateDirectory(path.join(backupsDir, day), backupsDir);
  }
}

/** Run on the server thread so persisted workspace writes cannot interleave with the snapshot. */
export function writeDailyWorkspaceBackup(layout: YaatLayout, now = new Date()): boolean {
  const day = now.toISOString().slice(0, 10);
  const { backupsDir, root, workspaceCacheDir } = layout;
  const finalDir = path.join(backupsDir, day);
  if (privateDirectoryExists(finalDir, root)) {
    pruneSnapshots(backupsDir);
    return false;
  }
  if (
    !privateDirectoryExists(layout.cacheDir, root) ||
    !fs.lstatSync(layout.historyFile, { throwIfNoEntry: false }) ||
    !fs.lstatSync(layout.workspaceIndexFile, { throwIfNoEntry: false })
  ) {
    return false;
  }

  ensurePrivateDir(backupsDir, root);
  const staging = fs.mkdtempSync(path.join(backupsDir, `.${day}-`));
  try {
    copyPrivateFile(layout, layout.workspaceIndexFile, staging);
    const metadataDir = path.join(staging, path.basename(workspaceCacheDir));
    ensurePrivateDir(metadataDir, staging);
    if (privateDirectoryExists(workspaceCacheDir, root)) {
      for (const name of fs.readdirSync(workspaceCacheDir)) {
        if (name.endsWith(".json"))
          copyPrivateFile(layout, path.join(workspaceCacheDir, name), metadataDir);
      }
    }
    syncDirectory(metadataDir);
    writeHistory(layout, staging);
    syncDirectory(staging);
    try {
      fs.renameSync(staging, finalDir);
    } catch (error) {
      // Another writer may already have published this day. A complete snapshot is nonempty.
      if (!privateDirectoryExists(finalDir, backupsDir)) throw error;
      return false;
    }
    syncDirectory(backupsDir);
    pruneSnapshots(backupsDir);
    return true;
  } finally {
    removePrivateDirectory(staging, backupsDir);
  }
}
