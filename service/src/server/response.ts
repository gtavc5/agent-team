import type { IncomingMessage, ServerResponse } from "node:http";

/** Enforce the byte limit before parsing or dispatching either local JSON protocol. */
export async function readJson(
  req: IncomingMessage,
  res: ServerResponse,
  limit: number,
): Promise<{ value: unknown } | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    if ((size += chunk.length) > limit) {
      json(res, 413, { error: "Too large" });
      return;
    }
    chunks.push(chunk);
  }
  try {
    return { value: JSON.parse(Buffer.concat(chunks).toString()) as unknown };
  } catch {
    json(res, 400, { error: "Invalid JSON" });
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
