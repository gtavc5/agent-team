import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as path from "node:path";
import { expect, it, vi } from "vitest";
import { PiSession } from "../../src/session/pi";
import { PanelBridge } from "../../src/session/panel-bridge";
import type { PiRpcClient } from "../../src/session/pi-rpc";
import { formatReportMarker, type DispatchAttempt } from "../../src/session/types";
import { testDirectory } from "./helpers/temp-directory";
import { verifiesPiSession } from "../../src/usage/workspace-bindings";
import { entries, hasPersistedPiReport } from "../../src/session/pi-storage";

it.each(["before write", "after write", "persisted"] as const)(
  "distinguishes %s at a real native session-file boundary",
  async (mode) => {
    const root = testDirectory("pi-delivery-"),
      file = path.join(root, "native.jsonl"),
      panel = new PanelBridge();
    vi.spyOn(panel, "waitForReady").mockResolvedValue({
      ownerToolNames: [],
      quotaProviders: [],
      subagentsSessionId: null,
      requiredExtensionsRegistered: false,
    });
    const write = vi.fn(),
      accepted = vi.fn(),
      unknown = vi.fn();
    const pi = new PiSession(
      {
        backend: "pi",
        cwd: root,
        piAgentDir: root,
        piSessionDir: root,
        piBridgeExtensionPath: "fixture",
      },
      {
        panel,
        rpcFactory: (opts) => {
          const sessionId = opts.args![opts.args!.indexOf("--session-id") + 1];
          fs.writeFileSync(
            file,
            JSON.stringify({ type: "session", cwd: root, id: sessionId }) + "\n",
          );
          const boot = {
            get_state: { sessionId, sessionFile: file },
            get_commands: { commands: [] },
            get_available_models: { models: [] },
            get_available_thinking_levels: { levels: [] },
          };
          const rpc = Object.assign(new EventEmitter(), {
            call: (command: keyof typeof boot) => Promise.resolve(boot[command]),
            shutdown: () => Promise.resolve(),
            input: (
              _command: "prompt",
              message: string,
              { onBeforeWrite }: { onBeforeWrite: () => void },
            ) => {
              if (mode === "before write") return Promise.reject(new Error("transport closed"));
              onBeforeWrite();
              write();
              if (mode === "persisted")
                fs.appendFileSync(
                  file,
                  JSON.stringify({ type: "message", message: { role: "user", content: message } }) +
                    "\n",
                );
              return Promise.reject(new Error("transport closed"));
            },
          });
          return rpc as unknown as PiRpcClient;
        },
      },
    );
    pi.on("user_message_accepted", accepted);
    pi.on("prompt_outcome_unknown", unknown);
    try {
      const result = pi.send({ inputId: "one", text: "hello" });
      if (mode === "before write")
        await expect(result).resolves.toEqual({
          disposition: "rejected",
          error: "transport closed",
        });
      else await expect(result).rejects.toThrow("transport closed");
      expect(write).toHaveBeenCalledTimes(mode === "before write" ? 0 : 1);
      expect(unknown).toHaveBeenCalledTimes(mode === "after write" ? 1 : 0);
      expect(accepted).toHaveBeenCalledTimes(mode === "persisted" ? 1 : 0);
    } finally {
      await pi.dispose();
      await panel.close();
    }
  },
);
it("requires an exact owner, cwd, append boundary and structured or user report marker", () => {
  const cwd = testDirectory("pi-proof-"),
    file = path.join(cwd, "report.jsonl"),
    other = testDirectory("pi-other-");
  const reportId = "r",
    marker = formatReportMarker(reportId);
  const attempt: DispatchAttempt = {
    inputId: "input",
    reportId,
    beforeLeafId: null,
    beforeEntryCount: 1,
    startedAt: 0,
    generation: 1,
    piSession: { id: "owner", file },
  };
  const user = (content: string) => ({ type: "message", message: { role: "user", content } });
  const write = (last: unknown) =>
    fs.writeFileSync(
      file,
      [{ type: "session", version: 3, id: "owner", cwd }, user(marker), last]
        .map((v) => JSON.stringify(v))
        .join("\n") + "\n",
    );
  write(user("quoted " + marker));
  expect(hasPersistedPiReport(attempt, cwd)).toBe(false);
  write(user(marker + " delivered"));
  expect(hasPersistedPiReport(attempt, cwd)).toBe(true);
  expect(hasPersistedPiReport(attempt, other)).toBe(false);
  expect(hasPersistedPiReport({ ...attempt, piSession: { id: "other", file } }, cwd)).toBe(false);
  expect(hasPersistedPiReport({ ...attempt, beforeEntryCount: 2 }, cwd)).toBe(false);
  write({ type: "custom_message", customType: "yaat-panel-context", details: { reportId } });
  expect(hasPersistedPiReport(attempt, cwd)).toBe(true);
  fs.appendFileSync(file, '{"type":');
  expect(hasPersistedPiReport(attempt, cwd)).toBe(true);
  expect(() => entries(attempt.piSession, cwd)).toThrow();
  fs.appendFileSync(file, "\n");
  expect(hasPersistedPiReport(attempt, cwd)).toBe(false);
  write(user(marker + " delivered"));
  expect(verifiesPiSession(file, "owner")).toBe(true);
  fs.linkSync(file, path.join(cwd, "foreign-link"));
  expect(hasPersistedPiReport(attempt, cwd)).toBe(false);
  expect(verifiesPiSession(file, "owner")).toBe(false);
});
