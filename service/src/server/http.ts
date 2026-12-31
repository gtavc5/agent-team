import { z } from "zod";
import {
  canonicalPath,
  diskSpelling,
  relativeUnder,
  sameStatIdentity,
} from "../storage/path-identity";
import * as crypto from "crypto";
import { detectImageExt } from "../storage/image";
import { isSameOriginRequest, isUnsafeHttpMethod, json, readJson } from "./http/response";
import { isRevealableLocalPath, revealInFileExplorer } from "./http/reveal-file";
import { HtmlPreviews } from "./http/html-previews";
import { VoiceRoutes } from "./http/voice";
import { handleMemoryHttp, type MemoryRouteDeps } from "./http/memory";
import { yaatLayout, ensurePrivateDir } from "../storage/layout";
import { StreamSizeLimit, writeAtomicStream } from "../storage/atomic-write";
import * as fs from "fs";
import * as os from "os";
import type * as http from "http";
import * as path from "path";
import { pipeline } from "stream";
import { pipeline as streamTo } from "node:stream/promises";
import { MediaPreviewCache } from "./http/media-preview";
import { Assets, MIME, notFound } from "./http/assets";
import {
  Previews,
  localRequest,
  parseUiRoute,
  matchWorkspacesToPreviews,
  type WorkspaceMatchInfo,
} from "./http/previews";
import {
  parseMemoryUsageRequest,
  parseUsageRequest,
  type MemoryUsageRequest,
  type UsageRequest,
} from "../usage/request";
import { memoryUsageView, usageView } from "../usage/service";
import { PushStore, SubscriptionLimit } from "../push/store";
import { InvalidSubscription } from "../push/transport";
import type { Auth } from "./auth";
import type { BrowserBridgeStatus } from "../../../shared/browser-bridge";
import { formatReport, type RuntimeReport } from "./diagnostics";
import {
  DEFAULT_MEMORY_TOP,
  MAX_MEMORY_TOP,
  formatMemoryReport,
  type MemoryDiagnosticsReport,
} from "./memory-diagnostics";
import { NotRegularFile, readFileView, resolveFilePath } from "../repo/files";
import { changes, localChanges, fileDiff, NotARepository } from "../repo/diff";
import { boardRef, findBySuffix, resolveProjectPath, type ProjectPaths } from "../project/paths";
import { TELEMETRY_BODY_MAX } from "../../../shared/telemetry";
import { telemetryBatchSchema, type TelemetryStore } from "../storage/telemetry";
import type { ProviderProbeRequest, SettingsUpdatePayload } from "../../../shared/settings";
import { handleMmspBridgeRequest } from "./mmsp-bridge";
import {
  probeProviderModels,
  readSettingsSnapshot,
  SettingsValidationError,
  writeSettingsUpdate,
} from "./settings-service";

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
  return { url, pathname, requestPath, rawPath };
}

