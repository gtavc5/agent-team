import type { IncomingMessage, ServerResponse } from "node:http";

export type BodyOverflowPolicy = "destroy" | "drain";

/** Read at most limit bytes, applying the route's connection and response overflow policy. */
export function readBody(
  req: IncomingMessage,
  res: ServerResponse,
  limit: number,
  policy: BodyOverflowPolicy,
): Promise<Buffer | undefined> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const finish = (body?: Buffer) => {
      if (settled) return;
      settled = true;
      resolve(body);
    };
    req.on("data", (chunk: Buffer) => {
      if (settled) return;
      size += chunk.length;
      if (size <= limit) {
        chunks.push(chunk);
        return;
      }
      chunks.length = 0;
      if (policy === "drain") {
        finish();
        req.resume();
        if (!res.writableEnded) json(res, 413, { error: "Too large" });
      } else {
        res.statusCode = 413;
        res.end();
        finish();
        req.destroy();
      }
    });
    req.once("end", () => {
      if (!settled) finish(Buffer.concat(chunks));
    });
    req.once("error", () => {
      if (!res.writableEnded) res.destroy();
      finish();
    });
  });
}

const UNSAFE_HTTP_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

export function isUnsafeHttpMethod(method: string | undefined): boolean {
  return method !== undefined && UNSAFE_HTTP_METHODS.has(method.toUpperCase());
}

/** Reject cross-site/opaque browser provenance while allowing direct/proxied same-origin and non-browser requests. */
export function isSameOriginRequest(req: IncomingMessage): boolean {
  const { origin, host, "sec-fetch-site": site } = req.headers;
  if (site !== undefined && site !== "same-origin") return false;
  if (origin === undefined) return true;
  if (typeof origin !== "string") return false;
  try {
    const parsed = new URL(origin);
    if (parsed.origin !== origin || (parsed.protocol !== "http:" && parsed.protocol !== "https:"))
      return false;
    // Browser-controlled Fetch Metadata also works behind a TLS-terminating proxy
    // that rewrites Host. Otherwise compare against direct Host or X-Forwarded-Host.
    if (site === "same-origin") return true;
    const forwarded = req.headers["x-forwarded-host"];
    const forwardedHost = (Array.isArray(forwarded) ? forwarded[0] : forwarded)
      ?.split(",", 1)[0]
      ?.trim();
    return [host, forwardedHost].some((candidate) => {
      if (!candidate) return false;
      try {
        return new URL(`${parsed.protocol}//${candidate}`).host === parsed.host;
      } catch {
        return false;
      }
    });
  } catch {
    return false;
  }
}

/** Require JSON media type, enforce byte limits, and parse the body. */
export async function readJson(
  req: IncomingMessage,
  res: ServerResponse,
  limit: number,
  { invalidJsonError = "Invalid JSON" }: { invalidJsonError?: string } = {},
): Promise<{ value: unknown } | undefined> {
  if (req.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") {
    req.resume();
    json(res, 415, { error: "Send JSON" });
    return;
  }
  if (Number(req.headers["content-length"]) > limit) {
    req.resume();
    json(res, 413, { error: "Too large" });
    return;
  }
  const body = await readBody(req, res, limit, "drain");
  if (body === undefined || res.writableEnded) return;
  try {
    return { value: JSON.parse(body.toString("utf8")) as unknown };
  } catch {
    json(res, 400, { error: invalidJsonError });
  }
}

export function json(res: ServerResponse, status: number, body: unknown = null) {
  if (res.destroyed) return;
  res
    .writeHead(status, {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    })
    .end(JSON.stringify(body));
}
