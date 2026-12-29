import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { CallToolResultSchema, type Tool } from "@modelcontextprotocol/sdk/types.js";
import { build } from "esbuild";
import { createServer, type RequestListener } from "node:http";
import { Type } from "typebox";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { PiMcpBridge, piToolFingerprint } from "../../src/acp-provider/mcp/bridge";
import type { Project } from "../../src/project/store";
import { leadToolset, type PanelApi } from "../../src/project/tools";
import { panelToolset } from "../../src/session/panel-dispatch";
import { deferred } from "./helpers/async";

const tool = (name: string): Tool => ({
  name: `pi_${name}`,
  description: `${name} description\nMore detail.`,
  inputSchema: {
    type: "object",
    properties: { tasks: { type: "array", items: { type: ["string", "null"] } } },
  },
});
const gateway = "pi_panel_tool";
let stdioJs: string;
beforeAll(async () => {
  const { outputFiles } = await build({
    entryPoints: ["src/acp-provider/mcp/stdio.ts"],
    bundle: true,
    write: false,
    platform: "node",
    format: "esm",
    packages: "external",
  });
  stdioJs = outputFiles[0].text;
});

describe("agy MCP stdio entrypoint", () => {
  let client: Client | undefined;
  let http: ReturnType<typeof createServer> | undefined;
  afterEach(async () => {
    await client?.close();
    if (http) {
      const server = http;
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    }
    client = http = undefined;
  });

  async function connect(url: string, token: string) {
    client = new Client({ name: "offline-agy", version: "1" });
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: ["--input-type=module", "-e", stdioJs],
        env: { YAAT_MCP_BRIDGE_URL: url, YAAT_MCP_BRIDGE_TOKEN: token, PI_SUBAGENT_CHILD: "0" },
      }),
    );
    return client;
  }

  it("projects all panel tool schemas without omissions and accepts null-padded optional calls", async () => {
    const set = leadToolset(
      {} as PanelApi,
      { id: "p", name: "P", root: "/repo" } as Project,
      "n",
      [],
    );
    const wire = panelToolset(1, set);
    const forwarded: string[] = [];
    const ok = { content: [{ type: "text" as const, text: "ok" }] };
    const bridge = new PiMcpBridge({
      tools: wire.tools.map(({ name, description, schema }) => ({
        name,
        description,
        parameters: schema,
      })),
      onCall: ({ name }) => {
        forwarded.push(name);
        return Promise.resolve(ok);
      },
    });
    try {
      const env = await bridge.start();
      if (!env) throw new Error("missing Pi MCP bridge descriptor");
      expect(bridge.omissions).toEqual([]);
      const mcp = await connect(env.YAAT_MCP_BRIDGE_URL, env.YAAT_MCP_BRIDGE_TOKEN);
      const listed = (await mcp.listTools()).tools;
      expect(listed.find((t) => t.name === gateway)?.description).toContain(
        "pi_write_issues(issues: object[])",
      );
      // ACP projection adds Gemini preamble guidance on pi_ask_questions without mutating shared questions.ts.
      const sharedAskDesc = wire.tools.find((t) => t.name === "ask_questions")?.description ?? "";
      expect(sharedAskDesc).not.toContain("prose preamble");
      expect(listed.find((t) => t.name === "pi_ask_questions")?.description).toContain(
        "Prefer calling this tool directly with no prose preamble",
      );
      expect(listed.find((t) => t.name === "pi_manage_session")?.description).not.toContain(
        "prose preamble",
      );
      const invoke = (name: string, args: Record<string, unknown>) =>
        mcp.callTool({ name, arguments: args });
      const archive = { action: "archive", session_id: "w", message: null };
      await expect(invoke("pi_manage_session", archive)).resolves.toEqual(ok);
      await expect(invoke("pi_read_note", { slug: null })).resolves.toEqual(ok);
      await expect(
        invoke(gateway, {
          action: "call",
          tool: "write_issues",
          arguments: { issues: [{ module: "m", text: "bug", issue_state: null, tags: null }] },
        }),
      ).resolves.toEqual(ok);
      await expect(
        invoke("pi_manage_session", { ...archive, session_id: null }),
      ).resolves.toMatchObject({ isError: true });
      await expect(invoke("pi_read_note", { slug: null, extra: null })).resolves.toMatchObject({
        isError: true,
      });
      expect(forwarded).toEqual(["manage_session", "read_note", "write_issues"]);
    } finally {
      await bridge.close();
    }
  });

  it("relays authenticated JSON and SSE, describes and calls folded tools, and aborts pending requests", async () => {
    const output = "done \u2028✓\u2029";
    const changes = deferred();
    const disconnected = deferred();
    const progressReceived = deferred();
    const authorization: Array<string | undefined> = [];
    const calls: Array<{ name: string; arguments: unknown }> = [];
    const tools = ["bash", "finish_task", "write_item", "subagent"].map(tool);
    const serve: (...args: Parameters<RequestListener>) => Promise<void> = async (req, res) => {
      authorization.push(req.headers.authorization);
      let raw = "";
      for await (const chunk of req.setEncoding("utf8")) raw += String(chunk);
      const request = JSON.parse(raw) as {
        id: string;
        method: string;
        params: {
          name: string;
          arguments: { hold?: boolean };
          _meta?: { progressToken?: string | number };
        };
      };
      const reply = (result: unknown) => JSON.stringify({ jsonrpc: "2.0", id: request.id, result });
      if (request.method === "tools/list") {
        res.writeHead(200, { "content-type": "application/json" }).end(reply({ tools }));
      } else if (request.method !== "tools/call") {
        res.writeHead(400).end();
      } else {
        const { name, arguments: args, _meta } = request.params;
        calls.push({ name, arguments: args });
        res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
        res.write(": priming\r\n\r\n");
        if (_meta) {
          res.write(
            `data: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: { progressToken: _meta.progressToken, progress: 1 } })}\n\n`,
          );
        }
        if (args?.hold) {
          res.once("close", () => disconnected.resolve());
          changes.resolve();
        } else {
          const event = reply({ content: [{ type: "text", text: output }] });
          const comma = event.indexOf(",") + 1;
          res.write(`data: ${event.slice(0, comma)}\r`);
          await progressReceived.promise;
          const tail = Buffer.from(`\ndata: ${event.slice(comma)}\r\r`);
          const split = tail.indexOf("✓") + 1;
          res.write(tail.subarray(0, split));
          res.end(tail.subarray(split));
        }
      }
    };
    http = createServer((req, res) => {
      void serve(req, res).catch(() => res.destroy());
    });
    const server = http;
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (address == null || typeof address === "string") throw new Error("missing test endpoint");
    const mcp = await connect(`http://127.0.0.1:${address.port}/mcp`, "test-token");
    // The first describe has to probe the upstream catalog before any list from agy.
    const description = await mcp.callTool({
      name: gateway,
      arguments: { action: "describe", tool: "write_item" },
    });
    expect(JSON.stringify(description)).toContain("pi_write_item(tasks?: (string | null)[])");
    const listed = (await mcp.listTools()).tools;
    expect(listed.slice(0, -1)).toEqual([tools[0], tools[1], tools[3]]);
    expect(listed.at(-1)?.name).toBe(gateway);
    expect(listed.at(-1)?.description).toContain("pi_write_item(tasks?: (string | null)[])");
    const onprogress = (progress: unknown) => {
      updates.push(progress);
      progressReceived.resolve();
    };
    const updates: unknown[] = [];
    await expect(
      mcp.callTool(
        {
          name: gateway,
          arguments: { action: "call", tool: "write_item", arguments: { tasks: ["one"] } },
        },
        CallToolResultSchema,
        { onprogress },
      ),
    ).resolves.toEqual({ content: [{ type: "text", text: output }] });
    expect(updates).toEqual([{ progress: 1 }]);
    await expect(
      mcp.callTool({ name: gateway, arguments: { action: "call", tool: "read" } }),
    ).resolves.toMatchObject({ isError: true });
    for (const name of ["pi_read", "pi_edit", "pi_write", "pi_contact_supervisor"]) {
      await expect(mcp.callTool({ name })).resolves.toMatchObject({ isError: true });
    }
    const stop = new AbortController();
    const result = mcp.callTool(
      { name: "pi_bash", arguments: { hold: true } },
      CallToolResultSchema,
      { signal: stop.signal },
    );
    const rejected = expect(result).rejects.toThrow();
    await changes.promise;
    stop.abort();
    await rejected;
    await disconnected.promise;
    await mcp.close();
    expect(calls).toEqual([
      { name: "pi_write_item", arguments: { tasks: ["one"] } },
      { name: "pi_bash", arguments: { hold: true } },
    ]);
    expect(authorization).toEqual(Array(4).fill("Bearer test-token"));
  });
});

it("compares original schema annotations without following cycles", () => {
  const metadata: Record<string, unknown> = {};
  metadata.self = metadata;
  const declaration = {
    name: "read",
    description: "Read",
    parameters: Type.Object({}, { default: metadata }),
  };
  expect(() => piToolFingerprint([declaration])).not.toThrow();
  const catalog = (example: string) =>
    piToolFingerprint([{ ...declaration, parameters: Type.Object({}, { examples: [example] }) }]);
  expect(catalog("first")).not.toBe(catalog("second"));
});
