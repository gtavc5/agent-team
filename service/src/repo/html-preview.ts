import * as fs from "fs";
import * as path from "path";

export const HTML_PREVIEW_LIMITS = {
  maxEntryBytes: 2 * 1024 * 1024,
  maxAssetBytes: 8 * 1024 * 1024,
  maxTotalBytes: 32 * 1024 * 1024,
  maxAssets: 256,
  maxDepth: 12,
  maxEntries: 4096,
} as const;

const PREVIEW_MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".apng": "image/apng",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".bmp": "image/bmp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
};

const excluded = (name: string) => name.startsWith(".") || name.toLowerCase() === "node_modules";

export interface PreviewAsset {
  contentType: string;
  body: Buffer;
  ext: string;
}

export interface HtmlPreviewSnapshot {
  entryName: string;
  assets: Map<string, PreviewAsset>;
  totalBytes: number;
  truncated: boolean;
  singleFile: boolean;
  hasScripts: boolean;
  hasExternalRefs: boolean;
}

export class HtmlPreviewError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function relativeToRoot(target: string, root: string): string | undefined {
  const rel = path.relative(root, target);
  return rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel) ? undefined : rel;
}

// Open the verified file once, and never read beyond the size we admitted.
// A concurrent build can swap a path for a link or grow it after lstat.
async function readSnapshotFile(file: string, expected: fs.Stats): Promise<Buffer> {
  const flags =
    fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0) | (fs.constants.O_NOFOLLOW ?? 0);
  const handle = await fs.promises.open(file, flags);
  try {
    const st = await handle.stat();
    if (
      !st.isFile() ||
      st.dev !== expected.dev ||
      st.ino !== expected.ino ||
      st.size !== expected.size ||
      (await fs.promises.realpath(file)) !== file
    )
      throw new HtmlPreviewError(409, "File changed while creating preview");
    const body = Buffer.alloc(st.size);
    let offset = 0;
    while (offset < body.length) {
      const { bytesRead } = await handle.read(body, offset, body.length - offset, offset);
      if (!bytesRead) throw new HtmlPreviewError(409, "File changed while creating preview");
      offset += bytesRead;
    }
    return body;
  } finally {
    await handle.close();
  }
}

function detectScripts(html: string): boolean {
  return /<script\b|\bon[a-z]{2,20}\s*=|javascript:/i.test(html);
}

function detectExternalRefs(html: string): boolean {
  return /(?:src|href|poster|action)\s*=\s*["']?\s*(?:https?:|\/\/)|url\(\s*["']?\s*(?:https?:|\/\/)/i.test(
    html,
  );
}

async function resolveAllowedRoots(roots: readonly string[]): Promise<string[]> {
  const real: string[] = [];
  for (const r of roots) {
    try {
      real.push(await fs.promises.realpath(r));
    } catch {
      // Root does not exist yet (e.g. empty project notes dir).
    }
  }
  return real;
}

// Constructs a bounded, immutable, read-only snapshot of an HTML document and
// (when inside an authorized workspace/project root) its approved sibling/child
// assets. Symlinks, hidden files, and files outside the entry's parent folder
// are never included.
export async function buildHtmlPreviewSnapshot(
  entryAbs: string,
  allowedRoots: readonly string[],
  requireRoot = false,
): Promise<HtmlPreviewSnapshot> {
  const ext = path.extname(entryAbs).toLowerCase();
  if (ext !== ".html" && ext !== ".htm") {
    throw new HtmlPreviewError(400, "Only HTML files can be previewed");
  }

  let lstat: fs.Stats;
  try {
    lstat = await fs.promises.lstat(entryAbs);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      throw new HtmlPreviewError(404, "No such file or directory");
    }
    if (code === "EACCES" || code === "EPERM") {
      throw new HtmlPreviewError(403, "Permission denied");
    }
    throw e;
  }

  if (lstat.isSymbolicLink() || !lstat.isFile()) {
    throw new HtmlPreviewError(400, "HTML preview requires a regular file");
  }
  if (lstat.size > HTML_PREVIEW_LIMITS.maxEntryBytes) {
    throw new HtmlPreviewError(413, "HTML file exceeds preview size limit");
  }

  const realEntry = await fs.promises.realpath(entryAbs);
  const realRoots = await resolveAllowedRoots(allowedRoots);
  const relative = realRoots
    .map((root) => relativeToRoot(realEntry, root))
    .find((rel) => rel !== undefined);
  if (requireRoot && relative === undefined)
    throw new HtmlPreviewError(403, "Outside the project's repository and notes");
  const entryBuf = await readSnapshotFile(realEntry, lstat);

  const entryName = path.basename(realEntry);
  const htmlText = entryBuf.toString("utf-8");
  const hasScripts = detectScripts(htmlText);
  const hasExternalRefs = detectExternalRefs(htmlText);

  const assets = new Map<string, PreviewAsset>();
  assets.set(entryName, {
    contentType: PREVIEW_MIME[ext],
    body: entryBuf,
    ext,
  });

  // Files outside authorized roots (e.g. /tmp/report.html) preview as a
  // self-contained single file without exposing any sibling directory files.
  if (relative === undefined || relative.split(path.sep).some(excluded)) {
    return {
      entryName,
      assets,
      totalBytes: entryBuf.length,
      truncated: false,
      singleFile: true,
      hasScripts,
      hasExternalRefs,
    };
  }

  const baseDir = path.dirname(realEntry);
  let totalBytes = entryBuf.length;
  let truncated = false;

  let visited = 0;
  const walk = async (dirAbs: string, relPrefix: string, depth: number): Promise<void> => {
    if (depth > HTML_PREVIEW_LIMITS.maxDepth) {
      truncated = true;
      return;
    }
    // Stream directory entries: an asset count alone cannot bound a walk
    // through a large tree of directories or unsupported file types.
    const directory = await fs.promises.opendir(dirAbs);
    for await (const d of directory) {
      if (
        ++visited > HTML_PREVIEW_LIMITS.maxEntries ||
        assets.size >= HTML_PREVIEW_LIMITS.maxAssets
      ) {
        truncated = true;
        return;
      }
      if (excluded(d.name) || d.isSymbolicLink() || d.name.includes("\\")) continue;
      const full = path.join(dirAbs, d.name);
      const rel = relPrefix ? `${relPrefix}/${d.name}` : d.name;
      if (rel === entryName) continue;
      try {
        if (d.isDirectory()) {
          if ((await fs.promises.realpath(full)) !== full) continue;
          await walk(full, rel, depth + 1);
          continue;
        }
        const assetExt = path.extname(d.name).toLowerCase();
        const mime = PREVIEW_MIME[assetExt];
        if (!mime || !d.isFile()) continue;
        const st = await fs.promises.lstat(full);
        if (!st.isFile()) continue;
        if (
          st.size > HTML_PREVIEW_LIMITS.maxAssetBytes ||
          totalBytes + st.size > HTML_PREVIEW_LIMITS.maxTotalBytes
        ) {
          truncated = true;
          continue;
        }
        const body = await readSnapshotFile(full, st);
        assets.set(rel, { contentType: mime, body, ext: assetExt });
        totalBytes += body.length;
      } catch {
        truncated = true;
      }
    }
  };

  try {
    await walk(baseDir, "", 0);
  } catch {
    truncated = true;
  }

  return {
    entryName,
    assets,
    totalBytes,
    truncated,
    singleFile: false,
    hasScripts,
    hasExternalRefs,
  };
}
