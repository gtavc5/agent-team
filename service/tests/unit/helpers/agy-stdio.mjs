// Replay the captured JSON-RPC responses on stdio, rebinding correlation
// and session IDs. New, resume and load all consume the recorded session state.
import { appendFileSync, existsSync, readFileSync, unlinkSync } from "node:fs";
import { createInterface } from "node:readline";
import snap from "../../snap/agy-fork.json" with { type: "json" };

const [file, plan, launch] = process.argv.slice(2);
const replies = JSON.parse(plan);
const record = (value) => appendFileSync(file, JSON.stringify(value) + "\n");
const send = (frame) => process.stdout.write(JSON.stringify(frame) + "\n");
// agy acp 1.5.30 session/new, isolated expired consumer credentials.
// Both invalid_grant and refused HTTPS_PROXY returned this exact frame (no data).
const authFailure = {
  jsonrpc: "2.0",
  error: { code: -32000, message: "Authentication required" },
  id: 2,
};

async function readFiles() {
  const paths = JSON.parse(readFileSync(file + ".read", "utf8"));
  unlinkSync(file + ".read");
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StreamableHTTPClientTransport } =
    await import("@modelcontextprotocol/sdk/client/streamableHttp.js");
  const client = new Client({ name: "pi-replay", version: "1" });
  const transport = new StreamableHTTPClientTransport(new URL(process.env.YAAT_MCP_BRIDGE_URL), {
    requestInit: { headers: { Authorization: "Bearer " + process.env.YAAT_MCP_BRIDGE_TOKEN } },
  });
  await client.connect(transport);
  try {
    for (const path of paths) {
      const result = await client.callTool({ name: "pi_read", arguments: { path } });
      record({ result });
      if (result.isError) break;
    }
  } finally {
    await client.close();
  }
}

const defaults = {
  initialize: "init",
  "session/new": "fork",
  "session/resume": "fork",
  "session/load": "fork",
  "session/fork": "fork",
  "session/prompt": "turn",
};
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  record({ method, params });
  if (method === "session/cancel") continue;
  const key = replies[method]?.shift() ?? defaults[method];
  if (!key) throw Error("Unexpected method " + method);
  if (key === "exit") process.exit(1);
  if (key === "stall") continue;
  if (key === "turn") {
    if (existsSync(file + ".read")) await readFiles();
    send({ ...snap.chunk, params: { ...snap.chunk.params, sessionId: params.sessionId } });
    send({ ...snap.end, id });
    continue;
  }
  if (key === "missingSession") {
    // Verified live against agy acp 1.6.4: -32002 with no `data` field.
    send({
      jsonrpc: "2.0",
      error: { code: -32002, message: `Session not found: ${params.sessionId}` },
      id,
    });
    continue;
  }
  const frame = structuredClone(
    key === "auth" ? authFailure : key === "withoutFork" ? snap.init : snap[key],
  );
  if (key === "withoutFork") delete frame.result.agentCapabilities.sessionCapabilities.fork;
  if (key === "fork" && method === "session/new" && launch === "1")
    frame.result.sessionId = snap.chunk.params.sessionId;
  if (key === "fork" && (method === "session/resume" || method === "session/load"))
    frame.result.sessionId = params.sessionId;
  send({ ...frame, id });
}
