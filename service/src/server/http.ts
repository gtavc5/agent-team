import * as crypto from "crypto";
import { detectImageExt } from "../storage/image";
import { json, readBody, readJson } from "./response";
import { yaatLayout, ensurePrivateDir } from "../storage/layout";
import { StreamSizeLimit, writeAtomicStream } from "../storage/atomic-write";
import { promisify } from "node:util";
import * as fs from "fs";
import * as os from "os";
import type * as http from "http";
import * as path from "path";
import { pipeline } from "stream";
import * as zlib from "zlib";
import {
  ContextNotFoundError,
  parseContextItemRequest,
  parseContextRequest,
} from "../usage/context-request";
import { sessionContextItemView, sessionContextView } from "../usage/context-service";
import { parseUsageRequest, type UsageRequest } from "../usage/request";
import { usageView } from "../usage/service";
import { PushStore, SubscriptionLimit } from "../push/store";
import { InvalidSubscription } from "../push/transport";
import type { Auth } from "./auth";
import { formatReport, type RuntimeReport } from "./diagnostics";
import { NotRegularFile, readFileView, resolveFilePath } from "../repo/files";
import { changes, fileDiff, NotARepository } from "../repo/diff";
import { boardRef, findBySuffix, resolveProjectPath } from "../project/paths";
import { telemetryBatchSchema, type TelemetryStore } from "../storage/telemetry";
import type { ProviderProbeRequest, SettingsUpdatePayload } from "../../../shared/settings";
import { handleMmspBridgeRequest } from "./mmsp-bridge";
import {
  probeProviderModels,
  readSettingsSnapshot,
  SettingsValidationError,
  writeSettingsUpdate,
} from "./settings-service";

// Where a project's board paths lead: its repository and its notes.
export interface ProjectPaths {
  root: string | null;
  notesDir: string;
}