function contentDisposition(disposition: Disposition, filename: string): string {
  const fallback = filename.replace(/[^ -~]|["\\/%;]/g, "_");
  const encoded = encodeURIComponent(filename).replace(
    /['()*]/g,
    (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase(),
  );
  return `${disposition}; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

const AV_MIME: Record<string, string> = {
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".ogv": "video/ogg",
  ".mkv": "video/x-matroska",
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".oga": "audio/ogg",
  ".opus": "audio/ogg",
  ".flac": "audio/flac",
};

function byteRange(range: string, size: number) {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(range);
  if (!match || (!match[1] && !match[2])) return null;
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1;
  return start <= end ? { start, end } : null;
}

const UPLOAD_LIMIT = 50 * 1024 * 1024;
const SNAPSHOT_LIMIT = 8 * 1024 * 1024;
const FILE_UPLOAD_PREFIX = "file-";

interface HttpOptions {
  projects?: Pick<
    import("../project/manager").ProjectManager,
    "report" | "editReview" | "activity"
  >;
  auth: Auth;
  webDir: string;
  uploadsDir: string;
  baseDir: string;
  cwdOf?: (workspaceId: string) => string | undefined;
  prBaseOf?: (workspaceId: string) => string | null | undefined;
  projectOf?: (projectId: string) => ProjectPaths | undefined;
  notesOf?: (workspaceId: string) => string | undefined;
  diagnostics?: () => RuntimeReport;
  memoryDiagnostics?: (top?: number) => Promise<MemoryDiagnosticsReport>;
  browserBridge?: {
    status: () => Promise<BrowserBridgeStatus>;
    scriptDownload: () => { file: string; filename: string } | null;
  };
  telemetry?: TelemetryStore;
  push?: PushStore;
  memory?: MemoryRouteDeps;
  previews?: Previews;
  workspacesOf?: () => WorkspaceMatchInfo[];
  voice?: VoiceRoutes;
  onSettingsUpdated?: () => Promise<void> | void;
  revealFile?: (abs: string) => Promise<void>;
}

// HTTP routes and the shared session boundary for WebSocket upgrades.
export class HttpHandler {
  private readonly mediaPreviews = new MediaPreviewCache();
  private readonly fileTags = new Map<string, string>();
  private readonly assets: Assets;
  private readonly htmlPreviews: HtmlPreviews;
  private readonly push: PushStore;
  private readonly previews: Previews;
  private readonly voice: VoiceRoutes;

  constructor(private readonly options: HttpOptions) {
    const { webDir, baseDir, cwdOf, projectOf, notesOf } = options;
    this.assets = new Assets(webDir);
    this.push = options.push ?? new PushStore(baseDir);
    this.previews = options.previews ?? new Previews();
    this.voice = options.voice ?? new VoiceRoutes(baseDir);
    this.htmlPreviews = new HtmlPreviews(
      cwdOf ?? (() => undefined),
      projectOf ?? (() => undefined),
      notesOf ?? (() => undefined),
      (ws, input) => this.workspacePath(ws, input, path.isAbsolute(input)).abs,
    );
  }

  buildId(): string {
    return this.assets.release()?.buildId ?? String(process.pid);
  }

  authorizeSocket(req: http.IncomingMessage): boolean {
    try {
      // Previews share the production socket, never a worktree-specific endpoint,
      // and sandboxed opaque-origin or cross-site documents must never attach.
      return (
        isSameOriginRequest(req) &&
        parseUiRoute(parseRequestTarget(req.url).pathname).id === null &&
        this.options.auth.isAuthenticated(req)
      );
    } catch {
      return false;
    }
  }

  handle(req: http.IncomingMessage, res: http.ServerResponse): void {
    void this.route(req, res);
  }

  private async route(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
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
      const { url, pathname: full, requestPath: raw } = requestTarget;
      const { id, pathname } = parseUiRoute(full);
      if (
        (id !== null || raw.startsWith("/preview/")) &&
        (raw !== full ||
          /%2f/i.test(url.pathname) ||
          id === null ||
          !/^[a-f0-9]{8}$/.test(id) ||
          !url.pathname.startsWith("/preview/" + id))
      )
        return notFound(res);
      const requestPath = id === null ? raw : pathname;
      const isEntry = pathname === "" || pathname === "/" || pathname === "/index.html";

      const mmspRoute = /^\/api\/mmsp\/([^/]+)\/v1\/(models|chat\/completions)$/.exec(pathname);
      if (mmspRoute) {
        return void handleMmspBridgeRequest(
          req,
          res,
          mmspRoute[1],
          mmspRoute[2],
          this.options.baseDir,
          !this.options.auth.enabled || this.options.auth.isAuthenticated(req),
        );
      }

      if (requestPath.startsWith("/html-preview/") || pathname.startsWith("/html-preview/")) {
        const previewRawPath =
          id !== null
            ? requestTarget.rawPath.slice(("/preview/" + id).length)
            : requestTarget.rawPath;
        return this.htmlPreviews.serve(req, res, previewRawPath);
      }

      if (this.options.auth.enabled) {
        if (pathname === "/login") {
          if (isUnsafeHttpMethod(req.method) && !isSameOriginRequest(req))
            return json(res, 403, { error: "Forbidden origin" });
          return this.options.auth.handleLogin(req, res);
        }
        // Install metadata must be fetchable without a session: iOS reads the
        // manifest and icons when adding to the home screen.
        const publicAsset =
          full === "/sw.js" || full === "/manifest.webmanifest" || full.startsWith("/icons/");
        if (!publicAsset && !this.options.auth.isAuthenticated(req)) {
          if (
            (id !== null && !isEntry) ||
            pathname === "/api" ||
            pathname.startsWith("/api/") ||
            (req.method === "POST" && (pathname === "/upload" || pathname === "/debug/snapshot"))
          ) {
            return json(res, 401, { error: "Authentication required" });
          }
          // Resolve from the browser's encoded path, below any proxy mount prefix.
          const depth = url.pathname.slice(1).split("/").length - 1;
          const login =
            id === null ? "../".repeat(depth) + "login" : pathname ? "login" : id + "/login";
          res.statusCode = 302;
          const ws = isEntry && url.searchParams.get("ws");
          res.setHeader("Location", `${login}${ws ? `?ws=${encodeURIComponent(ws)}` : ""}`);
          res.end();
          return;
        }
      }

      // Reject cross-origin/opaque browser writes globally, and opaque-origin reads on private routes.
      if (
        (isUnsafeHttpMethod(req.method) && !isSameOriginRequest(req)) ||
        (req.headers.origin === "null" &&
          (pathname.startsWith("/api/") ||
            pathname === "/upload" ||
            pathname === "/debug/snapshot"))
      )
        return json(res, 403, { error: "Forbidden origin" });

      if (pathname === "/api/settings" || pathname === "/api/settings/providers/probe") {
        return void this.handleSettings(req, res, pathname);
      }

      const uiStatus = pathname === "/api/ui";
      const allowPreviews =
        (uiStatus || id !== null) && (this.options.auth.enabled || localRequest(req));
      if (id !== null && !allowPreviews)
        return json(res, 403, { error: "Preview requires direct loopback or authentication" });
      const targets = allowPreviews ? await this.previews.list(uiStatus ? null : id) : [];
      const preview = targets.find((t) => t.info.id === id);
      if (id !== null) {
        if (!preview && !isEntry) return json(res, 404, { error: "Preview removed" });
        if (!preview || !pathname) {
          const dest = preview ? id + "/" : pathname ? "../../" : "../";
          res.writeHead(302, { "Cache-Control": "no-store", Location: dest + url.search }).end();
          return;
        }
      }
      if (uiStatus) {
        if (req.method !== "GET") return json(res, 405, { error: "Expected GET" });
        const productionBuildId = this.assets.release()?.buildId;
        if (!productionBuildId) return json(res, 503, { error: "UI release unavailable" });
        const matched = matchWorkspacesToPreviews(targets, this.options.workspacesOf?.() ?? []);
        const previews = targets.map((t) => ({
          ...t.info,
          workspaceIds: matched.get(t.info.id) ?? [],
        }));
        return json(res, 200, {
          productionBuildId,
          current: previews.find((p) => p.id === id) ?? {
            id: "production",
            buildId: productionBuildId,
          },
          previews,
        });
      }
      if (pathname === "/api/voice/status" || pathname === "/api/transcribe")
        return await this.voice.handle(req, res, pathname, url.searchParams);

      if (pathname === "/api/html-previews" || pathname.startsWith("/api/html-previews/"))
        return this.htmlPreviews.handle(req, res, pathname);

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
      if (req.method === "POST" && pathname === "/api/telemetry" && this.options.telemetry)
        return void receiveTelemetry(req, res, this.options.telemetry);
      if (req.method === "GET" && pathname === "/api/telemetry/summary" && this.options.telemetry) {
        const raw = url.searchParams.get("days") ?? "30";
        const days = Number(raw);
        if (!/^\d{1,3}$/.test(raw) || days < 1 || days > 365)
          return json(res, 400, { error: "days must be an integer from 1 to 365" });
        return json(res, 200, this.options.telemetry.summary(days));
      }

      if (req.method === "GET" && pathname === "/api/project/report" && this.options.projects) {
        const project = url.searchParams.get("project");
        const report = url.searchParams.get("report");
        if (!project || !report) return json(res, 400, { error: "Expected project and report" });
        try {
          return json(res, 200, this.options.projects.report(project, report));
        } catch {
          return json(res, 404, { error: "Report unavailable" });
        }
      }
      if (req.method === "POST" && pathname === "/api/project/review" && this.options.projects) {
        const payload = await readJson(req, res, 8192);
        if (!payload) return;
        const edit = z
          .object({
            projectId: z.string().min(1),
            sessionId: z.string().min(1),
            assignmentId: z.string().min(1),
            reportId: z.string().min(1).optional(),
            review: z
              .object({
                sessionId: z.string().min(1),
                mode: z.enum(["report_challenge", "code_blind"]),
                maxRounds: z.number().int().min(1).max(10),
              })
              .nullable(),
          })
          .safeParse(payload.value);
        if (!edit.success) return json(res, 400, { error: "Invalid review assignment" });
        const { projectId, sessionId, assignmentId, reportId, review } = edit.data;
        try {
          await this.options.projects.editReview(projectId, sessionId, {
            assignmentId,
            reportId,
            reviewSessionId: review?.sessionId,
            reviewMode: review?.mode,
            maxRounds: review?.maxRounds,
          });
          return json(res, 200, { ok: true });
        } catch (error) {
          return json(res, 409, {
            error: error instanceof Error ? error.message : "Review unavailable",
          });
        }
      }
      if (req.method === "GET" && pathname === "/api/project/work" && this.options.projects) {
        const project = url.searchParams.get("project");
        const objective = url.searchParams.get("objective");
        const issue = url.searchParams.get("issue");
        if (!project || (objective !== null && issue !== null) || objective === "" || issue === "")
          return json(res, 400, { error: "Invalid work target" });
        try {
          const items = await this.options.projects.activity(
            project,
            objective ? { objective } : issue ? { issue } : "summary",
          );
          return json(res, 200, items);
        } catch {
          return json(res, 404, { error: "Work history unavailable" });
        }
      }

      if (req.method === "GET" && pathname === "/api/usage/overview") {
        let request: UsageRequest;
        try {
          request = parseUsageRequest(url.searchParams);
        } catch {
          return json(res, 400, { error: "Invalid usage filters" });
        }
        return void usageView(this.options.baseDir, request).then(
          (view) => json(res, 200, view),
          (error: unknown) =>
            error instanceof RangeError
              ? json(res, 400, { error: "Invalid usage query" })
              : json(res, 503, { error: "Usage data unavailable" }),
        );
      }

      if (req.method === "GET" && pathname === "/api/usage/memory") {
        let request: MemoryUsageRequest;
        try {
          request = parseMemoryUsageRequest(url.searchParams);
        } catch {
          return json(res, 400, { error: "Invalid usage filters" });
        }
        return void memoryUsageView(this.options.baseDir, request).then(
          (view) => json(res, 200, view),
          (error: unknown) =>
            error instanceof RangeError
              ? json(res, 400, { error: "Invalid usage query" })
              : json(res, 503, { error: "Usage data unavailable" }),
        );
      }

      if (pathname.startsWith("/api/memory") && this.options.memory) {
        if (await handleMemoryHttp(req, res, pathname, url.searchParams, this.options.memory)) {
          return;
        }
      }

      if (pathname === "/api/browser-bridge/status" && this.options.browserBridge) {
        if (req.method !== "GET") return json(res, 405, { error: "Expected GET" });
        return json(res, 200, await this.options.browserBridge.status());
      }
      if (pathname === "/api/browser-bridge/script" && this.options.browserBridge) {
        if (req.method !== "GET") return json(res, 405, { error: "Expected GET" });
        const download = this.options.browserBridge.scriptDownload();
        if (!download) return json(res, 404, { error: "Browser bridge script unavailable" });
        const source = await fs.promises.readFile(download.file, "utf8");
        res.writeHead(200, {
          "Content-Type": "text/javascript; charset=utf-8",
          "Content-Disposition": contentDisposition("attachment", download.filename),
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
          "Content-Security-Policy": "sandbox",
        });
        res.end(source);
        return;
      }

      if (req.method === "GET" && pathname === "/api/diagnostics" && this.options.diagnostics) {
        const report = this.options.diagnostics();
        if (url.searchParams.get("format") === "text") {
          res.setHeader("Content-Type", "text/plain; charset=utf-8");
          res.setHeader("Cache-Control", "no-store");
          res.end(formatReport(report));
        } else json(res, 200, report);
        return;
      }

      if (
        req.method === "GET" &&
        pathname === "/api/diagnostics/memory" &&
        this.options.memoryDiagnostics
      ) {
        const rawTop = url.searchParams.get("top");
        let top = DEFAULT_MEMORY_TOP;
        if (rawTop !== null) {
          top = Number(rawTop);
          if (!/^\d{1,3}$/.test(rawTop) || top < 1 || top > MAX_MEMORY_TOP)
            return json(res, 400, { error: `top must be an integer from 1 to ${MAX_MEMORY_TOP}` });
        }
        const report = await this.options.memoryDiagnostics(top);
        if (url.searchParams.get("format") === "text") {
          res.setHeader("Content-Type", "text/plain; charset=utf-8");
          res.setHeader("Cache-Control", "no-store");
          res.end(formatMemoryReport(report));
        } else json(res, 200, report);
        return;
      }

      if (req.method === "POST" && pathname === "/debug/snapshot")
        return void this.handleSnapshot(req, res, url.searchParams.get("absolute") === "1");

      if (
        (req.method === "GET" && pathname === "/api/file") ||
        ((req.method === "GET" || req.method === "HEAD") && pathname === "/api/file/raw")
      )
        return this.handleFile(url, pathname === "/api/file/raw", res);

      if (req.method === "POST" && pathname === "/api/file/reveal")
        return void (await this.handleRevealFile(req, res));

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
        return this.serveAvatar(name, req, res, (preview?.release ?? this.assets.release())?.dir);
      }

      if (!pathname.startsWith("/uploads/")) {
        if (preview) await preview.assets.serve(req, res, pathname, preview.release);
        else await this.assets.serve(req, res, pathname);
        return;
      }
      if (!/^\/uploads\/[\w-][\w.-]*$/.test(requestPath)) return notFound(res);
      const target = path.join(this.options.uploadsDir, pathname.slice("/uploads/".length));
      if (!fs.lstatSync(target, { throwIfNoEntry: false })?.isFile()) return notFound(res);
      if (req.method !== "GET" && req.method !== "HEAD") return notFound(res);
      const ext = path.extname(target).toLowerCase();
      const raster =
        ALLOWED_UPLOAD_EXTS.has(ext) &&
        !path.basename(fs.realpathSync.native(target)).startsWith(FILE_UPLOAD_PREFIX);
      const download = url.searchParams.get("download") === "1" || (!raster && !AV_MIME[ext]);
      await this.sendRegularFile(target, res, {
        upload: true,
        type: raster ? MIME[ext] : download ? "application/octet-stream" : AV_MIME[ext],
        disposition: download ? "attachment" : raster ? undefined : "inline",
        name: sanitizeFilename(url.searchParams.get("name") ?? "") || path.basename(target),
        preview: url.searchParams.get("preview"),
      });
    } catch (e) {
      if (res.destroyed || res.writableEnded) return;
      if (res.headersSent) {
        res.destroy();
        return;
      }
      res.setHeader("Cache-Control", "no-store");
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return notFound(res);
      console.error("[http] request failed", (e as NodeJS.ErrnoException).code);
      res.statusCode = 500;
      res.end("Internal Server Error");
    }
  }

  private async handleSettings(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    pathname: string,
  ): Promise<void> {
    try {
      if (pathname === "/api/settings" && req.method === "GET") {
        const snapshot = readSettingsSnapshot(this.options.baseDir, this.options.webDir);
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
        writeSettingsUpdate(this.options.baseDir, payload.value as SettingsUpdatePayload);
        await this.options.onSettingsUpdated?.();
        const snapshot = readSettingsSnapshot(this.options.baseDir, this.options.webDir);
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
          this.options.baseDir,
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

  private serveAvatar(
    name: string,
    req: http.IncomingMessage,
    res: http.ServerResponse,
    webDir?: string,
  ): void {
    const platform = process.platform;
    for (const base of [this.options.baseDir, webDir]) {
      if (!base) continue;
      let realBase: string;
      try {
        realBase = fs.realpathSync.native(base);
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
      let streaming = false;
      try {
        if (!isConfinedAvatar(fd, file, platform)) continue;
        const stat = fs.fstatSync(fd);
        const tag = `"${stat.size}-${stat.mtimeMs}"`;
        res.setHeader(
          "Content-Type",
          MIME[path.extname(name).toLowerCase()] ?? "application/octet-stream",
        );
        res.setHeader("Cache-Control", "private, no-cache");
        res.setHeader("X-Content-Type-Options", "nosniff");
        res.setHeader("Content-Security-Policy", "sandbox");
        res.setHeader("ETag", `W/${tag}`);
        if (notModified(req, tag)) res.statusCode = 304;
        if (res.statusCode === 304 || req.method === "HEAD") {
          res.end();
          return;
        }
        pipeline(fs.createReadStream(file, { fd }), res, (error) => {
          if (error && error.code !== "ERR_STREAM_PREMATURE_CLOSE" && error.code !== "ECONNRESET")
            console.error("[http] avatar stream failed", error.code);
        });
        streaming = true;
        return;
      } finally {
        if (!streaming) fs.closeSync(fd);
      }
    }
    notFound(res);
  }

  // File preview: a view (listing, text, or what kind of file it is) as JSON,
  // or the raw bytes for images and downloads. Relative paths are resolved
  // against the workspace directory.
  // With a project instead of a workspace, the path is one its board wrote,
  // and only its notes and repository are read.
  private handleFile(url: URL, raw: boolean, res: http.ServerResponse): void {
    const input = url.searchParams.get("path") ?? "";
    const rawParams = raw ? url.searchParams : null;
    const literalPath = url.searchParams.get("literal") === "1";
    const project = url.searchParams.get("project");
    if (project === null) {
      const found = this.workspacePath(url.searchParams.get("ws") ?? "", input, literalPath);
      return this.sendFile(found.abs, rawParams, res, undefined, found.ref);
    }
    this.projectPath(project, input).then(
      (found) =>
        "status" in found
          ? json(res, found.status, { error: found.error })
          : this.sendFile(found.abs, rawParams, res, found.candidates, found.ref),
      (e: unknown) => json(res, 500, { error: errorMessage(e) }),
    );
  }

  // Sessions of a project write notes/... for its notes, as its board does;
  // a file at that path in the workspace's own folder comes first. A note
  // comes with `ref`, its notes/... path, for the notes/... links in it.
  private async handleRevealFile(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    if (!localRequest(req)) {
      req.resume();
      json(res, 403, { error: "Available only to a local browser" });
      return;
    }
    if (
      req.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json"
    ) {
      req.resume();
      json(res, 415, { error: "Send JSON" });
      return;
    }
    const payload = await readJson(req, res, 16 * 1024);
    if (!payload) return;
    const rawBody: unknown = payload.value;
    if (!rawBody || typeof rawBody !== "object") {
      json(res, 400, { error: "Not a path that can be revealed" });
      return;
    }
    const body = rawBody as { ws?: unknown; path?: unknown; literal?: unknown };
    const input = typeof body.path === "string" ? body.path : null;
    if (input === null || input.length > 4096 || !isRevealableLocalPath(input)) {
      json(res, 400, { error: "Not a path that can be revealed" });
      return;
    }
    const ws = typeof body.ws === "string" ? body.ws : "";
    const abs = this.workspacePath(ws, input || ".", body.literal === true).abs;
    if (!path.isAbsolute(abs) || !isRevealableLocalPath(abs)) {
      json(res, 400, { error: "Not a local path" });
      return;
    }
    try {
      const st = await fs.promises.stat(abs);
      if (!st.isFile() && !st.isDirectory()) {
        json(res, 400, { error: "Not a regular file" });
        return;
      }
      await (this.options.revealFile ?? revealInFileExplorer)(abs);
      json(res, 200, { ok: true });
    } catch (e) {
      const code = (e as NodeJS.ErrnoException | undefined)?.code;
      json(res, code === "ENOENT" || code === "ENOTDIR" ? 404 : 500, { error: errorMessage(e) });
    }
  }

  private workspacePath(
    ws: string,
    input: string,
    literalPath = false,
  ): { abs: string; ref?: string } {
    const own = resolveFilePath(
      this.options.cwdOf?.(ws) ?? os.homedir(),
      input || ".",
      process.platform,
      literalPath,
    );
    if (literalPath) return { abs: own };
    const notes = this.options.notesOf?.(ws);
    if (!notes) return { abs: own };
    const p = input.trim();
    const abs =
      /^notes([\\/]|$)/.test(p) && !fs.existsSync(own)
        ? path.resolve(notes, p.slice("notes".length).replace(/^[\\/]+/, "") || ".")
        : own;
    const rel = relativeUnder(notes, abs);
    if (rel === undefined) return { abs };
    const normRel = rel.replace(/\\/g, "/");
    return { abs, ref: normRel ? `notes/${normRel}` : "notes" };
  }

  // For a project's board: `ref`, the path as it writes it (the one found
  // for a shorthand), and `candidates`, what a path not there may mean.
  private sendFile(
    abs: string,
    rawParams: URLSearchParams | null,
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
    if (rawParams) {
      const ext = path.extname(abs).trim().toLowerCase();
      void this.sendRegularFile(abs, res, {
        type: AV_MIME[ext] ?? MIME[ext] ?? "application/octet-stream",
        disposition: rawParams.get("download") === "1" ? "attachment" : "inline",
        name: path.basename(abs),
        preview: rawParams.get("preview"),
      }).catch((e) => {
        if (res.destroyed) return;
        if (res.headersSent) res.destroy();
        else fail(e);
      });
      return;
    }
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
    const paths = this.options.projectOf?.(projectId);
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
    const cwd = this.options.cwdOf?.(ws) ?? os.homedir();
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
          url.searchParams.get("scope") ?? undefined,
        )
      : q("mode") === "local"
        ? localChanges(dir)
        : changes(
            dir,
            canonicalPath(dir) === canonicalPath(cwd) ? this.options.prBaseOf?.(ws) : null,
          );
    work.then(
      (body) => json(res, 200, body),
      (e: unknown) =>
        json(res, e instanceof NotARepository ? 404 : 400, {
          error: errorMessage(e),
        }),
    );
  }

  private async sendRegularFile(
    abs: string,
    res: http.ServerResponse,
    options: {
      type: string;
      disposition?: Disposition;
      name: string;
      preview: string | null;
      upload?: boolean;
    },
  ) {
    const { req } = res;
    const { type, disposition, name, preview, upload } = options;
    if (!upload && !(await fs.promises.stat(abs)).isFile()) throw new NotRegularFile();
    const flags =
      fs.constants.O_RDONLY |
      (fs.constants.O_NONBLOCK ?? 0) |
      (upload ? (fs.constants.O_NOFOLLOW ?? 0) : 0);
    const file = await fs.promises.open(abs, flags);
    try {
      const stat = await file.stat({ bigint: true });
      if (!stat.isFile()) throw new NotRegularFile();
      let size = Number(stat.size);
      // Reuse the content digest across seeks, not a size/mtime validator. Read and
      // stream the same open descriptor even if the pathname is replaced mid-request.
      const key = `${abs}:${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
      let tag = this.fileTags.get(key);
      if (!tag) {
        const hash = crypto.createHash("sha256");
        const buffer = Buffer.allocUnsafe(Math.min(size, 256 * 1024));
        for (let pos = 0; pos < size;) {
          if (res.destroyed) return;
          const { bytesRead } = await file.read(
            buffer,
            0,
            Math.min(buffer.length, size - pos),
            pos,
          );
          if (!bytesRead) throw new Error("File changed during read");
          hash.update(buffer.subarray(0, bytesRead));
          pos += bytesRead;
        }
        tag = `"${hash.digest("hex")}"`;
        if (this.fileTags.size >= 128) this.fileTags.delete(this.fileTags.keys().next().value!);
        this.fileTags.set(key, tag);
      }
      const image =
        preview && disposition !== "attachment"
          ? await this.mediaPreviews.get(file, size, tag, type, preview)
          : null;
      if (res.destroyed) return;
      if (image) {
        size = image.length;
        tag = `"${crypto.hash("sha256", image)}"`;
      }
      res.setHeader("Content-Type", image ? "image/webp" : type);
      // Only raw PDFs need an unsandboxed viewer. Never allow uploaded content to run scripts.
      if (upload || type !== "application/pdf") res.setHeader("Content-Security-Policy", "sandbox");
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader(
        "Cache-Control",
        upload && !disposition && (!preview || image)
          ? "public, max-age=31536000, immutable"
          : "no-store",
      );
      if (disposition) res.setHeader("Content-Disposition", contentDisposition(disposition, name));
      res.setHeader("Accept-Ranges", "bytes");
      res.setHeader("ETag", tag);
      if (notModified(req, tag)) {
        res.statusCode = 304;
        res.end();
        return;
      }
      const { range, "if-range": validator } = req.headers;
      let start = 0,
        end = size - 1;
      if (range !== undefined && (validator === undefined || validator === tag)) {
        const part = byteRange(range, size);
        if (!part) {
          res.statusCode = 416;
          res.setHeader("Content-Range", `bytes */${size}`);
          res.end();
          return;
        }
        ({ start, end } = part);
        res.statusCode = 206;
        res.setHeader("Content-Range", `bytes ${start}-${end}/${size}`);
      }
      res.setHeader("Content-Length", end - start + 1);
      if (req.method === "HEAD" || !size) res.end();
      else if (image) res.end(image.subarray(start, end + 1));
      else await streamTo(file.createReadStream({ start, end }), res);
    } finally {
      await file.close();
    }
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
      this.options.uploadsDir,
      this.options.baseDir,
      UPLOAD_LIMIT,
      name,
      filename ? 0 : 12,
    );
    if (!saved) return;
    const url = `uploads/${path.basename(saved.file)}`;
    console.log(`[upload] saved ${url} (${saved.size} bytes)`);
    if (filename) return json(res, 200, { url });
    json(res, 200, { url, name: imageName });
  }

  // Layout debug snapshots from the webview (see debugSnapshot.ts) land in
  // logs/debug/ so they can be inspected with the repo tools.
  private async handleSnapshot(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    absolute: boolean,
  ): Promise<void> {
    const { debugDir: dir, root } = yaatLayout(this.options.baseDir);
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const name = `snapshot-${stamp}-${crypto.randomUUID()}.json`;
    const saved = await storeRequestBody(req, res, dir, root, SNAPSHOT_LIMIT, name);
    if (!saved) return;
    const rel = path.relative(root, saved.file);
    console.log(`[debug] snapshot saved ${rel} (${saved.size} bytes)`);
    json(res, 200, { path: absolute ? saved.file : rel });
  }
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

async function receiveTelemetry(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  store: TelemetryStore,
): Promise<void> {
  const noContent = () => {
    res.statusCode = 204;
    res.end();
  };
  if (!store.enabled) {
    req.resume();
    return noContent();
  }
  const payload = await readJson(req, res, TELEMETRY_BODY_MAX, {
    invalidJsonError: "Invalid telemetry JSON",
  });
  if (!payload) return;
  if (!store.enabled) return noContent();
  const batch = telemetryBatchSchema.safeParse(payload.value);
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

function notModified(req: http.IncomingMessage, tag: string): boolean {
  if (req.method !== "GET" && req.method !== "HEAD") return false;
  const match = req.headers["if-none-match"];
  if (match === undefined) return false;
  return (
    match.trim() === "*" ||
    match.split(",").some((value) => value.trim().replace(/^W\//, "") === tag)
  );
}

function isConfinedAvatar(fd: number, file: string, platform: NodeJS.Platform): boolean {
  const fdStat = fs.fstatSync(fd, { bigint: true });
  if (!fdStat.isFile()) return false;
  if (platform === "darwin") return true;
  if (platform === "linux") return fs.readlinkSync(`/proc/self/fd/${fd}`) === file;
  let realFile: string;
  try {
    realFile = fs.realpathSync.native(file);
  } catch (e) {
    if (["ENOENT", "ENOTDIR", "ELOOP"].includes((e as NodeJS.ErrnoException).code ?? "")) {
      return false;
    }
    throw e;
  }
  if (realFile !== diskSpelling(file)) return false;
  const pathStat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  return Boolean(pathStat?.isFile() && sameStatIdentity(pathStat, fdStat, platform));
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
