import * as fs from "node:fs";
import * as path from "node:path";
import { expect, it, vi } from "vitest";
import { formatReportMarker } from "../../src/session/types";
import { testDirectory } from "./helpers/temp-directory";
import { verifiesPiSession } from "../../src/usage/workspace-bindings";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { compactionEntries } from "../../src/session/pi-compaction";
import {
  dispatchAttempt,
  entries,
  verifySessionHeader,
  readChildSession,
  hasPersistedPiReport,
  persistedInput,
} from "../../src/session/pi-storage";

import { piHarness } from "./helpers/pi-session-harness";
import { piSessionTestFiles } from "./helpers/pi-test-scenarios";

const files = piSessionTestFiles("pi-delivery-");
it("resumes the same on-disk workspace and keeps child reads under its session stem", () => {
  const base = fs.realpathSync.native(testDirectory("pi-case-"));
  const cwd = path.join(base, "Projects");
  const alias = path.join(base, "projects");
  fs.mkdirSync(cwd);
  const insensitive = fs.existsSync(alias);
  const pi = SessionManager.create(cwd, cwd);
  const native = { file: pi.getSessionFile()!, id: pi.getSessionId() };
  const user = { role: "user", content: "first", timestamp: 1 } as const;
  pi.appendMessage(user);
  if (!insensitive) {
    fs.mkdirSync(alias);
    expect(() => verifySessionHeader(native, alias)).toThrow(/does not match/);
    expect(() => entries(native, alias)).toThrow(/does not match/);
  }
  const saved = insensitive ? alias : cwd;
  verifySessionHeader(native, saved);
  expect(entries(native, saved)).toEqual(pi.getEntries());
  expect(compactionEntries(native, saved)).toEqual(pi.getEntries());
  const input = { inputId: "second", text: "again" };
  const attempt = dispatchAttempt(input, 2, native, saved);
  SessionManager.open(native.file, cwd).appendMessage({ ...user, content: input.text });
  expect(persistedInput(attempt, saved, input.text)).toBe(true);

  const stem = native.file.slice(0, -6);
  fs.mkdirSync(stem);
  const child = path.join(stem, "child.jsonl");
  fs.writeFileSync(child, "private");
  const parent = path.join(saved, path.basename(native.file));
  const read = (file: string) => {
    let text: string | undefined;
    readChildSession(parent, file, (fd) => {
      text = fs.readFileSync(fd, "utf8");
    });
    return text;
  };
  expect(read(child)).toBe("private");
  if (insensitive) expect(read(path.join(stem, "CHILD.jsonl"))).toBe("private");
  expect(read(native.file)).toBeUndefined();
  expect(
    read(stem + path.sep + ".." + path.sep + path.basename(stem) + path.sep + "child.jsonl"),
  ).toBeUndefined();
  fs.mkdirSync(path.join(stem, "forks"));
  fs.copyFileSync(child, path.join(stem, "forks", "copy.jsonl"));
  expect(read(path.join(stem, "forks", "copy.jsonl"))).toBeUndefined();
  fs.symlinkSync(stem, path.join(stem, "link"), "junction");
  expect(read(path.join(stem, "link", "child.jsonl"))).toBeUndefined();
  fs.linkSync(child, path.join(stem, "hard.jsonl"));
  expect(read(child)).toBeUndefined();
});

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
      else fs.appendFileSync(c.sessionFile, "\0");
      c.disconnect();
      await result;
    }
    expect(unknown).toHaveBeenCalledTimes(mode === "after write" ? 1 : 0);
    expect(accepted).toHaveBeenCalledTimes(mode === "persisted" ? 1 : 0);
  },
);

it("requires an exact owner, cwd, append boundary and structured or user report marker", () => {
  const cwd = testDirectory("pi-proof-"),
    file = path.join(cwd, "report.jsonl");
  const native = { id: "owner", file };
  const reportId = "r",
    marker = formatReportMarker(reportId);
  const user = (content: string) => ({ type: "message", message: { role: "user", content } });
  const write = (...body: object[]) =>
    fs.writeFileSync(
      file,
      [{ type: "session", version: 3, id: "owner", cwd }, user(marker), ...body]
        .map((v) => JSON.stringify(v))
        .join("\n") + "\n",
    );
  write();
  const attempt = dispatchAttempt({ inputId: "i", reportId, text: "" }, 1, native, cwd);
  write(user("quoted " + marker));
  expect(hasPersistedPiReport(attempt, cwd)).toBe(false);
  write(user(marker + " delivered"));
  expect(hasPersistedPiReport(attempt, cwd)).toBe(true);
  expect(hasPersistedPiReport(attempt, testDirectory("pi-other-"))).toBe(false);
  expect(hasPersistedPiReport({ ...attempt, piSession: { id: "other", file } }, cwd)).toBe(false);
  expect(hasPersistedPiReport({ ...attempt, beforeEntryCount: 2 }, cwd)).toBe(false);
  write({ type: "custom_message", customType: "yaat-panel-context", details: { reportId } });
  using warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  fs.appendFileSync(file, '{"type":');
  expect(hasPersistedPiReport(attempt, cwd)).toBe(true);
  fs.appendFileSync(file, "\nnull\n0\n[]\n \n");
  expect(compactionEntries(native, cwd)).toHaveLength(2);
  expect(hasPersistedPiReport(attempt, cwd)).toBe(true);
  expect(warn.mock.calls.map((call) => Number(call[1]))).toEqual([1, 4]);
  expect(verifiesPiSession(file, "owner")).toBe(true);
  fs.linkSync(file, path.join(cwd, "foreign-link"));
  expect(hasPersistedPiReport(attempt, cwd)).toBe(false);
  expect(verifiesPiSession(file, "owner")).toBe(false);
});

it.each([
  ["NUL", "\0".repeat(1494)],
  ["partial", '{"type":"message"'],
  ["complete", ""],
])("resumes a %s crash tail as real Pi does", (_, tail) => {
  const cwd = testDirectory("pi-tail-");
  const pi = SessionManager.create(cwd, cwd);
  const native = { file: pi.getSessionFile()!, id: pi.getSessionId() };
  const user = { role: "user", content: "same prompt", timestamp: 1 } as const;
  const input = { inputId: "new", text: user.content };
  expect(dispatchAttempt(input, 1, native, cwd).beforeEntryCount).toBe(0);
  pi.appendMessage(user);
  const original = fs.readFileSync(native.file, "utf8");
  const torn = tail ? original + tail : original.slice(0, -1);
  fs.writeFileSync(native.file, torn);
  using warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const attempt = dispatchAttempt(input, 1, native, cwd);
  expect(persistedInput(attempt, cwd, user.content)).toBe(false);
  expect(compactionEntries(native, cwd)).toEqual(pi.getEntries());
  expect(fs.readFileSync(native.file)).toEqual(Buffer.from(torn));
  const resumed = SessionManager.open(native.file, cwd);
  expect(resumed.getEntries()).toEqual(pi.getEntries());
  expect(fs.readFileSync(native.file, "utf8")).toBe(torn + "\n");
  resumed.appendMessage(user);
  expect(persistedInput(attempt, cwd, user.content)).toBe(true);
  const reopened = SessionManager.open(native.file, cwd);
  const next = dispatchAttempt({ ...input, inputId: "next" }, 2, native, cwd);
  expect(persistedInput(next, cwd, user.content)).toBe(false);
  reopened.appendMessage(user);
  expect(compactionEntries(native, cwd)).toEqual(reopened.getEntries());
  expect(persistedInput(next, cwd, user.content)).toBe(true);
  expect(warn).toHaveBeenCalledTimes(tail ? 1 : 0);
});
