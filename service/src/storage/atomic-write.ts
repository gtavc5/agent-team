import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { ensurePrivateDir, PRIVATE_FILE_MODE } from "./layout";
import { readRegularUnderRoot } from "./regular";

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
export function readJson<T>(file: string, name?: string, root?: string): T | undefined {
  try {
    const target = name ? path.join(file, name) : file;
    const text = root
      ? readRegularUnderRoot(root, target, (fd) => fs.readFileSync(fd, "utf8"))
      : fs.readFileSync(target, "utf8");
    return JSON.parse(text.replace(/^\uFEFF/, "")) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}
export function writeAtomicJson(file: string, value: unknown, beforeRename?: () => void): void {
  ensurePrivateDir(path.dirname(file));
  writeAtomicText(file, `${JSON.stringify(value, null, 2)}\n`, beforeRename);
}
