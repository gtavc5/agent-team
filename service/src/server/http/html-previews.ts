import * as crypto from "crypto";
import { previewBridge } from "../../../../shared/html-preview-bridge";
import program from "./preview-program";
import type * as http from "http";
import {
  buildHtmlPreviewSnapshot,
  HtmlPreviewError,
  type HtmlPreviewSnapshot,
} from "../../repo/html-preview";
import { resolveProjectPath, type ProjectPaths } from "../../project/paths";
import { isSameOriginRequest, isUnsafeHttpMethod, json, readJson } from "./response";

type HtmlPreviewMode = "static" | "interactive";

interface HtmlPreviewGrant {
  id: string;
  timer: NodeJS.Timeout;
  expiresAt: number;
  snapshot: HtmlPreviewSnapshot;
  mode: HtmlPreviewMode;
  scopePrefix: string;
}

const GRANT_TTL_MS = 60 * 60_000;
const MAX_ACTIVE_GRANTS = 16;
const MAX_RETAINED_BYTES = 128 * 1024 * 1024;
const PREVIEW_ROUTE = /^\/html-preview\/([A-Za-z0-9_-]{43})\/(.+)$/;
const SAFE_ORIGIN_BASE_RE = /^https?:\/\/[a-zA-Z0-9._:\-[\]]+(?:\/[a-zA-Z0-9._~%-]+)*\/$/;
const PERMISSIONS_POLICY =
  "camera=(), microphone=(), geolocation=(), payment=(), usb=(), display-capture=(), clipboard-read=(), clipboard-write=()";

function decodeAssetPath(rawPath: string): string | null {
  if (!rawPath || rawPath.length > 4096 || rawPath.includes("\0") || rawPath.includes("\\")) {
    return null;
  }
  const segments = rawPath.split("/");
  const decoded: string[] = [];
  for (const seg of segments) {
    if (!seg) return null;
    let d: string;
    try {
      d = decodeURIComponent(seg);
    } catch {
      return null;
    }
    if (!d || d === "." || d === ".." || d.includes("/") || d.includes("\\") || d.includes("\0")) {
      return null;
    }
    decoded.push(d);
  }
  return decoded.join("/");
}

// The UI knows the public mount prefix, which a reverse proxy may strip.
// Only accept that prefix on the request's effective origin.
function deriveOriginBase(req: http.IncomingMessage, clientBase: unknown): string | null {
  const { origin, host, "x-forwarded-proto": proto } = req.headers;
  const requestOrigin = origin ?? `${proto === "https" ? "https" : "http"}://${host}`;
  try {
    const parsed = new URL(typeof clientBase === "string" ? clientBase : requestOrigin);
    if (parsed.origin !== requestOrigin) return null;
    const candidate = parsed.origin + parsed.pathname;
    return SAFE_ORIGIN_BASE_RE.test(candidate) ? candidate : null;
  } catch {
    return null;
  }
}

function buildDocumentCsp(mode: HtmlPreviewMode, scopePrefix: string, nonce?: string): string {
  const sandbox = mode === "interactive" || nonce ? "sandbox allow-scripts" : "sandbox";
  const scriptSrc =
    mode === "interactive"
      ? `'unsafe-inline' ${scopePrefix}`
      : nonce
        ? `'nonce-${nonce}'`
        : "'none'";
  const connectSrc = mode === "interactive" ? scopePrefix : "'none'";
  return [
    sandbox,
    "default-src 'none'",
    "base-uri 'none'",
    "object-src 'none'",
    `script-src ${scriptSrc}`,
    `style-src 'unsafe-inline' ${scopePrefix}`,
    `img-src ${scopePrefix} data: blob:`,
    `font-src ${scopePrefix} data:`,
    `media-src ${scopePrefix} blob:`,
    `connect-src ${connectSrc}`,
    "worker-src 'none'",
    "frame-src 'none'",
    "frame-ancestors 'self'",
    "form-action 'none'",
    "manifest-src 'none'",
  ].join("; ");
}

