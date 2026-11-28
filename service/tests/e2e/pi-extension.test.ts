import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import { PanelBridge } from "../../src/session/panel-bridge";
import { encodePiPairedPrompt } from "../../src/session/pi-recovery";
import { localPiBinary } from "../local-pi";

const run = promisify(execFile);
const repo = path.resolve(__dirname, "../../..");
const deadline = { timeout: 5000 };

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
      for (const file of ["server.js", "pi-extension.mjs"])
        expect(fs.readFileSync(path.join(built, file), "utf8")).not.toContain(
          "@earendil-works/pi-coding-agent",
        );
      const bundle = path.join(dir, "pi-extension.mjs");
      fs.renameSync(path.join(built, "pi-extension.mjs"), bundle);
      const fixture = path.join(dir, "provider.ts");
      const begun = path.join(dir, "provider-begun");
      fs.writeFileSync(
        fixture,
        `
      import { writeFileSync, readFileSync } from "node:fs";
      import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
      export default function(pi) {
        let manager;
        pi.on("session_start", (_, ctx) => {
          manager=ctx.sessionManager;
          pi.events.on("subagents:rpc:v1:request", ({requestId, method}) => {
            const data = method === "ping" ? {session:{sessionId:ctx.sessionManager.getSessionId()}} : "bus-ok";
            pi.events.emit("subagents:rpc:v1:reply:" + requestId, {success:true, data});
          });
        });
        pi.registerProvider("fixture", {
          api: "local-panel", apiKey: "fixture", baseUrl: "http://127.0.0.1",
          models: [{id:"offline", name:"offline", reasoning:false, input:["text"],
            cost:{input:0,output:0,cacheRead:0,cacheWrite:0}, contextWindow:100000,maxTokens:4096}],
          streamSimple(model, {messages}) {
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
      const { baseUrl } = await bridge.listen();
      const completion = vi.fn();
      const handler = vi.fn(({ text }: Record<string, unknown>) => Promise.resolve(String(text)));
      const token = bridge.registerSession({
        sessionKey: "staged",
        getToolset: () => ({
          instructions: "Offline panel tools",
          tools: [
            {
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
      const child = spawn(
        localPiBinary,
        [
          "--mode",
          "rpc",
          "--offline",
          "--no-extensions",
          "--no-context-files",
          "--no-mcp",
          "--session-dir",
          path.join(dir, "sessions"),
          "--model",
          "fixture/offline",
          "-e",
          bundle,
          "-e",
          fixture,
        ],
        {
          cwd: dir,
          env: {
            PATH: process.env.PATH,
            SystemRoot: process.env.SystemRoot,
            HOME: dir,
            USERPROFILE: dir,
            XDG_CONFIG_HOME: dir,
            PI_CODING_AGENT_DIR: dir,
            PI_OFFLINE: "1",
            YAAT_PANEL_URL: baseUrl,
            YAAT_PANEL_KEY: "staged",
            YAAT_PANEL_TOKEN: token,
            YAAT_PI_SUBAGENTS_ROOT: dir,
            YAAT_PI_ANTIGRAVITY_ENTRY: fixture,
          },
        },
      );
      const exited = once(child, "close");
      let stderr = "";
      child.stderr.setEncoding("utf8").on("data", (data: string) => {
        stderr += data;
      });
      const frames: Array<{ type?: string; id?: string; success?: boolean; data?: unknown }> = [];
      const lines = createInterface({ input: child.stdout });
      lines.on("line", (line) => {
        frames.push(JSON.parse(line) as (typeof frames)[number]);
      });
      try {
        const ready = await bridge.waitForReady("staged", 6000);
        expect(ready.ownerToolNames).toEqual(["finish_task"]);
        expect(ready.subagentsSessionId).toBeTruthy();
        expect(ready.requiredExtensionsRegistered).toBe(true);
        expect(fs.readFileSync(requiredChild, "utf8")).toContain(ready.subagentsSessionId);
        expect(await bridge.request("staged", { kind: "subagents", method: "status" })).toBe(
          "bus-ok",
        );
        child.stdin.write(`${JSON.stringify({ id: "commands", type: "get_commands" })}\n`);
        await vi.waitFor(
          () =>
            expect(frames.find((f) => f.id === "commands")?.data).toMatchObject({
              commands: expect.arrayContaining([
                expect.objectContaining({ name: "quota" }),
              ]) as unknown,
            }),
          deadline,
        );
        const prompt = encodePiPairedPrompt(
          { userText: "human request", panelContext: "worker context", reportId: "report-1" },
          token,
        );
        child.stdin.write(`${JSON.stringify({ type: "prompt", message: prompt })}\n`);
        await vi.waitFor(
          () => expect(frames.find((f) => f.type === "agent_settled")).toBeDefined(),
          deadline,
        );
        const stored = fs.readFileSync(begun, "utf8");
        expect(stored).toContain("human request");
        expect(stored).not.toContain("[yaat-paired-prompt]");
        expect(handler).toHaveBeenCalledWith(
          { text: "offline called" },
          expect.any(AbortSignal),
          "call-1",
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
      } catch (error) {
        throw new Error(`Offline Pi bootstrap or turn failed: ${stderr}`, { cause: error });
      } finally {
        child.stdin.end();
        child.kill();
        await exited;
        lines.close();
      }
    } finally {
      await bridge.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  },
  25_000,
);
