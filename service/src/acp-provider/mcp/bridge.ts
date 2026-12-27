import type { Tool } from "@earendil-works/pi-ai";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
} from "@modelcontextprotocol/sdk/types.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { timingSafeEqual } from "node:crypto";
import { rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { Value } from "typebox/value";

import { PRIVATE_FILE_MODE } from "../../storage/layout";
import { AntigravityAcpError } from "../primitives/errors";
import {
  ACP_MCP_TIMEOUT_SECONDS,
  PACKAGE_VERSION,
  PERMISSION_TOOL_NAME,
} from "../primitives/constants";
import { canonicalJson } from "../primitives/json";
import { projectToolSchema, schemaIdentity } from "./schema";

const BODY_LIMIT = 1024 * 1024;
const DEFAULT_PROGRESS_KEEPALIVE_MS = 15_000;
// Leave time to return the result before agy's static MCP deadline.
export const BASH_TIMEOUT_CAP_SECONDS = ACP_MCP_TIMEOUT_SECONDS - 10;
// Pi's built-in bash takes seconds and rejects a timeout whose milliseconds exceed setTimeout's limit.
export const PI_BASH_MAX_TIMEOUT_SECONDS = 2_147_483_647 / 1000;
// Gemini on ACP occasionally terminates with STOP right after a prose preamble
// ending in a colon instead of switching into a functionCall. Keep this
// workaround in the ACP projection layer so shared questions.ts stays
// provider-agnostic.
const ASK_QUESTIONS_ACP_GUIDANCE =
  "Prefer calling this tool directly with no prose preamble (put brief context in `question`). If you must explain findings first, keep it concise and never end with a hanging colon—after a long report, plain-text numbered choices are safer than mixing long prose with this tool call.";

interface BridgeTool {
  mcpName: string;
  piName: string;
  description: string;
  inputSchema: Record<string, unknown>;
  originalSchema: Tool["parameters"];
}

export interface PiToolInvocation {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface PiMcpBridgeOptions {
  tools: readonly Tool[];
  onCall: (invocation: PiToolInvocation) => Promise<CallToolResult>;
  progressKeepaliveMs?: number;
  /** Whether Pi's own implementation backs this tool name. Only Pi's built-in bash gets the timeout cap. */
  isBuiltinTool?: (name: string) => boolean;
}

export interface ToolOmission {
  name: string;
  reason: string;
}

export function piToolFingerprint(tools: readonly Tool[]): string {
  const omissions: ToolOmission[] = [];
  const projected = projectTools(tools, omissions);
  return projectionFingerprint(projected, omissions, tools);
}

function projectionFingerprint(
  tools: BridgeTool[],
  omissions: ToolOmission[],
  declarations: readonly Tool[],
): string {
  return canonicalJson([
    declarations.map(({ name, description, constrainedSampling }) => [
      name,
      description,
      constrainedSampling,
    ]),
    // Do not walk schemas that the bounded projection rejected, including cyclic objects.
    tools.map((tool) => [
      tool.piName,
      tool.mcpName,
      schemaIdentity(tool.originalSchema),
      tool.inputSchema,
    ]),
    omissions,
  ]);
}

export function planToolProjection(tools: readonly Tool[]): ToolOmission[] {
  const omissions: ToolOmission[] = [];
  projectTools(tools, omissions);
  return omissions;
}

export class PiMcpBridge {
  readonly fingerprint: string;
  readonly omissions: ToolOmission[] = [];
  private readonly token = crypto.randomUUID().replaceAll("-", "");
  private readonly tools: BridgeTool[];
  private server: ReturnType<typeof createServer> | undefined;
  private url: string | undefined;

  constructor(private readonly options: PiMcpBridgeOptions) {
    this.tools = projectTools(options.tools, this.omissions);
    this.fingerprint = projectionFingerprint(this.tools, this.omissions, options.tools);
  }

  get empty(): boolean {
    return this.tools.length === 0;
  }

  async start() {
    if (this.empty) return undefined;
    if (this.server && this.url) return this.descriptor();
    this.server = createServer((request, response) => {
      void this.handle(request, response).catch(() => {
        if (!response.headersSent) response.writeHead(500, { "content-type": "application/json" });
        response.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: null,
            error: { code: -32603, message: "MCP bridge error" },
          }),
        );
      });
    });
    this.server.maxConnections = 64;
    await new Promise<void>((resolve, reject) => {
      this.server?.once("error", reject);
      this.server?.listen(0, "127.0.0.1", resolve);
    });
    const address = this.server.address();
    if (!address || typeof address === "string")
      throw new AntigravityAcpError("spawn", "MCP bridge failed to bind");
    // The bridge lives in the Pi child, outside the main server's listener registry.
    // Publish only its port and owner PID, never the MCP credentials.
    const prefix = process.env.YAAT_MCP_LISTENER_PREFIX;
    if (prefix) {
      const marker = prefix + address.port;
      try {
        writeFileSync(marker, String(process.pid), { mode: PRIVATE_FILE_MODE });
      } catch (error) {
        await this.close();
        throw error;
      }
      this.server.once("close", () => rmSync(marker, { force: true }));
    }
    this.url = `http://127.0.0.1:${address.port}/mcp`;
    return this.descriptor();
  }

  async close(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    this.url = undefined;
    if (!server) return;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
  }

  private descriptor() {
    if (!this.url) throw new AntigravityAcpError("spawn", "MCP bridge is not listening");
    return {
      YAAT_MCP_BRIDGE_URL: this.url,
      YAAT_MCP_BRIDGE_TOKEN: this.token,
    };
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (request.url !== "/mcp" || request.method !== "POST") {
      response.writeHead(405).end();
      return;
    }
    if (!validBearerToken(request.headers.authorization, this.token)) {
      response.writeHead(401).end();
      return;
    }
    const body = await readJson(request);
    const protocol = new Server(
      { name: "pi-antigravity-acp-tools", version: PACKAGE_VERSION },
      { capabilities: { tools: {} } },
    );
    protocol.setRequestHandler(ListToolsRequestSchema, () => ({
      tools: this.tools.map((tool) => ({
        name: tool.mcpName,
        description: tool.description,
        inputSchema: tool.inputSchema as {
          type: "object";
          properties?: Record<string, object>;
        },
      })),
    }));
    protocol.setRequestHandler(CallToolRequestSchema, async (call, extra) => {
      const tool = this.tools.find((candidate) => candidate.mcpName === call.params.name);
      if (!tool) return toolError("Unknown or inactive Pi tool");
      const args: Record<string, unknown> = call.params.arguments ?? {};
      try {
        if (!Value.Check(tool.originalSchema, args)) {
          return toolError("Arguments failed the original Pi tool schema");
        }
      } catch {
        return toolError("The original Pi tool schema could not validate these arguments");
      }
      const progressToken = extra._meta?.progressToken;
      let keepalive: ReturnType<typeof setInterval> | undefined;
      const stopKeepalive = () => {
        if (!keepalive) return;
        clearInterval(keepalive);
        keepalive = undefined;
      };
      if (typeof progressToken === "string" || typeof progressToken === "number") {
        // Count wait intervals, not a percentage of tool completion. MCP requires
        // strictly increasing progress even when the total is unknown.
        let progress = 0;
        const sendProgress = () => {
          if (extra.signal.aborted) {
            stopKeepalive();
            return;
          }
          void extra
            .sendNotification({
              method: "notifications/progress",
              params: {
                progressToken,
                progress: progress++,
                message: "Waiting for Pi tool execution",
              },
            })
            .catch(() => undefined);
        };
        sendProgress();
        const intervalMs = Math.max(
          10,
          this.options.progressKeepaliveMs ?? DEFAULT_PROGRESS_KEEPALIVE_MS,
        );
        keepalive = setInterval(sendProgress, intervalMs);
        keepalive.unref?.();
        extra.signal.addEventListener("abort", stopKeepalive, { once: true });
      }
      try {
        // Values Pi's bash rejects pass through unchanged, so Pi still rejects them.
        const requested = tool.piName === "bash" ? args.timeout : undefined;
        if (
          typeof requested !== "number" ||
          requested <= BASH_TIMEOUT_CAP_SECONDS ||
          requested > PI_BASH_MAX_TIMEOUT_SECONDS ||
          this.options.isBuiltinTool?.("bash") !== true
        ) {
          return await this.options.onCall({
            id: crypto.randomUUID(),
            name: tool.piName,
            arguments: args,
          });
        }
        const result = await this.options.onCall({
          id: crypto.randomUUID(),
          name: tool.piName,
          arguments: { ...args, timeout: BASH_TIMEOUT_CAP_SECONDS },
        });
        const note = `Bridge note: timeout ${requested} s lowered to ${BASH_TIMEOUT_CAP_SECONDS} s, because Antigravity ends a tool call after ${ACP_MCP_TIMEOUT_SECONDS} s. Run longer work in the background with a log file and read it back.`;
        return { ...result, content: [{ type: "text", text: note }, ...result.content] };
      } finally {
        extra.signal.removeEventListener("abort", stopKeepalive);
        stopKeepalive();
      }
    });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    try {
      await protocol.connect(transport);
      await transport.handleRequest(request, response, body);
    } finally {
      await transport.close();
      await protocol.close();
    }
  }
}

