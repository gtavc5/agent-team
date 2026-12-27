import * as crypto from "node:crypto";
import type * as http from "node:http";
import { json, readJson } from "./http/response";
import { resolveProviderApiKey } from "./provider-credentials";
import { MMSP_BASE_URL_HEADER, resolveMmspProviderConfig } from "./settings-service";

export interface MmspContentItem {
  type: string;
  text?: string;
  image_url?: string;
  thinking?: string;
  fidelity?: Record<string, unknown>;
  tool_call_id?: string;
  name?: string;
  arguments?: unknown;
}

export interface MmspMessage {
  role: "user" | "assistant";
  created_at: number;
  content_items: MmspContentItem[];
}

export interface MmspToolDeclaration {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface MmspConfig {
  system_prompt?: string;
  max_tokens?: number;
  temperature?: number;
  thinking_level?: "none" | "low" | "medium" | "high" | "xhigh" | "max";
  tools?: MmspToolDeclaration[];
}

export interface MmspStreamRequest {
  model: string;
  messages: MmspMessage[];
  config: MmspConfig;
}

function extractTextFromOpenAiContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const item of content) {
    if (item && typeof item === "object" && (item as { type?: unknown }).type === "text") {
      const text = (item as { text?: unknown }).text;
      if (typeof text === "string") parts.push(text);
    }
  }
  return parts.join("\n");
}

function normalizeThinkingLevel(
  raw: unknown,
): "none" | "low" | "medium" | "high" | "xhigh" | "max" | undefined {
  if (raw === false || raw === "off" || raw === "none" || raw === "disabled") return "none";
  if (raw === "minimal" || raw === "low") return "low";
  if (raw === "medium") return "medium";
  if (raw === "high") return "high";
  if (raw === "xhigh") return "xhigh";
  if (raw === "max") return "max";
  if (raw && typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    if (obj.type === "disabled" || obj.enabled === false) return "none";
    if (typeof obj.effort === "string") return normalizeThinkingLevel(obj.effort);
  }
  return undefined;
}

function parseToolCallArguments(rawArgs: unknown): Record<string, unknown> {
  if (rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)) {
    return rawArgs as Record<string, unknown>;
  }
  if (typeof rawArgs === "string") {
    const trimmed = rawArgs.trim();
    if (!trimmed) return {};
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
      return { value: parsed };
    } catch {
      return { _raw: rawArgs };
    }
  }
  return {};
}

