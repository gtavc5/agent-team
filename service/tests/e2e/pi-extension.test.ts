import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import { PanelBridge } from "../../src/session/panel-bridge";
import { encodePiPairedPrompt } from "../../src/session/pi-recovery";
import { PiRpcClient } from "../../src/session/pi-rpc";
import { acpProfileLayout } from "../../src/storage/layout";
import { localPiBinary } from "../local-pi";

const run = promisify(execFile);
const repo = path.resolve(__dirname, "../../..");

it.skipIf(!process.env.CI && !localPiBinary)(
  "loads the staged extension with offline Pi and proves append before provider execution",
  async () => {
    if (!localPiBinary) throw new Error("This offline regression requires Pi");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "yaat-staged-pi-"));
    const bridge = new PanelBridge();
    try {
      const built = path.join(dir, "build");
      await run(process.execPath, ["esbuild.mjs"], {
        cwd: path.join(repo, "service"),
        env: { ...process.env, YAAT_BUILD_OUT_DIR: built },
      });
      for (const file of ["server.js", "pi-extension.mjs", "pi-bash-timeout.mjs"]) {
        const output = path.join(built, file);
        const map = JSON.parse(fs.readFileSync(`${output}.map`, "utf8")) as { sources: string[] };
        expect(map.sources.join("\n")).not.toContain("/pi-coding-agent/");
        expect(fs.readFileSync(output, "utf8")).not.toMatch(
          /(?:require\(|import\(|from\s+)["']@earendil-works\/pi-coding-agent/,
        );
        if (file.endsWith(".mjs")) fs.renameSync(output, path.join(dir, file));
      }
      const bundle = path.join(dir, "pi-extension.mjs");
      const fixture = path.join(dir, "provider.ts");
      const begun = path.join(dir, "provider-begun");
      const requests = path.join(dir, "provider-requests.jsonl");
      fs.writeFileSync(
        fixture,
        `
      import { appendFileSync, writeFileSync, readFileSync } from "node:fs";
      import { createAssistantMessageEventStream, getCurrentSystemPrompt } from "@earendil-works/pi-ai";
      export default function(pi) {
        let manager;
        pi.on("session_start", (_, ctx) => {
          manager=ctx.sessionManager;
          pi.events.on("subagents:rpc:v1:request", ({requestId, method}) => {
            const data = method === "ping" ? {session:{sessionId:ctx.sessionManager.getSessionId()}} : "bus-ok";
            pi.events.emit("subagents:rpc:v1:reply:" + requestId, {success:true, data});
          });
        });
        pi.registerProvider("antigravity-acp", {
          api: "local-panel", apiKey: "fixture", baseUrl: "http://127.0.0.1",
          models: [{id:"offline", name:"offline", reasoning:false, input:["text"],
            cost:{input:0,output:0,cacheRead:0,cacheWrite:0}, contextWindow:100000,maxTokens:4096}],
          streamSimple(model, {messages}) {
            appendFileSync(${JSON.stringify(requests)}, JSON.stringify({
              systemPrompt: getCurrentSystemPrompt(messages),
              users: messages.filter(m => m.role === "user").map(m => m.content[0].text),
            }) + '\\n');
            if (!messages.some(m=>m.role==='toolResult')) {
              writeFileSync(${JSON.stringify(begun)}, readFileSync(manager.getSessionFile()));
              pi.events.emit('subagent:async-complete',{runId:'demo',results:[{agent:'tester',output:'connected answer',status:'completed'}]});
            }
            const tool = messages.some(m => m.toolsAdded?.some(t => t.name === "finish_task")) &&
              !messages.some(m => m.role === "toolResult");
            const content = tool ? [{type:"toolCall", id:"call-1", name:"finish_task", arguments:{text:"offline called"}}]
              : [{type:"text", text:"offline reply"}];
            const message = {role:"assistant", api:model.api, provider:model.provider, model:model.id, content,
              stopReason:tool ? "toolUse" : "stop", timestamp:Date.now(),
              usage:{input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,
                cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}}};
            const stream = createAssistantMessageEventStream();
            stream.push({type:"start",partial:message});
            stream.push({type:"done",reason:message.stopReason,message});
            stream.end();
            return stream;
          }
        });
      }`,
      );
      const requiredChild = path.join(dir, "required-child");
      fs.mkdirSync(path.join(dir, "bundle"));
      fs.writeFileSync(
        path.join(dir, "bundle/required-child-extensions.js"),
        `
      exports.registerRequiredChildExtensions = ({sessionId, extensions}) => {
        require("node:fs").writeFileSync(${JSON.stringify(requiredChild)}, JSON.stringify({sessionId, extensions}));
        return {dispose() {}};
      };`,
      );
      const { port } = await bridge.listen();
      const completion = vi.fn();
      const handler = vi.fn(({ text }: Record<string, unknown>) => Promise.resolve(String(text)));
      const toolsetReady = vi.fn();
      let instructions = "Offline panel tools";
      const token = bridge.registerSession({
        sessionKey: "staged",
        onTools: toolsetReady,
        getToolset: () => ({
          instructions,
          tools: [
            {
              tier: "core" as const,
              access: "write" as const,
              name: "finish_task",
              shape: { text: z.string() },
              description: "Finish",
              handler,
            },
          ],
        }),
        onOp: (event) => {
          if (event.kind === "jobs_changed" && event.completion) completion(event.completion);
        },
      });
      const rpc = PiRpcClient.spawn({
        binary: localPiBinary,
        cwd: dir,
        requestTimeoutMs: 5000,
        args: [
          "--mode",
          "rpc",
          "--offline",
          "--no-extensions",
          "--no-context-files",
          "--no-mcp",
          "--session-dir",
          path.join(dir, "sessions"),
          "--model",
          "antigravity-acp/offline",
          "-e",
          bundle,
          "-e",
          fixture,
        ],
        env: {
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot,
          HOME: dir,
          USERPROFILE: dir,
          XDG_CONFIG_HOME: dir,
          PI_CODING_AGENT_DIR: dir,
          PI_OFFLINE: "1",
          YAAT_PANEL_PORT: String(port),
          YAAT_PANEL_KEY: "staged",
          YAAT_PANEL_TOKEN: token,
          YAAT_PI_SUBAGENTS_ROOT: dir,
          YAAT_PI_ANTIGRAVITY_ENTRY: fixture,
        },
      });
      const settled = vi.fn();
      rpc.on("event", (event: { type: string }) => {
        if (event.type === "agent_settled") settled();
      });
      try {
        const ready = await bridge.waitForReady("staged", 6000);
        expect(ready.ownerToolNames).toEqual(["finish_task"]);
        expect(ready.subagentsSessionId).toBeTruthy();
        expect(ready.requiredExtensionsRegistered).toBe(true);
        expect(JSON.parse(fs.readFileSync(requiredChild, "utf8"))).toEqual({
          sessionId: ready.subagentsSessionId,
          extensions: [
            {
              id: "yaat-bash-timeout",
              path: fs.realpathSync(path.join(dir, "pi-bash-timeout.mjs")),
            },
            { id: "antigravity-acp", path: fs.realpathSync(fixture) },
          ],
        });
        expect(await bridge.request("staged", { kind: "subagents", method: "status" })).toBe(
          "bus-ok",
        );
        expect((await rpc.call("get_commands")).commands.map(({ name }) => name)).toContain(
          "quota",
        );
        const { sessionId: piSessionId } = await rpc.call("get_state");
        const { acpSessionRegistry, acpTranscriptFile } = acpProfileLayout(dir);
        const acpSessionId = randomUUID();
        const tape = acpTranscriptFile(acpSessionId);
        fs.mkdirSync(path.dirname(tape), { recursive: true });
        fs.writeFileSync(acpSessionRegistry, JSON.stringify([{ piSessionId, acpSessionId }]));
        fs.writeFileSync(tape, '{"type":"CHECKPOINT"}\n');
        const prompt = encodePiPairedPrompt(
          { userText: "human request", panelContext: "worker context", reportId: "report-1" },
          token,
        );
        await rpc.input("prompt", prompt);
        await vi.waitFor(() => expect(settled).toHaveBeenCalledOnce(), { timeout: 5000 });
        const stored = fs.readFileSync(begun, "utf8");
        expect(stored).toContain("human request");
        expect(stored).not.toContain("[yaat-paired-prompt]");
        const projected = () =>
          fs
            .readFileSync(requests, "utf8")
            .trimEnd()
            .split("\n")
            .map((line) => JSON.parse(line) as { systemPrompt: string; users: string[] });
        const [first, toolContinuation] = projected();
        expect(first.users).toEqual([
          "human request",
          expect.stringMatching(/Offline panel tools[\s\S]*worker context$/),
        ]);
        expect(toolContinuation.users).toEqual(first.users);
        const { messages } = await rpc.call("get_messages");
        expect(messages.find((m) => m.role === "user")).toMatchObject({
          content: [{ type: "text", text: "human request" }],
        });
        expect(messages.find((m) => m.role === "custom")).toMatchObject({
          content: "worker context",
          details: { reportId: "report-1", yaatAcpReminder: { checkpoints: 1 } },
        });
        expect(handler).toHaveBeenCalledWith(
          { text: "offline called" },
          expect.any(AbortSignal),
          "call-1",
          undefined,
        );
        expect(completion).toHaveBeenCalledWith({
          runId: "demo",
          results: [
            {
              agent: "tester",
              index: 0,
              workflowKey: "step:0",
              status: "completed",
              finalOutput: "connected answer",
            },
          ],
        });
        instructions = "Updated panel tools";
        bridge.notifyToolsetChanged("staged");
        await vi.waitFor(() => expect(toolsetReady).toHaveBeenCalledTimes(2));
        await rpc.input("prompt", "new request");
        await vi.waitFor(() => expect(settled).toHaveBeenCalledTimes(2));
        // ACP would only update the registry after seeing this request.
        const rebuilt = projected().at(-1)!;
        expect(rebuilt.systemPrompt).toContain(
          "<agent_team_panel>\nUpdated panel tools\n</agent_team_panel>",
        );
        expect(rebuilt.users).toEqual(["human request", "worker context", "new request"]);
      } finally {
        await rpc.shutdown();
      }
    } finally {
      await bridge.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  },
  25_000,
);
