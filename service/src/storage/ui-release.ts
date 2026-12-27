import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

export function previewId(root: string): string {
  return createHash("sha256").update(root).digest("hex").slice(0, 8);
}

export interface UiRelease {
  buildId: string;
  publishedAt: number;
  previous: { buildId: string; retiredAt: number }[];
}

const validId = (id: unknown) => typeof id === "string" && /^[0-9a-f]{16}$/.test(id);

export function uiReleaseDir(webDir: string, buildId: string): string {
  const dir = path.join(webDir, ".releases", buildId);
  if (!validId(buildId) || fs.realpathSync.native(dir) !== dir || !fs.statSync(dir).isDirectory())
    throw new Error("Invalid UI release directory");
  return dir;
}

export function readUiRelease(webDir: string): UiRelease | null {
  const file = path.join(webDir, ".current.json");
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile() || fs.realpathSync.native(file) !== file)
    throw new Error("Invalid UI pointer path");
  const data = JSON.parse(fs.readFileSync(file, "utf8")) as UiRelease;
  const time = (n: number) => Number.isSafeInteger(n) && n >= 0;
  if (
    !validId(data?.buildId) ||
    !time(data.publishedAt) ||
    !Array.isArray(data.previous) ||
    data.previous.some((item) => !validId(item?.buildId) || !time(item.retiredAt))
  )
    throw new Error("Invalid UI release pointer");
  return data;
}