export function convertOpenAiToMmspRequest(body: Record<string, unknown>): MmspStreamRequest {
  const model = typeof body.model === "string" ? body.model.trim() : "";
  const rawMessages: unknown[] = Array.isArray(body.messages) ? body.messages : [];
  const systemPrompts: string[] = [];
  const messages: MmspMessage[] = [];
  const baseTimestamp = Date.now();

  for (let i = 0; i < rawMessages.length; i++) {
    const rawMsg = rawMessages[i];
    if (!rawMsg || typeof rawMsg !== "object" || Array.isArray(rawMsg)) continue;
    const msg = rawMsg as Record<string, unknown>;
    const role = typeof msg.role === "string" ? msg.role : "";
    const createdAt = baseTimestamp + i;

    if (role === "system" || role === "developer") {
      const text = extractTextFromOpenAiContent(msg.content).trim();
      if (text) systemPrompts.push(text);
      continue;
    }

    if (role === "user") {
      const contentItems: MmspContentItem[] = [];
      if (typeof msg.content === "string") {
        if (msg.content.length > 0) {
          contentItems.push({ type: "text.done", text: msg.content });
        }
      } else if (Array.isArray(msg.content)) {
        for (const rawPart of msg.content) {
          if (!rawPart || typeof rawPart !== "object") continue;
          const part = rawPart as Record<string, unknown>;
          if (part.type === "text" && typeof part.text === "string" && part.text.length > 0) {
            contentItems.push({ type: "text.done", text: part.text });
          } else if (part.type === "image_url") {
            const imgField = part.image_url;
            const url =
              typeof imgField === "string"
                ? imgField
                : imgField && typeof imgField === "object"
                  ? (imgField as { url?: unknown }).url
                  : undefined;
            if (typeof url === "string" && url.length > 0) {
              contentItems.push({ type: "image_url.done", image_url: url });
            }
          }
        }
      }
      if (contentItems.length > 0) {
        messages.push({
          role: "user",
          created_at: createdAt,
          content_items: contentItems,
        });
      }
      continue;
    }

    if (role === "tool") {
      const toolCallId = typeof msg.tool_call_id === "string" ? msg.tool_call_id : "";
      const text = extractTextFromOpenAiContent(msg.content);
      const item: MmspContentItem = {
        type: "tool_result.done",
        tool_call_id: toolCallId,
        text,
      };
      const prev = messages[messages.length - 1];
      if (
        prev &&
        prev.role === "user" &&
        prev.content_items.length > 0 &&
        prev.content_items.every((ci) => ci.type === "tool_result.done")
      ) {
        prev.content_items.push(item);
      } else {
        messages.push({
          role: "user",
          created_at: createdAt,
          content_items: [item],
        });
      }
      continue;
    }

    if (role === "assistant") {
      const contentItems: MmspContentItem[] = [];
      const thinkingText =
        typeof msg.reasoning_content === "string"
          ? msg.reasoning_content
          : typeof msg.reasoning === "string"
            ? msg.reasoning
            : typeof msg.reasoning_text === "string"
              ? msg.reasoning_text
              : "";
      let fidelity: Record<string, unknown> | undefined;
      if (typeof msg.reasoning_opaque === "string" && msg.reasoning_opaque.startsWith("{")) {
        try {
          const parsed = JSON.parse(msg.reasoning_opaque) as unknown;
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            fidelity = parsed as Record<string, unknown>;
          }
        } catch {
          // Ignore malformed opaque payload
        }
      }
      if (thinkingText.length > 0 || fidelity) {
        contentItems.push({
          type: "thinking.done",
          thinking: thinkingText,
          ...(fidelity ? { fidelity } : {}),
        });
      }

      const textContent = extractTextFromOpenAiContent(msg.content);
      if (textContent.length > 0) {
        contentItems.push({
          type: "text.done",
          text: textContent,
        });
      }

      if (Array.isArray(msg.tool_calls)) {
        for (const rawTc of msg.tool_calls) {
          if (!rawTc || typeof rawTc !== "object") continue;
          const tc = rawTc as Record<string, unknown>;
          const toolCallId = typeof tc.id === "string" ? tc.id : "";
          const fn =
            tc.function && typeof tc.function === "object"
              ? (tc.function as Record<string, unknown>)
              : undefined;
          const custom =
            tc.custom && typeof tc.custom === "object"
              ? (tc.custom as Record<string, unknown>)
              : undefined;
          const name =
            typeof fn?.name === "string"
              ? fn.name
              : typeof custom?.name === "string"
                ? custom.name
                : "";
          const rawArgs = fn?.arguments ?? custom?.input ?? "{}";
          contentItems.push({
            type: "tool_call.done",
            tool_call_id: toolCallId,
            name,
            arguments: parseToolCallArguments(rawArgs),
          });
        }
      }

      if (contentItems.length > 0) {
        messages.push({
          role: "assistant",
          created_at: createdAt,
          content_items: contentItems,
        });
      }
    }
  }

  const config: MmspConfig = {};
  if (systemPrompts.length > 0) {
    config.system_prompt = systemPrompts.join("\n\n");
  }
  const rawMaxTokens = body.max_completion_tokens ?? body.max_tokens;
  if (typeof rawMaxTokens === "number" && Number.isFinite(rawMaxTokens) && rawMaxTokens > 0) {
    config.max_tokens = Math.round(rawMaxTokens);
  }
  if (typeof body.temperature === "number" && Number.isFinite(body.temperature)) {
    config.temperature = body.temperature;
  }
  const thinkingLevel = normalizeThinkingLevel(
    body.reasoning_effort ?? body.reasoning ?? body.thinking,
  );
  if (thinkingLevel) {
    config.thinking_level = thinkingLevel;
  }

  if (Array.isArray(body.tools) && body.tools.length > 0) {
    const tools: MmspToolDeclaration[] = [];
    for (const rawTool of body.tools) {
      if (!rawTool || typeof rawTool !== "object") continue;
      const t = rawTool as Record<string, unknown>;
      const fn =
        t.function && typeof t.function === "object" ? (t.function as Record<string, unknown>) : t;
      const name = typeof fn.name === "string" ? fn.name.trim() : "";
      if (!name) continue;
      const description = typeof fn.description === "string" ? fn.description : "";
      const parameters =
        fn.parameters && typeof fn.parameters === "object" && !Array.isArray(fn.parameters)
          ? (fn.parameters as Record<string, unknown>)
          : { type: "object", properties: {} };
      tools.push({ name, description, parameters });
    }
    if (tools.length > 0) {
      config.tools = tools;
    }
  }

  return {
    model,
    messages,
    config,
  };
}