function projectTools(tools: readonly Tool[], omissions: ToolOmission[]): BridgeTool[] {
  const output: BridgeTool[] = [];
  const names = new Set<string>();
  for (const tool of tools) {
    if (tool.name === PERMISSION_TOOL_NAME) continue;
    const mcpName = `pi_${tool.name}`.replace(/[^a-zA-Z0-9_-]/gu, "_").slice(0, 64);
    if (!mcpName || names.has(mcpName)) {
      omissions.push({ name: tool.name, reason: "duplicate or invalid projected name" });
      continue;
    }
    const projected = projectToolSchema(tool.parameters);
    if ("reason" in projected) {
      omissions.push({ name: tool.name, reason: `schema omitted (${projected.reason})` });
      continue;
    }
    const inputSchema = projected.schema;
    names.add(mcpName);
    output.push({
      mcpName,
      piName: tool.name,
      description: projectDescription(tool.name, tool.description),
      inputSchema,
      originalSchema: tool.parameters,
    });
  }
  return output;
}

function projectDescription(piName: string, description: string): string {
  if (piName !== "ask_questions") return description;
  const trimmed = description.trimEnd();
  return trimmed ? `${trimmed} ${ASK_QUESTIONS_ACP_GUIDANCE}` : ASK_QUESTIONS_ACP_GUIDANCE;
}

async function readJson(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    size += bytes.length;
    if (size > BODY_LIMIT)
      throw new AntigravityAcpError("invalid_input", "MCP request body is too large");
    chunks.push(bytes);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
}

function validBearerToken(header: string | undefined, token: string): boolean {
  const actual = Buffer.from(header ?? "");
  const expected = Buffer.from(`Bearer ${token}`);
  return actual.byteLength === expected.byteLength && timingSafeEqual(actual, expected);
}

function toolError(text: string): CallToolResult {
  return { content: [{ type: "text", text }], isError: true };
}
