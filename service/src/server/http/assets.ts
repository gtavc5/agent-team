import * as crypto from "node:crypto";
import * as fs from "node:fs";
import type * as http from "node:http";
import * as path from "node:path";
import { pipeline } from "node:stream";
import { promisify } from "node:util";
import * as zlib from "node:zlib";
import { readUiRelease, uiReleaseDir } from "../../storage/ui-release";

const gzip = promisify(zlib.gzip);
const GZIP_EXTS = new Set([".js", ".css", ".html", ".json", ".svg", ".webmanifest", ".wasm"]);

export const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".wasm": "application/wasm",
  ".pdf": "application/pdf",
  ".bmp": "image/bmp",
};

function negotiateEncoding(header: string | string[] | undefined): "identity" | "gzip" | null {
  const accept = Array.isArray(header) ? header.join(",") : (header ?? "");
  const qualities = new Map<string, number>();
  for (const value of accept.split(",")) {
    const [coding, weight, extra] = value.trim().toLowerCase().split(";");
    if (extra !== undefined) continue;
    const parsed = weight?.trim().match(/^q\s*=\s*(0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/);
    if (weight === undefined || parsed) {
      const key = coding.trim();
      const quality = parsed ? Number(parsed[1]) : 1;
      qualities.set(key, Math.max(qualities.get(key) ?? 0, quality));
    }
  }
  const wildcard = qualities.get("*");
  const compressed = qualities.get("gzip") ?? wildcard ?? 0;
  const identity = qualities.get("identity");
  if (compressed > 0 && compressed >= (identity ?? 0)) return "gzip";
  return identity === 0 || (identity === undefined && wildcard === 0) ? null : "identity";
}

function htmlBuildId(html: string): string {
  return crypto.createHash("sha1").update(html).digest("hex").slice(0, 12);
}

function injectBuildId(html: string, buildId: string): string {
  const tag = `<meta name="yaat-build" content="${buildId}" />`;
  if (/<head(?:\s[^>]*)?>/i.test(html)) {
    return html.replace(/<head(?:\s[^>]*)?>/i, (match) => `${match}\n    ${tag}`);
  }
  if (/<html(?:\s[^>]*)?>/i.test(html)) {
    return html.replace(/<html(?:\s[^>]*)?>/i, (match) => `${match}<head>${tag}</head>`);
  }
  return `${tag}${html}`;
}

export function notFound(res: http.ServerResponse): void {
  res.statusCode = 404;
  res.end("Not found");
}

interface Release {
  dir: string;
  buildId: string;
  publishedAt: number;
  previous: string[];
}

function identity(file: string) {
  const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!stat?.isFile() || fs.realpathSync.native(file) !== file) return;
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs].join(":");
}

export class Assets {
  private readonly gzipCache = new Map<string, { key: string; data: Promise<Buffer> }>();
  private cached?: { key: string; release: Release };

  constructor(
    private webDir: string,
    private transform?: (html: string, buildId: string, workspace: string | null) => string,
  ) {
    this.webDir =
      !transform && fs.existsSync(webDir) ? fs.realpathSync.native(webDir) : path.resolve(webDir);
  }

  release(): Release | undefined {
    const pointer = path.join(this.webDir, ".current.json");
    const index = path.join(this.webDir, "index.html");
    try {
      const key = identity(pointer);
      if (key) {
        if (key !== this.cached?.key) {
          const current = readUiRelease(this.webDir);
          if (!current) return;
          const dir = uiReleaseDir(this.webDir, current.buildId);
          const previous = current.previous.flatMap((item) => {
            try {
              return [uiReleaseDir(this.webDir, item.buildId)];
            } catch {
              // A publisher may already have pruned a retired release.
              return [];
            }
          });
          // Full deploys and dev builds keep their original hashed chunks here.
          if (!this.transform) previous.push(this.webDir);
          this.cached = {
            key,
            release: { dir, buildId: current.buildId, publishedAt: current.publishedAt, previous },
          };
          this.gzipCache.clear();
        }
        const { release } = this.cached;
        if (!identity(path.join(release.dir, "index.html"))) return;
        return release;
      }
      if (this.transform || fs.existsSync(pointer)) return;
      const flat = identity(index);
      if (!flat)
        return { dir: this.webDir, buildId: String(process.pid), publishedAt: 0, previous: [] };
      if (flat !== this.cached?.key) {
        const buildId = htmlBuildId(fs.readFileSync(index, "utf8"));
        this.cached = {
          key: flat,
          release: {
            dir: this.webDir,
            buildId,
            publishedAt: fs.statSync(index).mtimeMs,
            previous: [],
          },
        };
        this.gzipCache.clear();
      }
      return this.cached.release;
    } catch {
      return;
    }
  }