export class HtmlPreviews {
  private grants = new Map<string, HtmlPreviewGrant>();
  private pending = 0;

  constructor(
    private cwdOf: (workspaceId: string) => string | undefined,
    private projectOf: (projectId: string) => ProjectPaths | undefined,
    private notesOf: (workspaceId: string) => string | undefined,
    private workspacePath: (workspaceId: string, input: string) => string,
    private ttlMs = GRANT_TTL_MS,
  ) {}

  private revoke(capability: string): void {
    const grant = this.grants.get(capability);
    if (!grant) return;
    clearTimeout(grant.timer);
    this.grants.delete(capability);
  }

  handle(req: http.IncomingMessage, res: http.ServerResponse, pathname: string): void {
    if (isUnsafeHttpMethod(req.method) && !isSameOriginRequest(req))
      return json(res, 403, { error: "Expected a same-origin UI request" });
    if (req.method === "POST" && pathname === "/api/html-previews") {
      void this.create(req, res).catch((err: unknown) => {
        if (err instanceof HtmlPreviewError) return json(res, err.status, { error: err.message });
        json(res, 500, { error: "Could not create preview" });
      });
      return;
    }
    const match = /^\/api\/html-previews\/([a-f0-9]{32})$/.exec(pathname);
    if (req.method === "DELETE" && match) {
      for (const [capability, grant] of this.grants) {
        if (grant.id === match[1]) this.revoke(capability);
      }
      return json(res, 200, { revoked: true });
    }
    json(res, 404, { error: "Unknown preview route" });
  }

  private async create(req: http.IncomingMessage, res: http.ServerResponse) {
    const body = await readJson(req, res, 32 * 1024);
    if (!body) return;
    const {
      ws,
      project,
      path: input,
      mode,
      baseUrl,
      snapshotId,
    } = (body.value ?? {}) as Record<string, unknown>;
    const originBase = deriveOriginBase(req, baseUrl);
    if (!originBase) return json(res, 400, { error: "Invalid preview URL" });
    const previewMode = mode === "interactive" ? "interactive" : "static";
    // A mode switch rotates the URL, never the bytes the user approved or their expiry.
    if (snapshotId !== undefined) {
      for (const [cap, grant] of this.grants) {
        if (grant.id !== snapshotId || grant.expiresAt <= Date.now()) continue;
        this.revoke(cap);
        return this.issue(res, grant.snapshot, originBase, previewMode, grant.expiresAt, grant.id);
      }
      return json(res, 410, { error: "Preview expired." });
    }
    if (typeof input !== "string" || !input || input.length > 4096 || input.includes("\0"))
      return json(res, 400, { error: "Invalid file path" });

    let entry: string;
    let roots: string[];
    if (typeof project === "string") {
      const paths = this.projectOf(project);
      if (!paths) return json(res, 404, { error: "No such project" });
      const abs = resolveProjectPath(input, paths.root, paths.notesDir);
      if (!abs) return json(res, 403, { error: "Outside the project's repository and notes" });
      entry = abs;
      roots = paths.root ? [paths.root, paths.notesDir] : [paths.notesDir];
    } else if (typeof ws === "string") {
      const cwd = this.cwdOf(ws);
      if (!cwd) return json(res, 404, { error: "No such workspace" });
      const notes = this.notesOf(ws);
      entry = this.workspacePath(ws, input);
      roots = notes ? [cwd, notes] : [cwd];
    } else return json(res, 400, { error: "Missing workspace or project" });

    if (this.pending >= 4) return json(res, 429, { error: "Too many pending previews" });
    this.pending++;
    try {
      const snap = await buildHtmlPreviewSnapshot(entry, roots, typeof project === "string");
      if (res.destroyed) return;
      this.issue(
        res,
        snap,
        originBase,
        previewMode,
        Date.now() + this.ttlMs,
        crypto.randomBytes(16).toString("hex"),
      );
    } finally {
      this.pending--;
    }
  }