export function isLoopbackAddress(address: string | undefined): boolean {
  if (!address) return false;
  return (
    address === "127.0.0.1" ||
    address === "::1" ||
    address === "::ffff:127.0.0.1" ||
    address.startsWith("127.")
  );
}

function extractBearerToken(authHeader: string | string[] | undefined): string {
  const raw = Array.isArray(authHeader) ? authHeader[0] : authHeader;
  if (typeof raw !== "string") return "";
  const match = /^Bearer\s+(.+)$/i.exec(raw.trim());
  return match ? match[1].trim() : "";
}

// A configured credential that cannot be resolved must fail closed, not 500.
function safeResolveApiKey(raw: string): string {
  try {
    return resolveProviderApiKey(raw);
  } catch {
    return "";
  }
}

export async function handleMmspBridgeRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  providerId: string,
  subpath: string,
  baseDir: string,
  isBrowserAuthenticated: boolean,
): Promise<void> {
  const decodedId = decodeURIComponent(providerId);
  const configured = resolveMmspProviderConfig(decodedId, baseDir);
  const configuredKey = configured?.apiKey ? safeResolveApiKey(configured.apiKey) : "";
  const bearerKey = extractBearerToken(req.headers.authorization);
  const loopback = isLoopbackAddress(req.socket?.remoteAddress);
  const validToken = Boolean(configuredKey) && Boolean(bearerKey) && configuredKey === bearerKey;

  if (!loopback && !isBrowserAuthenticated && !validToken) {
    json(res, 401, { error: { message: "Authentication required", type: "auth_error" } });
    return;
  }

  const headerUrlRaw = req.headers[MMSP_BASE_URL_HEADER];
  const headerUrl = typeof headerUrlRaw === "string" ? headerUrlRaw.trim().replace(/\/+$/, "") : "";
  const upstreamBaseUrl = configured?.upstreamBaseUrl || (loopback ? headerUrl : "");
  if (!upstreamBaseUrl) {
    json(res, 404, {
      error: {
        message: `MMSP provider "${decodedId}" is not configured or missing Base URL`,
        type: "not_found_error",
      },
    });
    return;
  }

  const effectiveApiKey = configuredKey || (bearerKey && bearerKey !== "unused" ? bearerKey : "");

  if (subpath === "models" && req.method === "GET") {
    try {
      const upstreamRes = await fetch(`${upstreamBaseUrl}/models`, {
        method: "GET",
        headers: {
          Accept: "application/json",
          ...(effectiveApiKey ? { Authorization: `Bearer ${effectiveApiKey}` } : {}),
        },
        signal: AbortSignal.timeout(15_000),
      });
      const text = await upstreamRes.text();
      res.writeHead(upstreamRes.status, {
        "Content-Type":
          upstreamRes.headers.get("content-type") ?? "application/json; charset=utf-8",
        "Cache-Control": "no-store",
      });
      res.end(text);
    } catch (err) {
      json(res, 502, {
        error: {
          message: err instanceof Error ? err.message : "Failed to reach MMSP /models",
          type: "upstream_error",
        },
      });
    }
    return;
  }

  if (subpath === "chat/completions" && req.method === "POST") {
    const payload = await readJson(req, res, 32 * 1024 * 1024);
    if (!payload) return;
    if (!payload.value || typeof payload.value !== "object" || Array.isArray(payload.value)) {
      json(res, 400, {
        error: { message: "Request body must be a JSON object", type: "invalid_request_error" },
      });
      return;
    }

    const openAiBody = payload.value as Record<string, unknown>;
    const wantStream = openAiBody.stream !== false;
    const mmspRequest = convertOpenAiToMmspRequest(openAiBody);

    const abortController = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) abortController.abort();
    };
    req.on("close", onClose);
    res.on("close", onClose);

    try {
      const upstreamRes = await fetch(`${upstreamBaseUrl}/stream`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "text/event-stream",
          ...(effectiveApiKey ? { Authorization: `Bearer ${effectiveApiKey}` } : {}),
        },
        body: JSON.stringify(mmspRequest),
        signal: abortController.signal,
      });

      if (!upstreamRes.ok) {
        const errText = await upstreamRes.text();
        let parsedErr: unknown;
        try {
          parsedErr = JSON.parse(errText) as unknown;
        } catch {
          parsedErr = undefined;
        }
        if (parsedErr && typeof parsedErr === "object" && "error" in parsedErr) {
          const errField = parsedErr.error;
          json(res, upstreamRes.status, {
            error:
              typeof errField === "string"
                ? { message: errField, type: "upstream_error", code: upstreamRes.status }
                : errField,
          });
        } else {
          json(res, upstreamRes.status, {
            error: {
              message:
                errText.trim() ||
                `MMSP upstream HTTP ${upstreamRes.status} ${upstreamRes.statusText}`,
              type: "upstream_error",
              code: upstreamRes.status,
            },
          });
        }
        return;
      }

      if (!upstreamRes.body) {
        json(res, 502, {
          error: { message: "Empty response stream from MMSP upstream", type: "upstream_error" },
        });
        return;
      }

      const completionId = `chatcmpl-${crypto.randomUUID()}`;
      const created = Math.floor(Date.now() / 1000);
      const modelId = mmspRequest.model;

      if (wantStream) {
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
        });
      }

      const writeChunk = (
        delta: Record<string, unknown>,
        finishReason: string | null = null,
        usage?: Record<string, unknown>,
      ) => {
        if (!wantStream || res.writableEnded) return;
        const chunk: Record<string, unknown> = {
          id: completionId,
          object: "chat.completion.chunk",
          created,
          model: modelId,
          choices: [
            {
              index: 0,
              delta,
              finish_reason: finishReason,
            },
          ],
          ...(usage ? { usage } : {}),
        };
        res.write(`data: ${JSON.stringify(chunk)}\n\n`);
      };

      let emittedRole = false;
      let emittedTextLength = 0;
      let emittedThinkingLength = 0;
      let currentToolCallIndex = -1;
      let currentToolCallId = "";
      let currentToolCallName = "";
      let sentStop = false;

      // Also accumulate for non-streaming callers (stream: false)
      let fullText = "";
      let fullThinking = "";
      const fullToolCalls: Array<{
        id: string;
        type: "function";
        function: { name: string; arguments: string };
      }> = [];
      let finalFinishReason = "stop";
      let finalUsage: Record<string, unknown> | undefined;

      const emitRoleIfNeeded = (): Record<string, unknown> => {
        if (emittedRole) return {};
        emittedRole = true;
        return { role: "assistant" };
      };

      const processContentItem = (item: Record<string, unknown>, isStopEvent: boolean) => {
        const itemType = typeof item.type === "string" ? item.type : "";
        if (itemType === "thinking.delta" || (isStopEvent && itemType === "thinking.done")) {
          const thinking = typeof item.thinking === "string" ? item.thinking : "";
          const fidelity =
            item.fidelity && typeof item.fidelity === "object" && !Array.isArray(item.fidelity)
              ? (item.fidelity as Record<string, unknown>)
              : undefined;
          const delta: Record<string, unknown> = {};
          if (thinking && (!isStopEvent || emittedThinkingLength === 0)) {
            emittedThinkingLength += thinking.length;
            fullThinking += thinking;
            Object.assign(delta, emitRoleIfNeeded(), { reasoning_content: thinking });
          }
          if (fidelity && Object.keys(fidelity).length > 0) {
            Object.assign(delta, emitRoleIfNeeded(), {
              reasoning_opaque: JSON.stringify(fidelity),
            });
          }
          if (Object.keys(delta).length > 0) {
            writeChunk(delta, null);
          }
          return;
        }

        if (itemType === "text.delta" || (isStopEvent && itemType === "text.done")) {
          const text = typeof item.text === "string" ? item.text : "";
          if (text && (!isStopEvent || emittedTextLength === 0)) {
            emittedTextLength += text.length;
            fullText += text;
            writeChunk({ ...emitRoleIfNeeded(), content: text }, null);
          }
          return;
        }

        if (itemType === "tool_call.delta" || (isStopEvent && itemType === "tool_call.done")) {
          if (isStopEvent && currentToolCallIndex >= 0) {
            return;
          }
          const tcId = typeof item.tool_call_id === "string" ? item.tool_call_id : "";
          const tcName = typeof item.name === "string" ? item.name : "";
          const rawArgs = item.arguments;
          const argsStr =
            typeof rawArgs === "string"
              ? rawArgs
              : rawArgs && typeof rawArgs === "object"
                ? JSON.stringify(rawArgs)
                : "";

          const isNewToolCall =
            currentToolCallIndex < 0 ||
            (Boolean(tcId) && tcId !== currentToolCallId) ||
            (!tcId &&
              Boolean(tcName) &&
              Boolean(currentToolCallName) &&
              tcName !== currentToolCallName);

          if (isNewToolCall) {
            currentToolCallIndex += 1;
            currentToolCallId = tcId || `call_${currentToolCallIndex}`;
            currentToolCallName = tcName;
            fullToolCalls.push({
              id: currentToolCallId,
              type: "function",
              function: { name: tcName, arguments: argsStr },
            });
          } else {
            if (tcId && !currentToolCallId) currentToolCallId = tcId;
            if (tcName && !currentToolCallName) currentToolCallName = tcName;
            const current = fullToolCalls[currentToolCallIndex];
            if (current) {
              if (tcName && !current.function.name) current.function.name = tcName;
              current.function.arguments += argsStr;
            }
          }

          writeChunk(
            {
              ...emitRoleIfNeeded(),
              tool_calls: [
                {
                  index: currentToolCallIndex,
                  ...(isNewToolCall || tcId ? { id: currentToolCallId, type: "function" } : {}),
                  function: {
                    ...(isNewToolCall || tcName ? { name: tcName } : {}),
                    arguments: argsStr,
                  },
                },
              ],
            },
            null,
          );
        }
      };

      const processSseLine = (line: string) => {
        const trimmed = line.trim();
        if (!trimmed.startsWith("data:")) return;
        const dataStr = trimmed.slice(5).trim();
        if (!dataStr || dataStr === "[DONE]") return;
        let wire: Record<string, unknown>;
        try {
          wire = JSON.parse(dataStr) as Record<string, unknown>;
        } catch {
          return;
        }
        if (!wire || typeof wire !== "object") return;

        if ("error" in wire && wire.error) {
          const rawErr = wire.error;
          const message =
            typeof rawErr === "string"
              ? rawErr
              : rawErr &&
                  typeof rawErr === "object" &&
                  typeof (rawErr as { message?: unknown }).message === "string"
                ? (rawErr as { message: string }).message
                : JSON.stringify(rawErr);
          if (wantStream && !res.writableEnded) {
            res.write(
              `data: ${JSON.stringify({ error: { message, type: "upstream_error" } })}\n\n`,
            );
          }
          sentStop = true;
          return;
        }

        const eventType = typeof wire.event_type === "string" ? wire.event_type : "";
        const contentItems = Array.isArray(wire.content_items) ? wire.content_items : [];
        const isStopEvent = eventType === "stop";

        for (const rawItem of contentItems) {
          if (rawItem && typeof rawItem === "object") {
            processContentItem(rawItem as Record<string, unknown>, isStopEvent);
          }
        }

        if (isStopEvent) {
          const rawFinish = typeof wire.finish_reason === "string" ? wire.finish_reason : "stop";
          finalFinishReason =
            rawFinish === "tool_call" || rawFinish === "tool_calls" || currentToolCallIndex >= 0
              ? "tool_calls"
              : rawFinish === "length"
                ? "length"
                : "stop";

          const usageMeta =
            wire.usage_metadata && typeof wire.usage_metadata === "object"
              ? (wire.usage_metadata as Record<string, unknown>)
              : undefined;
          if (usageMeta) {
            const prompt = Number(usageMeta.prompt_tokens ?? 0) || 0;
            const cached = Number(usageMeta.cached_tokens ?? 0) || 0;
            const thoughts = Number(usageMeta.thoughts_tokens ?? 0) || 0;
            const response = Number(usageMeta.response_tokens ?? 0) || 0;
            finalUsage = {
              prompt_tokens: prompt + cached,
              completion_tokens: response + thoughts,
              total_tokens: prompt + cached + response + thoughts,
              prompt_tokens_details: { cached_tokens: cached },
              completion_tokens_details: { reasoning_tokens: thoughts },
            };
          }

          writeChunk({}, finalFinishReason, finalUsage);
          if (wantStream && !res.writableEnded) {
            res.write("data: [DONE]\n\n");
          }
          sentStop = true;
        }
      };

      const reader = upstreamRes.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let newlineIdx = buffer.indexOf("\n");
        while (newlineIdx !== -1) {
          const line = buffer.slice(0, newlineIdx);
          buffer = buffer.slice(newlineIdx + 1);
          processSseLine(line);
          newlineIdx = buffer.indexOf("\n");
        }
      }
      buffer += decoder.decode();
      if (buffer.trim()) {
        for (const line of buffer.split("\n")) {
          processSseLine(line);
        }
      }

      if (!sentStop) {
        finalFinishReason = currentToolCallIndex >= 0 ? "tool_calls" : "stop";
        writeChunk({}, finalFinishReason, finalUsage);
        if (wantStream && !res.writableEnded) {
          res.write("data: [DONE]\n\n");
        }
      }

      if (wantStream) {
        if (!res.writableEnded) res.end();
      } else {
        const messageObj: Record<string, unknown> = {
          role: "assistant",
          content: fullText || null,
          ...(fullThinking ? { reasoning_content: fullThinking } : {}),
          ...(fullToolCalls.length > 0 ? { tool_calls: fullToolCalls } : {}),
        };
        json(res, 200, {
          id: completionId,
          object: "chat.completion",
          created,
          model: modelId,
          choices: [
            {
              index: 0,
              message: messageObj,
              finish_reason: finalFinishReason,
            },
          ],
          ...(finalUsage ? { usage: finalUsage } : {}),
        });
      }
    } catch (err) {
      if (abortController.signal.aborted) {
        if (!res.writableEnded) res.end();
        return;
      }
      const message = err instanceof Error ? err.message : "MMSP bridge request failed";
      if (!res.headersSent) {
        json(res, 502, { error: { message, type: "upstream_error" } });
      } else if (!res.writableEnded) {
        res.write(`data: ${JSON.stringify({ error: { message, type: "upstream_error" } })}\n\n`);
        res.end();
      }
    } finally {
      req.off("close", onClose);
      res.off("close", onClose);
    }
    return;
  }

  json(res, 405, { error: { message: "Method not allowed", type: "invalid_request_error" } });
}