  async serve(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    pathname: string,
    release = this.release(),
  ) {
    res.setHeader("Cache-Control", this.transform ? "private, no-store" : "no-store");
    if (
      !release ||
      /[\\\0]/.test(pathname) ||
      pathname
        .split("/")
        .some((segment) => segment.startsWith(".") || segment === "replay.jsonl") ||
      (this.transform && pathname === "/sw.js")
    )
      return notFound(res);
    const isIndex = pathname === "/" || pathname === "/index.html";
    const hashed = pathname.startsWith("/assets/");
    const name = isIndex ? "index.html" : pathname;
    // Pin the request to one release. Only immutable hashed chunks can outlive it.
    for (const dir of hashed ? [release.dir, ...release.previous] : [release.dir]) {
      const target = path.join(dir, name);
      const key = identity(target);
      if (!key) continue;
      const ext = path.extname(target);
      res.setHeader("Content-Type", MIME[ext] ?? "application/octet-stream");
      if (!this.transform) {
        if (pathname === "/sw.js") {
          res.setHeader("Cache-Control", "no-cache");
          res.setHeader("Service-Worker-Allowed", "./");
        } else if (isIndex || pathname === "/manifest.webmanifest") {
          res.setHeader("Cache-Control", "no-cache");
        } else if (hashed) {
          res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
        } else if (pathname.startsWith("/icons/") || pathname.startsWith("/file-icons/")) {
          res.setHeader("Cache-Control", "public, max-age=86400");
        }
      }
      if (GZIP_EXTS.has(ext)) {
        res.setHeader("Vary", "Accept-Encoding");
        const encoding = negotiateEncoding(req.headers["accept-encoding"]);
        if (!encoding) {
          res.setHeader("Cache-Control", "no-store");
          res.statusCode = 406;
          res.end();
          return;
        }
        if (encoding === "gzip" || isIndex) {
          const workspace =
            isIndex && this.transform
              ? new URL(req.url ?? "/", "http://localhost").searchParams.get("ws")
              : null;
          const read = async () => {
            const bytes = await fs.promises.readFile(target);
            if (!isIndex) return bytes;
            const html = injectBuildId(bytes.toString("utf8"), release.buildId);
            return Buffer.from(
              this.transform ? this.transform(html, release.buildId, workspace) : html,
            );
          };
          const body =
            encoding === "gzip"
              ? await this.gzipped(target, key + ":" + (workspace ?? ""), read)
              : await read();
          if (res.destroyed) return;
          if (encoding === "gzip") res.setHeader("Content-Encoding", "gzip");
          res.setHeader("Content-Length", body.length);
          res.end(body);
          return;
        }
      }
      pipeline(fs.createReadStream(target), res, () => {});
      return;
    }
    notFound(res);
  }

  // Share in-flight compression for concurrent requests for the same file version.
  private gzipped(file: string, key: string, read: () => Promise<Buffer>): Promise<Buffer> {
    const hit = this.gzipCache.get(file);
    if (hit?.key === key) return hit.data;
    const data = read()
      .then((body) => gzip(body, { level: 6 }))
      .catch((error: unknown) => {
        if (this.gzipCache.get(file)?.data === data) this.gzipCache.delete(file);
        throw error;
      });
    this.gzipCache.set(file, { key, data });
    return data;
  }
}