  private issue(
    res: http.ServerResponse,
    snap: HtmlPreviewSnapshot,
    originBase: string,
    previewMode: HtmlPreviewMode,
    expiresAt: number,
    id: string,
  ) {
    let bytes = snap.totalBytes;
    for (const { snapshot } of this.grants.values()) bytes += snapshot.totalBytes;
    for (const [key, grant] of this.grants) {
      if (this.grants.size < MAX_ACTIVE_GRANTS && bytes <= MAX_RETAINED_BYTES) break;
      bytes -= grant.snapshot.totalBytes;
      this.revoke(key);
    }
    const capability = crypto.randomBytes(32).toString("base64url");
    const prefix = `html-preview/${capability}/`;
    this.grants.set(capability, {
      id,
      expiresAt,
      timer: setTimeout(() => this.revoke(capability), Math.max(0, expiresAt - Date.now())).unref(),
      snapshot: snap,
      mode: previewMode,
      scopePrefix: originBase + prefix,
    });
    json(res, 200, {
      id,
      url: prefix + encodeURIComponent(snap.entryName),
      mode: previewMode,
      expiresAt,
      assetCount: snap.assets.size,
      truncated: snap.truncated,
      singleFile: snap.singleFile,
      hasScripts: snap.hasScripts,
      hasExternalRefs: snap.hasExternalRefs,
    });
  }

  serve(req: http.IncomingMessage, res: http.ServerResponse, rawPath: string): void {
    const fail = (status = 404) => {
      res.statusCode = status;
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      res.setHeader("Cache-Control", "private, no-store");
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.end(status === 405 ? "Method not allowed" : "Not found");
    };

    if (req.method !== "GET" && req.method !== "HEAD") return fail(405);
    const match = PREVIEW_ROUTE.exec(rawPath);
    if (!match) return fail();
    const [, capability, rawAssetPath] = match;
    const grant = this.grants.get(capability);
    const now = Date.now();
    if (!grant || grant.expiresAt <= now) return fail();

    const key = decodeAssetPath(rawAssetPath);
    if (!key) return fail(404);

    const asset = grant.snapshot.assets.get(key);
    if (!asset) return fail(404);

    grant.expiresAt = now + this.ttlMs;
    clearTimeout(grant.timer);
    grant.timer = setTimeout(() => this.revoke(capability), this.ttlMs).unref();

    res.statusCode = 200;
    res.setHeader("Content-Type", asset.contentType);
    let body = asset.body;
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");

    if (asset.ext === ".html" || asset.ext === ".htm") {
      res.setHeader("Permissions-Policy", PERMISSIONS_POLICY);
      const token = new URLSearchParams(req.url?.split("?")[1]).get("embed");
      const embed = key === grant.snapshot.entryName && token && /^[a-f0-9]{32}$/.test(token);
      const nonce = embed ? crypto.randomBytes(16).toString("hex") : undefined;
      if (nonce && token) {
        // No untrusted bytes before the parser-blocking script, even for malformed documents.
        const source = asset.body.toString("utf8").replace(/^\s*<!doctype\s+html\s*>/i, "");
        body = Buffer.from(`<!doctype html>${previewBridge(nonce, token, program)}${source}`);
      }
      res.setHeader(
        "Content-Security-Policy",
        buildDocumentCsp(grant.mode, grant.scopePrefix, nonce),
      );
    } else if (asset.ext === ".svg") {
      res.setHeader("Access-Control-Allow-Origin", "*");
      res.setHeader(
        "Content-Security-Policy",
        "sandbox; default-src 'none'; style-src 'unsafe-inline'",
      );
    } else {
      res.setHeader("Access-Control-Allow-Origin", "*");
    }

    res.setHeader("Content-Length", body.length);
    res.end(req.method === "HEAD" ? undefined : body);
  }
}
