import * as fs from "node:fs";
import * as path from "node:path";
import { expect, it, vi } from "vitest";
import { formatReportMarker, type DispatchAttempt } from "../../src/session/types";
import { testDirectory } from "./helpers/temp-directory";
import { verifiesPiSession } from "../../src/usage/workspace-bindings";
import { entries, hasPersistedPiReport } from "../../src/session/pi-storage";

import { piHarness } from "./helpers/pi-session-harness";
import { piSessionTestFiles } from "./helpers/pi-test-scenarios";

const files = piSessionTestFiles("pi-delivery-");
it.each(["before write", "after write", "persisted"] as const)(
  "distinguishes %s at the native session-file boundary",
  async (mode) => {
    const h = piHarness(files, { holdPromptReply: true });
    const accepted = vi.fn(),
      unknown = vi.fn();
    h.session.on("user_message_accepted", accepted).on("prompt_outcome_unknown", unknown);
    const sending = h.session.send(
      { inputId: "one", text: "hello" },
      {
        onBeforeWrite: () => {
          if (mode === "before write") throw new Error("save failed");
        },
      },
    );
    if (mode === "before write") {
      await expect(sending).resolves.toEqual({ disposition: "rejected", error: "save failed" });
      expect(h.clients[0].wire.some((f) => f.type === "prompt")).toBe(false);
    } else {
      const result = expect(sending).rejects.toThrow("transport closed");
      await vi.waitFor(() =>
        expect(h.clients[0]?.wire.filter((f) => f.type === "prompt")).toHaveLength(1),
      );
      const c = h.clients[0];
      if (mode === "persisted")
        fs.appendFileSync(
          c.sessionFile,
          JSON.stringify({ type: "message", message: { role: "user", content: "hello" } }) + "\n",
        );
      c.disconnect();
      await result;
    }
    expect(unknown).toHaveBeenCalledTimes(mode === "after write" ? 1 : 0);
    expect(accepted).toHaveBeenCalledTimes(mode === "persisted" ? 1 : 0);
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
