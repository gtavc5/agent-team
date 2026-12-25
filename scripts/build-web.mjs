import { diskSpelling } from "../service/src/storage/path-identity.ts";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { readUiRelease, uiReleaseDir } from "../service/src/storage/ui-release.ts";
import { publishProductionUi } from "./ops/deploy.ts";

const root = fs.realpathSync.native(path.resolve(import.meta.dirname, ".."));

function directory(dir) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir);
  if (!fs.lstatSync(dir).isDirectory() || fs.realpathSync.native(dir) !== dir)
    throw new Error("Invalid output directory: " + dir);
  return dir;
}

function seal(stage) {
  const hash = createHash("sha256");
  for (const name of fs.readdirSync(stage, { recursive: true }).sort()) {
    const file = path.join(stage, name);
    const stat = fs.lstatSync(file);
    if (stat.isDirectory()) continue;
    if (!stat.isFile() || path.basename(name) === "replay.jsonl")
      throw new Error("Forbidden output: " + name);
    hash.update(JSON.stringify([name, stat.size])).update(fs.readFileSync(file));
  }
  const html = fs.readFileSync(path.join(stage, "index.html"), "utf8");
  if (!html.includes("</head>") || !/<script\b[^>]*\bsrc=/.test(html))
    throw new Error("Missing web entry");
  for (const [, name] of html.matchAll(/\b(?:src|href)=["']([^"']+)["']/g)) {
    const file = path.resolve(stage, name);
    if (!file.startsWith(stage + path.sep) || !fs.statSync(file).isFile())
      throw new Error("Invalid web entry: " + name);
  }
  return hash.digest("hex").slice(0, 16);
}

export function publish(target, build) {
  // Resolve aliases above the output tree, but reject links at each output level.
  const parent = path.dirname(target);
  target = path.join(
    fs.realpathSync.native(path.dirname(parent)),
    path.basename(parent),
    path.basename(target),
  );
  directory(path.dirname(target));
  directory(target);
  const releases = directory(path.join(target, ".releases"));
  const lockFile = path.join(target, ".lock");
  const stat = fs.lstatSync(lockFile, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error("Invalid UI lock");
  // Serialize the build itself. An interrupted process cannot strand a lease.
  const lock = new DatabaseSync(lockFile, { timeout: 600_000 });
  try {
    lock.exec("BEGIN IMMEDIATE");
    const current = readUiRelease(target);
    const pointer = path.join(target, ".current.json");
    const stage = fs.mkdtempSync(path.join(releases, ".stage-"));
    const temp = stage + ".json";
    try {
      build(stage);
      const buildId = seal(stage);
      const publishedAt = Date.now();
      const history = current
        ? [{ buildId: current.buildId, retiredAt: publishedAt }, ...current.previous]
        : [];
      const previous = history
        .filter((item) => item.buildId !== buildId)
        .filter((item, i) => i < 2 || item.retiredAt >= publishedAt - 30 * 60_000);
      const destination = path.join(releases, buildId);
      if (history.some((item) => item.buildId === buildId) && fs.existsSync(destination)) {
        uiReleaseDir(target, buildId);
      } else {
        // Unreferenced directories may be incomplete after interrupted pruning.
        fs.rmSync(destination, { recursive: true, force: true });
        fs.renameSync(stage, destination);
      }
      fs.writeFileSync(temp, JSON.stringify({ buildId, publishedAt, previous }), { flag: "wx" });
      fs.renameSync(temp, pointer);
      const keep = new Set([buildId, ...previous.map((item) => item.buildId)]);
      for (const name of fs.readdirSync(releases)) {
        if (!keep.has(name) && /^(?:[a-f0-9]{16}|\.stage-\w{6}(?:\.json)?)$/.test(name))
          fs.rmSync(path.join(releases, name), { recursive: true, force: true });
      }
      return buildId;
    } finally {
      fs.rmSync(stage, { recursive: true, force: true });
      fs.rmSync(temp, { force: true });
    }
  } finally {
    lock.close();
  }
}

if (import.meta.main) {
  const [, , mode, input] = process.argv;
  const preview = mode === "--preview";
  if ((!preview && mode !== undefined) || process.argv.length > 4)
    throw new Error("Usage: build-web.mjs [--preview [worktree]]");
  const worktree = input ? fs.realpathSync.native(input) : root;
  const build = (stage) => {
    const vite = path.join(worktree, "node_modules/vite/bin/vite.js");
    execFileSync(process.execPath, [vite, "build", "--outDir", stage, "--logLevel", "warn"], {
      cwd: path.join(worktree, "webview"),
      stdio: "inherit",
    });
  };
  if (preview) {
    const entries = execFileSync("git", ["-C", root, "worktree", "list", "--porcelain", "-z"], {
      encoding: "utf8",
    });
    if (
      !entries
        .split("\0")
        .some((line) => line.startsWith("worktree ") && diskSpelling(line.slice(9)) === worktree)
    )
      throw new Error("Unknown worktree");
    const manifest = JSON.parse(
      fs.readFileSync(path.join(worktree, "webview/package.json"), "utf8"),
    );
    if (manifest.yaatPreviewVersion !== 1)
      throw new Error("This worktree lacks compatible preview support. Update its webview first.");
    const id = publish(path.join(worktree, "dist", "webview-preview"), build);
    const route = createHash("sha256").update(worktree).digest("hex").slice(0, 8);
    console.log("Published", id, "at /preview/" + route + "/");
  } else {
    const id = await publishProductionUi(root, (webDir) => publish(webDir, build));
    console.log("Published", id, "at /");
  }
}
