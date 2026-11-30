import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { ensurePrivateDir, PRIVATE_FILE_MODE } from "./layout";

export function writeAtomicText(file: string, text: string, beforeRename?: () => void): void {
  const tmp = `${file}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
  let fd: number | null = null;
  try {
    fd = fs.openSync(tmp, "wx", PRIVATE_FILE_MODE);
    fs.writeFileSync(fd, text, "utf8");
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    beforeRename?.();
    fs.renameSync(tmp, file);
  } finally {
    if (fd !== null) fs.closeSync(fd);
    fs.rmSync(tmp, { force: true });
  }
}

/** Read optional JSON written by YAAT or host tools; malformed and inaccessible files are errors. */
export function readJson<T>(file: string, name?: string): T | undefined {
  try {
    return JSON.parse(
      fs.readFileSync(name ? path.join(file, name) : file, "utf8").replace(/^\uFEFF/, ""),
    ) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}
export function writeAtomicJson(file: string, value: unknown, beforeRename?: () => void): void {
  ensurePrivateDir(path.dirname(file));
  writeAtomicText(file, `${JSON.stringify(value, null, 2)}\n`, beforeRename);
}