const MIME: Record<string, string> = {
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

type Disposition = "inline" | "attachment";

function parseRequestTarget(rawUrl: string | undefined) {
  const raw = rawUrl ?? "/";
  const rawPath = raw.replace(/^https?:\/\/[^/?#]*/i, "").split(/[?#]/, 1)[0];
  // Validate the verbatim path before URL normalization can discard malformed segments.
  const requestPath = decodeURIComponent(rawPath);
  const url = new URL(raw, "http://localhost");
  // Normalised before the auth check: "/icons/..%2findex.html" must not
  // count as a public icon.
  const pathname = path.posix.normalize(decodeURIComponent(url.pathname));
  return { url, pathname, requestPath };
}

function contentDisposition(disposition: Disposition, filename: string): string {
  const fallback = filename.replace(/[^ -~]|["\\/%;]/g, "_");
  const encoded = encodeURIComponent(filename).replace(
    /['()*]/g,
    (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase(),
  );
  return `${disposition}; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

const gzip = promisify(zlib.gzip);
const UPLOAD_LIMIT = 50 * 1024 * 1024;
const SNAPSHOT_LIMIT = 8 * 1024 * 1024;
const FILE_UPLOAD_PREFIX = "file-";

const GZIP_EXTS = new Set([".js", ".css", ".html", ".json", ".svg", ".webmanifest", ".wasm"]);

// Everything that is not the WebSocket: login, the app bundle, uploads,
// file previews and layout debug snapshots.
export class HttpHandler {
  // Keep the in-flight promise so concurrent requests compress each asset version once.
  private gzipCache = new Map<string, { mtimeMs: number; data: Promise<Buffer> }>();
  private cachedBuildId: { mtimeMs: number; id: string } | null = null;

  constructor(
    private auth: Auth,
    private webDir: string,
    private uploadsDir: string,
    private baseDir: string,
    // A workspace's folder, for file paths relative to it.
    private cwdOf: (workspaceId: string) => string | undefined = () => undefined,
    // The base branch of the workspace's pull request, if it has one.
    private prBaseOf: (workspaceId: string) => string | null | undefined = () => undefined,
    private projectOf: (projectId: string) => ProjectPaths | undefined = () => undefined,
    // The notes of the project a workspace belongs to.
    private notesOf: (workspaceId: string) => string | undefined = () => undefined,
    private diagnostics?: () => RuntimeReport,
    private telemetry?: TelemetryStore,
    private push = new PushStore(baseDir),
    private contextWindowsOf: (workspaceId: string) => Record<string, number> | undefined = () =>
      undefined,
    private onSettingsUpdated?: () => Promise<void> | void,
  ) {}

  handle(req: http.IncomingMessage, res: http.ServerResponse): void {
    try {
      let requestTarget: ReturnType<typeof parseRequestTarget>;
      try {
        requestTarget = parseRequestTarget(req.url);
      } catch (e) {
        if (e instanceof URIError || e instanceof TypeError) {
          res.statusCode = 400;
          res.end("Bad Request");
          return;
        }
        throw e;
      }
      const { url, pathname, requestPath } = requestTarget;

      const mmspRoute = /^\/api\/mmsp\/([^/]+)\/v1\/(models|chat\/completions)$/.exec(pathname);
      if (mmspRoute) {
        return void handleMmspBridgeRequest(
          req,
          res,
          mmspRoute[1],
          mmspRoute[2],
          this.baseDir,
          !this.auth.enabled || this.auth.isAuthenticated(req),
        );
      }

      if (this.auth.enabled) {
        if (pathname === "/login") return this.auth.handleLogin(req, res);
        // Install metadata must be fetchable without a session: iOS reads the
        // manifest and icons when adding to the home screen.
        const publicAsset =
          pathname === "/sw.js" ||
          pathname === "/manifest.webmanifest" ||
          pathname.startsWith("/icons/");
        if (!publicAsset && !this.auth.isAuthenticated(req)) {
          if (
            pathname === "/api" ||
            pathname.startsWith("/api/") ||
            (req.method === "POST" && (pathname === "/upload" || pathname === "/debug/snapshot"))
          ) {
            return json(res, 401, { error: "Authentication required" });
          }
          // Resolve from the browser's encoded path, below any proxy mount prefix.
          const depth = url.pathname.slice(1).split("/").length - 1;
          res.statusCode = 302;
          const ws = (pathname === "/" || pathname === "/index.html") && url.searchParams.get("ws");
          res.setHeader(
            "Location",
            `${"../".repeat(depth)}login${ws ? `?ws=${encodeURIComponent(ws)}` : ""}`,
          );
          res.end();
          return;
        }
      }

      if (pathname === "/api/settings" || pathname === "/api/settings/providers/probe") {
        return void this.handleSettings(req, res, pathname);
      }

      if (pathname.startsWith("/api/push/")) {
        return void this.handlePush(req, res, pathname.slice("/api/push/".length)).catch(
          (err: unknown) => {
            if (err instanceof SubscriptionLimit)
              return json(res, 409, { error: "Subscription limit reached" });
            if (err instanceof InvalidSubscription)
              return json(res, 400, { error: "Invalid push subscription" });
            json(res, 503, { error: "Push service unavailable" });
          },
        );
      }
      if (req.method === "POST" && pathname === "/api/telemetry" && this.telemetry)
        return void receiveTelemetry(req, res, this.telemetry);
      if (req.method === "GET" && pathname === "/api/telemetry/summary" && this.telemetry) {
        const raw = url.searchParams.get("days") ?? "30";
        const days = Number(raw);
        if (!/^\d{1,3}$/.test(raw) || days < 1 || days > 365)
          return json(res, 400, { error: "days must be an integer from 1 to 365" });
        return json(res, 200, this.telemetry.summary(days));
      }

      if (req.method === "GET" && pathname === "/api/usage/overview") {
        let request: UsageRequest;
        try {
          request = parseUsageRequest(url.searchParams);
        } catch {
          return json(res, 400, { error: "Invalid usage filters" });
        }
        return void usageView(this.baseDir, request).then(
          (view) => json(res, 200, view),
          (error: unknown) =>
            error instanceof RangeError
              ? json(res, 400, { error: "Invalid usage query" })
              : json(res, 503, { error: "Usage data unavailable" }),
        );
      }

      const contextRoute = /^\/api\/workspaces\/([^/]+)\/context(?:\/(item))?$/.exec(pathname);
      if (req.method === "GET" && contextRoute) {
        const workspaceId = contextRoute[1];
        if (this.cwdOf(workspaceId) === undefined)
          return json(res, 404, { error: "No such workspace" });
        if (contextRoute[2] === "item") {
          try {
            const query = parseContextItemRequest(workspaceId, url.searchParams);
            return void sessionContextItemView(this.baseDir, query).then(
              (body) => (body ? json(res, 200, body) : json(res, 404, { error: "No such item" })),
              (error: unknown) =>
                error instanceof RangeError
                  ? error.message === "Step out of range"
                    ? json(res, 400, { error: "Step out of range", code: "step_out_of_range" })
                    : json(res, 400, { error: "Invalid context item query" })
                  : error instanceof ContextNotFoundError
                    ? json(res, 404, { error: error.message })
                    : json(res, 503, { error: "Session context unavailable" }),
            );
          } catch {
            return json(res, 400, { error: "Invalid context item query" });
          }
        }
        try {
          const query = parseContextRequest(workspaceId, url.searchParams);
          return void sessionContextView(
            this.baseDir,
            query,
            this.contextWindowsOf(workspaceId),
          ).then(
            (view) => json(res, 200, view),
            (error: unknown) =>
              error instanceof RangeError
                ? error.message === "Step out of range"
                  ? json(res, 400, { error: "Step out of range", code: "step_out_of_range" })
                  : json(res, 400, { error: "Invalid context query" })
                : error instanceof ContextNotFoundError
                  ? json(res, 404, { error: error.message })
                  : json(res, 503, { error: "Session context unavailable" }),
          );
        } catch {
          return json(res, 400, { error: "Invalid context query" });
        }
      }

      if (req.method === "GET" && pathname === "/api/diagnostics" && this.diagnostics) {
        const report = this.diagnostics();
        if (url.searchParams.get("format") === "text") {
          res.setHeader("Content-Type", "text/plain; charset=utf-8");
          res.setHeader("Cache-Control", "no-store");
          res.end(formatReport(report));
        } else json(res, 200, report);
        return;
      }

      if (req.method === "POST" && pathname === "/debug/snapshot")
        return void this.handleSnapshot(req, res);

      if (req.method === "GET" && (pathname === "/api/file" || pathname === "/api/file/raw"))
        return this.handleFile(url, pathname === "/api/file/raw", res);

      if (req.method === "GET" && (pathname === "/api/diff" || pathname === "/api/diff/file"))
        return this.handleDiff(url, pathname === "/api/diff/file", res);

      if (req.method === "POST" && pathname === "/upload") return void this.handleUpload(req, res);
      if (req.method === "POST" && pathname === "/api/upload") {
        const filename = url.searchParams.get("filename");
        if (!filename || !sanitizeFilename(filename)) {
          req.resume();
          return json(res, 400, { error: "Give the upload filename" });
        }
        return void this.handleUpload(req, res, filename);
      }

      if (requestPath.startsWith("/avatars/") || pathname.startsWith("/avatars/")) {
        const name = requestPath.slice("/avatars/".length);
        if (
          requestPath !== `/avatars/${name}` ||
          !name ||
          /[/\\\\\0]/.test(name) ||
          name === "." ||
          name === ".."
        )
          return notFound(res);
        return this.serveAvatar(name, res);
      }

      const upload = pathname.startsWith("/uploads/");
      if (upload && !/^\/uploads\/[\w-][\w.-]*$/.test(requestPath)) return notFound(res);
      const root = upload ? this.uploadsDir : this.webDir;
      const filePath = upload
        ? pathname.slice("/uploads/".length)
        : pathname === "/"
          ? "/index.html"
          : pathname;
      const target = path.normalize(path.join(root, filePath));
      if (!target.startsWith(root + path.sep) && target !== root) {
        res.statusCode = 403;
        res.end("Forbidden");
        return;
      }
      const stat = upload
        ? fs.lstatSync(target, { throwIfNoEntry: false })
        : fs.statSync(target, { throwIfNoEntry: false });
      if (!stat?.isFile()) return notFound(res);
      const extension = path.extname(target);
      const ext = upload ? extension.toLowerCase() : extension;
      const attachment =
        upload &&
        (path.basename(target).startsWith(FILE_UPLOAD_PREFIX) || !ALLOWED_UPLOAD_EXTS.has(ext));
      res.setHeader(
        "Content-Type",
        attachment ? "application/octet-stream" : (MIME[ext] ?? "application/octet-stream"),
      );
      const isIndexHtml = !upload && (pathname === "/" || pathname === "/index.html");
      if (upload) {
        if (attachment || url.searchParams.get("download") === "1") {
          const name = sanitizeFilename(url.searchParams.get("name") ?? "");
          res.setHeader(
            "Content-Disposition",
            contentDisposition("attachment", name || path.basename(target)),
          );
          res.setHeader("Cache-Control", "no-store");
        } else res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
        // Uploads are user-controlled even when their ext is a raster image.
        res.setHeader("Content-Security-Policy", "sandbox");
        res.setHeader("X-Content-Type-Options", "nosniff");
      } else if (pathname === "/sw.js") {
        res.setHeader("Cache-Control", "no-cache");
        res.setHeader("Service-Worker-Allowed", "./");
      } else if (isIndexHtml || pathname === "/manifest.webmanifest") {
        res.setHeader("Cache-Control", "no-cache");
      } else if (pathname.startsWith("/assets/")) {
        // Everything under assets/ is content-hashed by Vite (JS, CSS, fonts).
        res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
      } else if (pathname.startsWith("/icons/") || pathname.startsWith("/file-icons/")) {
        // Not content-hashed, so not immutable; a day spares the home-screen
        // app a re-download on every cold start.
        res.setHeader("Cache-Control", "public, max-age=86400");
      }
      if (!upload && GZIP_EXTS.has(ext)) {
        res.setHeader("Vary", "Accept-Encoding");
        const encoding = negotiateEncoding(req.headers["accept-encoding"]);
        if (!encoding) {
          res.setHeader("Cache-Control", "no-store");
          res.statusCode = 406;
          res.end();
          return;
        }
        if (encoding === "gzip" || isIndexHtml) {
          return void this.serveNegotiated(target, stat.mtimeMs, isIndexHtml, encoding, res).catch(
            (error: unknown) => {
              if (res.destroyed) return;
              if ((error as NodeJS.ErrnoException).code === "ENOENT") return notFound(res);
              res.statusCode = 500;
              res.end("Could not read asset");
            },
          );
        }
      }
      pipeline(fs.createReadStream(target), res, () => {});
    } catch (e) {
      res.statusCode = 500;
      res.end(String(e));
    }
  }

  private async handleSettings(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    pathname: string,
  ): Promise<void> {
    try {
      if (pathname === "/api/settings" && req.method === "GET") {
        const snapshot = readSettingsSnapshot(this.baseDir, this.webDir);
        json(res, 200, snapshot);
        return;
      }
      if (pathname === "/api/settings" && (req.method === "PUT" || req.method === "POST")) {
        if (
          req.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json"
        ) {
          json(res, 415, { error: "Send JSON" });
          return;
        }
        const payload = await readJson(req, res, 256 * 1024);
        if (!payload) return;
        writeSettingsUpdate(this.baseDir, payload.value as SettingsUpdatePayload);
        await this.onSettingsUpdated?.();
        const snapshot = readSettingsSnapshot(this.baseDir, this.webDir);
        json(res, 200, snapshot);
        return;
      }
      if (pathname === "/api/settings/providers/probe" && req.method === "POST") {
        if (
          req.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json"
        ) {
          json(res, 415, { error: "Send JSON" });
          return;
        }
        const payload = await readJson(req, res, 32 * 1024);
        if (!payload) return;
        const result = await probeProviderModels(
          payload.value as ProviderProbeRequest,
          this.baseDir,
        );
        json(res, 200, result);
        return;
      }
      json(res, 405, { error: "Method not allowed" });
    } catch (error) {
      if (error instanceof SettingsValidationError) {
        json(res, 400, { error: error.message });
        return;
      }
      json(res, 500, {
        error: error instanceof Error ? error.message : "Failed to process settings request",
      });
    }
  }

  private async handlePush(req: http.IncomingMessage, res: http.ServerResponse, action: string) {
    if (req.method === "GET" && action === "public-key")
      return json(res, 200, { publicKey: this.push.publicKey() });
    if (req.method !== "POST" || !["subscribe", "unsubscribe", "test"].includes(action))
      return json(res, 404, { error: "No such push action" });
    if (req.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json")
      return json(res, 415, { error: "Send JSON" });
    const payload = await readJson(req, res, 8192);
    if (!payload) return;
    const body = payload.value;
    if (action === "test")
      return json(
        res,
        200,
        await this.push.broadcast({ trigger: "test", test: true, body: "Test notification" }),
      );
    if (action === "subscribe") await this.push.subscribe(body);
    else this.push.unsubscribe((body as { endpoint?: unknown } | null)?.endpoint);
    json(res, 200, { ok: true });
  }

  private serveAvatar(name: string, res: http.ServerResponse): void {
    const platform = process.platform;
    for (const base of [this.baseDir, this.webDir]) {
      let realBase: string;
      try {
        realBase = fs.realpathSync(base);
      } catch (e) {
        if (["ENOENT", "ENOTDIR"].includes((e as NodeJS.ErrnoException).code ?? "")) continue;
        throw e;
      }
      const file = path.join(realBase, "avatars", name);
      if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) continue;
      let fd: number;
      try {
        // Darwin's O_NOFOLLOW_ANY rejects symlinks in parent components too.
        const flags =
          platform === "darwin"
            ? fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | 0x20000000
            : platform === "win32"
              ? fs.constants.O_RDONLY
              : fs.constants.O_RDONLY |
                (fs.constants.O_NONBLOCK ?? 0) |
                (fs.constants.O_NOFOLLOW ?? 0);
        fd = fs.openSync(file, flags);
      } catch (e) {
        if (
          ["ENOENT", "ENOTDIR", "ELOOP", "ENXIO", "EMLINK"].includes(
            (e as NodeJS.ErrnoException).code ?? "",
          )
        )
          continue;
        throw e;
      }
      let confined = false;
      try {
        confined = isConfinedAvatar(fd, file, platform);
      } catch (e) {
        fs.closeSync(fd);
        throw e;
      }
      if (!confined) {
        fs.closeSync(fd);
        continue;
      }
      res.setHeader(
        "Content-Type",
        MIME[path.extname(name).toLowerCase()] ?? "application/octet-stream",
      );
      res.setHeader("Cache-Control", "private, no-cache");
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Content-Security-Policy", "sandbox");
      pipeline(fs.createReadStream(file, { fd }), res, () => {});
      return;
    }
    notFound(res);
  }

  // Identifies the served bundle; a client that reconnects and sees a
  // different id reloads itself (home-screen apps never reload on their own).
  buildId(): string {
    const indexPath = path.join(this.webDir, "index.html");
    try {
      const mtimeMs = fs.statSync(indexPath).mtimeMs;
      if (this.cachedBuildId && this.cachedBuildId.mtimeMs === mtimeMs) {
        return this.cachedBuildId.id;
      }
      const html = fs.readFileSync(indexPath, "utf-8");
      const id = htmlBuildId(html);
      this.cachedBuildId = { mtimeMs, id };
      return id;
    } catch {
      return String(process.pid);
    }
  }

  // File preview: a view (listing, text, or what kind of file it is) as JSON,
  // or the raw bytes for images and downloads. Relative paths are resolved
  // against the workspace directory.
  // With a project instead of a workspace, the path is one its board wrote,
  // and only its notes and repository are read.
  private handleFile(url: URL, raw: boolean, res: http.ServerResponse): void {
    const input = url.searchParams.get("path") ?? "";
    const disposition = raw
      ? url.searchParams.get("download") === "1"
        ? "attachment"
        : "inline"
      : null;
    const literalPath = url.searchParams.get("literal") === "1";
    const project = url.searchParams.get("project");
    if (project === null) {
      const found = this.workspacePath(url.searchParams.get("ws") ?? "", input, literalPath);
      return this.sendFile(found.abs, disposition, res, undefined, found.ref);
    }
    this.projectPath(project, input).then(
      (found) =>
        "status" in found
          ? json(res, found.status, { error: found.error })
          : this.sendFile(found.abs, disposition, res, found.candidates, found.ref),
      (e: unknown) => json(res, 500, { error: errorMessage(e) }),
    );
  }

  // Sessions of a project write notes/... for its notes, as its board does;
  // a file at that path in the workspace's own folder comes first. A note
  // comes with `ref`, its notes/... path, for the notes/... links in it.
  private workspacePath(
    ws: string,
    input: string,
    literalPath = false,
  ): { abs: string; ref?: string } {
    const own = resolveFilePath(
      this.cwdOf(ws) ?? os.homedir(),
      input || ".",
      process.platform,
      literalPath,
    );
    if (literalPath) return { abs: own };
    const notes = this.notesOf(ws);
    if (!notes) return { abs: own };
    const p = input.trim();
    const abs =
      /^notes([\\/]|$)/.test(p) && !fs.existsSync(own)
        ? path.resolve(notes, p.slice("notes".length).replace(/^[\\/]+/, "") || ".")
        : own;
    const rel = path.relative(notes, abs);
    if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return { abs };
    const normRel = rel.replace(/\\/g, "/");
    return { abs, ref: normRel ? `notes/${normRel}` : "notes" };
  }

  // For a project's board: `ref`, the path as it writes it (the one found
  // for a shorthand), and `candidates`, what a path not there may mean.
  private sendFile(
    abs: string,
    disposition: Disposition | null,
    res: http.ServerResponse,
    candidates?: string[],
    ref?: string,
  ): void {
    const fail = (e: unknown) => {
      const code = (e as NodeJS.ErrnoException).code;
      const [status, error] =
        e instanceof NotRegularFile
          ? [400, e.message]
          : code === "ENOENT" || code === "ENOTDIR"
            ? [404, "No such file or directory"]
            : code === "ENAMETOOLONG" || code === "ELOOP"
              ? [400, "Not a path that can be opened"]
              : code === "EACCES" || code === "EPERM"
                ? [403, "Permission denied"]
                : [500, errorMessage(e)];
      res.statusCode = status;
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.end(
        JSON.stringify({ error, path: abs, ...(status === 404 && candidates && { candidates }) }),
      );
    };
    if (disposition) return this.sendRaw(abs, disposition, res, fail);
    readFileView(abs).then((view) => {
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.setHeader("Cache-Control", "no-store");
      res.end(JSON.stringify(ref === undefined ? view : { ...view, ref }));
    }, fail);
  }

  private async projectPath(
    projectId: string,
    input: string,
  ): Promise<
    { abs: string; ref: string; candidates?: string[] } | { status: number; error: string }
  > {
    const paths = this.projectOf(projectId);
    if (!paths) return { status: 404, error: "No such project" };
    if (input.length > 4096) return { status: 400, error: "Not a path that can be opened" };
    const abs = resolveProjectPath(input || ".", paths.root, paths.notesDir);
    if (!abs) return { status: 403, error: "Outside the project's repository and notes" };
    const ref = (p: string) => boardRef(p, paths.root, paths.notesDir);
    if (fs.existsSync(abs)) return { abs, ref: ref(abs) };
    const found = await findBySuffix(input, paths.root, paths.notesDir);
    if (found.length === 1) return { abs: found[0].abs, ref: found[0].ref };
    return {
      abs,
      ref: ref(abs),
      ...(found.length > 0 && { candidates: found.slice(0, 20).map((f) => f.ref) }),
    };
  }

  // The changes of the repository holding `dir` (the workspace's folder by
  // default) against its base branch, or one file's diff.
  private handleDiff(url: URL, one: boolean, res: http.ServerResponse): void {
    const ws = url.searchParams.get("ws") ?? "";
    const cwd = this.cwdOf(ws) ?? os.homedir();
    const dir = resolveFilePath(cwd, url.searchParams.get("dir") || ".");
    const q = (k: string) => url.searchParams.get(k) ?? "";
    const work = one
      ? fileDiff(
          dir,
          {
            path: q("path"),
            ...(q("old") && { oldPath: q("old") }),
            untracked: q("untracked") === "1",
          },
          q("against"),
        )
      : changes(dir, dir === cwd ? this.prBaseOf(ws) : null);
    work.then(
      (body) => json(res, 200, body),
      (e: unknown) =>
        json(res, e instanceof NotARepository ? 404 : 400, {
          error: errorMessage(e),
        }),
    );
  }

  // Headers go out only once the file is open, so an unreadable file is
  // still an error response; a cancelled download closes the file.
  private sendRaw(
    abs: string,
    disposition: Disposition,
    res: http.ServerResponse,
    fail: (e: unknown) => void,
  ): void {
    fs.promises.stat(abs).then((stat) => {
      if (!stat.isFile()) return fail(new NotRegularFile());
      const stream = fs.createReadStream(abs);
      stream.once("error", (e) => {
        if (!res.destroyed && !res.headersSent) fail(e);
      });
      stream.once("open", () => {
        // The response may have closed while the file was opening. In that
        // case pipeline can throw synchronously instead of calling its callback.
        if (res.destroyed || res.writableEnded || res.socket?.destroyed) {
          stream.destroy();
          return;
        }
        const ext = path.extname(abs).trim().toLowerCase();
        res.setHeader("Content-Type", MIME[ext] ?? "application/octet-stream");
        // A previewed .html/.svg must not run script on the app's origin; a
        // sandboxed PDF would not render at all.
        if (ext !== ".pdf") res.setHeader("Content-Security-Policy", "sandbox");
        res.setHeader("X-Content-Type-Options", "nosniff");
        res.setHeader("Cache-Control", "no-store");
        res.setHeader("Content-Disposition", contentDisposition(disposition, path.basename(abs)));
        pipeline(stream, res, () => {});
      });
    }, fail);
  }

  private async handleUpload(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    filename?: string,
  ): Promise<void> {
    const id = `${Date.now()}-${crypto.randomBytes(16).toString("hex")}`;
    const imageName = decodeUploadFilename(req.headers["x-filename"]);
    const contentType = (req.headers["content-type"] ?? "").split(";", 1)[0].trim().toLowerCase();
    const imageExt = path.extname(imageName).toLowerCase();
    const name = filename
      ? FILE_UPLOAD_PREFIX + id + uploadExtension(filename)
      : (header: Buffer) =>
          id +
          // Browser compression can change the format without changing X-Filename.
          (detectImageExt(header) ??
            UPLOAD_MIME_EXT.get(contentType) ??
            (ALLOWED_UPLOAD_EXTS.has(imageExt) ? imageExt : ".jpg"));
    const saved = await storeRequestBody(
      req,
      res,
      this.uploadsDir,
      this.baseDir,
      UPLOAD_LIMIT,
      name,
      filename ? 0 : 12,
    );
    if (!saved) return;
    const url = `uploads/${path.basename(saved.file)}`;
    console.log(`[upload] saved ${url} (${saved.size} bytes)`);
    if (filename) return json(res, 200, { url });
    uploadJson(res, { url, name: imageName });
  }

  // Layout debug snapshots from the webview (see debugSnapshot.ts) land in
  // logs/debug/ so they can be inspected with the repo tools.
  private async handleSnapshot(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const { debugDir: dir, root } = yaatLayout(this.baseDir);
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const name = `snapshot-${stamp}-${crypto.randomUUID()}.json`;
    const saved = await storeRequestBody(req, res, dir, root, SNAPSHOT_LIMIT, name);
    if (!saved) return;
    const rel = path.relative(root, saved.file);
    console.log(`[debug] snapshot saved ${rel} (${saved.size} bytes)`);
    json(res, 200, { path: rel });
  }

  private async serveNegotiated(
    target: string,
    mtimeMs: number,
    isIndexHtml: boolean,
    encoding: "identity" | "gzip",
    res: http.ServerResponse,
  ): Promise<void> {
    const read = async () => {
      const bytes = await fs.promises.readFile(target);
      if (!isIndexHtml) return bytes;
      const html = bytes.toString("utf-8");
      return Buffer.from(injectBuildId(html, htmlBuildId(html)), "utf-8");
    };
    const body = encoding === "gzip" ? await this.gzipped(target, mtimeMs, read) : await read();
    if (res.destroyed) return;
    if (encoding === "gzip") res.setHeader("Content-Encoding", "gzip");
    res.setHeader("Content-Length", body.length);
    res.end(body);
  }

  private gzipped(file: string, mtimeMs: number, read: () => Promise<Buffer>): Promise<Buffer> {
    const hit = this.gzipCache.get(file);
    if (hit && hit.mtimeMs === mtimeMs) return hit.data;
    const data = read()
      .then((body) => gzip(body, { level: 6 }))
      .catch((error: unknown) => {
        if (this.gzipCache.get(file)?.data === data) this.gzipCache.delete(file);
        throw error;
      });
    this.gzipCache.set(file, { mtimeMs, data });
    return data;
  }
}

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

async function storeRequestBody(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  dir: string,
  root: string,
  limit: number,
  name: string | ((header: Buffer) => string),
  headerBytes = 0,
) {
  const tooLarge = () => {
    // Send the 413 before the connection closes, including for a chunked body.
    res.setHeader("Connection", "close");
    req.resume();
    json(res, 413, { error: "Too large" });
  };
  if (Number(req.headers["content-length"]) > limit) {
    tooLarge();
    return;
  }
  const controller = new AbortController();
  const abort = () => controller.abort();
  res.once("close", abort);
  try {
    ensurePrivateDir(dir, root);
    return await writeAtomicStream(dir, req.iterator({ destroyOnReturn: false }), limit, name, {
      headerBytes,
      signal: controller.signal,
    });
  } catch (error) {
    if (res.destroyed || controller.signal.aborted || (req.destroyed && !req.complete)) return;
    if (error instanceof StreamSizeLimit) return tooLarge();
    req.resume();
    console.error("[upload] failed to save streamed file:", error);
    json(res, 500, { error: "Failed to save upload" });
  } finally {
    res.off("close", abort);
  }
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

function notFound(res: http.ServerResponse): void {
  res.statusCode = 404;
  res.end("Not found");
}

function uploadJson(res: http.ServerResponse, body: unknown): void {
  res.setHeader("Content-Type", "application/json");
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.end(JSON.stringify(body));
}

const TELEMETRY_BODY_MAX = 8 * 1024;

function sameOriginTelemetry(req: http.IncomingMessage): boolean {
  const { origin, host, "sec-fetch-site": site } = req.headers;
  if (!origin || (site !== undefined && site !== "same-origin")) return false;
  try {
    const parsed = new URL(origin);
    if (parsed.origin !== origin || !["http:", "https:"].includes(parsed.protocol)) return false;
    // Browser-controlled Fetch Metadata also works behind a TLS-terminating
    // proxy that rewrites Host. Without it, accept only the direct HTTP origin.
    return site === "same-origin" || (!!host && origin === new URL(`http://${host}`).origin);
  } catch {
    return false;
  }
}

async function receiveTelemetry(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  store: TelemetryStore,
): Promise<void> {
  const noContent = () => {
    res.statusCode = 204;
    res.end();
  };
  const reject = (status: number, error: string) => {
    req.resume();
    json(res, status, { error });
  };
  if (!store.enabled) {
    req.resume();
    return noContent();
  }
  if (!sameOriginTelemetry(req)) return reject(403, "Expected a same-origin request");
  if (req.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json")
    return reject(415, "Send JSON");
  if (Number(req.headers["content-length"]) > TELEMETRY_BODY_MAX) return reject(413, "Too large");

  const collected = await readBody(req, res, TELEMETRY_BODY_MAX, "drain");
  if (collected === undefined || res.writableEnded) return;
  if (!store.enabled) return noContent();
  let body: unknown;
  try {
    body = JSON.parse(collected.toString("utf8"));
  } catch {
    return json(res, 400, { error: "Invalid telemetry JSON" });
  }
  const batch = telemetryBatchSchema.safeParse(body);
  if (!batch.success) return json(res, 400, { error: "Invalid telemetry batch" });
  try {
    store.append(batch.data);
    noContent();
  } catch {
    json(res, 500, { error: "Could not store telemetry" });
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isConfinedAvatar(fd: number, file: string, platform: NodeJS.Platform): boolean {
  const fdStat = fs.fstatSync(fd, { bigint: true });
  if (!fdStat.isFile()) return false;
  if (platform === "darwin") return true;
  if (platform === "linux") return fs.readlinkSync(`/proc/self/fd/${fd}`) === file;
  let realFile: string;
  try {
    realFile = fs.realpathSync(file);
  } catch (e) {
    if (["ENOENT", "ENOTDIR", "ELOOP"].includes((e as NodeJS.ErrnoException).code ?? "")) {
      return false;
    }
    throw e;
  }
  const samePath =
    platform === "win32" ? realFile.toLowerCase() === file.toLowerCase() : realFile === file;
  if (!samePath) return false;
  const pathStat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  return Boolean(pathStat?.isFile() && pathStat.dev === fdStat.dev && pathStat.ino === fdStat.ino);
}

const UPLOAD_MIME_EXT = new Map([
  ["image/jpeg", ".jpg"],
  ["image/jpg", ".jpg"],
  ["image/png", ".png"],
  ["image/gif", ".gif"],
  ["image/webp", ".webp"],
]);

const ALLOWED_UPLOAD_EXTS = new Set([".jpg", ".jpeg", ".png", ".gif", ".webp"]);

function sanitizeFilename(name: string): string {
  return path.win32
    .basename(name)
    .replace(/[\p{Cc}\p{Bidi_Control}]/gu, "")
    .trimEnd()
    .trimStart()
    .replace(/^(?:\.{2,}|[.\s]+$)[.\s]*/, "");
}

function uploadExtension(name: string): string {
  const ext = path.extname(sanitizeFilename(name)).toLowerCase();
  return /^\.[a-z0-9]{1,16}$/.test(ext) ? ext : "";
}

function decodeUploadFilename(header: string | string[] | undefined): string {
  const raw = Array.isArray(header) ? header[0] : header;
  if (!raw) return "image.jpg";
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}
