// Run the offline provider through Pi's full retry budget.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { spawn } from "node:child_process";
import { localPiBinary } from "../../service/tests/local-pi.ts";
import { trackCaptureChild } from "./capture-child.ts";
import { jsonLine, parseJsonLine, writeJsonl } from "./capture-io.ts";
import { PI_ISOLATED_FLAGS, sanitizer } from "./capture-pi.ts";

export async function captureRetry(snap) {
  const model = "capture-retry/scenario",
    reason = "503 fixture service unavailable";
  if (!localPiBinary) throw new Error("Offline capture requires Pi on PATH or via PI_BINARY");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "capture-pi-retry-"));
  try {
    fs.writeFileSync(
      path.join(dir, "settings.json"),
      JSON.stringify({ retry: { enabled: true, maxRetries: 2, baseDelayMs: 1000 } }),
    );
    const ext = path.join(dir, "fault.ts");
    fs.writeFileSync(
      ext,
      `export default function(pi){let calls=0;pi.registerProvider("capture-retry",{baseUrl:"http://127.0.0.1",apiKey:"fixture",api:"local-replay",models:[{id:"scenario",name:"scenario",reasoning:false,input:["text"],cost:{input:0,output:0,cacheRead:0,cacheWrite:0},contextWindow:272000,maxTokens:4096}],streamSimple(){
        throw Error(++calls===3 ? "503 final failure" : ${JSON.stringify(reason)});
      }});}`,
    );
    const child = spawn(
      localPiBinary,
      [
        ...PI_ISOLATED_FLAGS,
        "--offline",
        "--no-session",
        "--no-tools",
        "-e",
        ext,
        "--model",
        model,
      ],
      {
        cwd: dir,
        env: { PATH: process.env.PATH, HOME: dir, PI_CODING_AGENT_DIR: dir },
        stdio: ["pipe", "pipe", "ignore"],
      },
    );
    const closeChild = trackCaptureChild(child, 12_000);
    const clean = sanitizer();
    const rows = readline.createInterface({ input: child.stdout });
    const entries = [],
      base = Date.now();
    const send = (sent) => child.stdin.write(jsonLine(sent));
    try {
      send({ type: "prompt", message: "Retry a sample." });
      for await (const line of rows) {
        const f = parseJsonLine(line);
        const frame = clean(f);
        if (f.type === "auto_retry_start") {
          if (!f.errorMessage.includes(reason)) throw Error("Unexpected retry cause");
          Object.assign(frame, {
            type: f.type,
            attempt: f.attempt,
            maxAttempts: f.maxAttempts,
            delayMs: f.delayMs,
            errorMessage: reason,
          });
        } else {
          if (f.type === "auto_retry_end") {
            Object.assign(frame, { type: f.type, attempt: f.attempt, success: f.success });
            if (!f.success && f.finalError?.includes("503 final failure"))
              frame.finalError = "503 final failure";
          }
          if (f.type === "response" && f.command === "get_session_stats")
            frame.data.contextUsage.tokens = null; // missing telemetry fault
        }
        entries.push({ t: Date.now() - base, frame });
        if (f.type === "agent_settled") send({ type: "get_session_stats" });
        if (f.command === "get_session_stats") {
          if (!entries.some((e) => e.frame?.finalError === "503 final failure"))
            throw Error("Fault did not exhaust retry budget");
          const header = {
            source: "pi --mode rpc; injected provider failure",
            model,
            recordedAt: new Date().toISOString(),
          };
          writeJsonl(path.join(snap, "pi/messages/retry-failed.jsonl"), [{ header }, ...entries]);
          return;
        }
      }
      throw Error("Pi exited before retry exhaustion");
    } finally {
      rows.close();
      await closeChild();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
