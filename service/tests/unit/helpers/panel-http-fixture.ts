import { expect } from "vitest";

export function panelSessionRequests(baseUrl: string, key: string, token: string) {
  const sessionUrl = `${baseUrl}/v1/sessions/${encodeURIComponent(key)}`;
  const get = (endpoint: string, bearer = token) =>
    fetch(`${sessionUrl}/${endpoint}`, { headers: { authorization: `Bearer ${bearer}` } });
  const post = (
    endpoint: string,
    body: unknown,
    { bearer = token, signal }: { bearer?: string; signal?: AbortSignal } = {},
  ) =>
    fetch(`${sessionUrl}/${endpoint}`, {
      method: "POST",
      headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
      body: JSON.stringify(body),
      ...(signal && { signal }),
    });
  const reply = (message: Record<string, unknown>, result: unknown) =>
    post("control-reply", { controlId: message.controlId, result });
  return { get, post, reply };
}

export async function openControl(
  baseUrl: string,
  key: string,
  token: string,
  onMessage: (message: Record<string, unknown>) => void,
): Promise<() => void> {
  const abort = new AbortController();
  const response = await fetch(`${baseUrl}/v1/sessions/${encodeURIComponent(key)}/control`, {
    headers: { authorization: `Bearer ${token}`, accept: "text/event-stream" },
    signal: abort.signal,
  });
  expect(response.status).toBe(200);
  const reader = (response.body as ReadableStream<Uint8Array>).getReader();
  void (async () => {
    const decoder = new TextDecoder();
    let buffered = "";
    let data: string[] = [];
    try {
      while (true) {
        const next = await reader.read();
        if (next.done) break;
        buffered += decoder.decode(next.value, { stream: true });
        const lines = buffered.split("\n");
        buffered = lines.pop() ?? "";
        for (const line of lines) {
          if (line === "" || line === "\r") {
            if (data.length > 0) onMessage(JSON.parse(data.join("\n")) as Record<string, unknown>);
            data = [];
          } else if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
        }
      }
    } catch {
      // Abort is the normal test cleanup path.
    }
  })();
  return () => abort.abort();
}
