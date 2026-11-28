import * as fs from "node:fs";
import { testDirectory as temporaryDirectory } from "./helpers/temp-directory";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { LfJsonLineDecoder, PiRpcFrameError } from "../../src/session/pi-rpc";
import { PiSubagents } from "../../src/session/pi-subagents";
import { HistoryDb } from "../../src/workspace/history-db";
import { HistoryIndex } from "../../src/workspace/history-index";
import { summarizeMessages } from "../../src/workspace/summary";
import type { StreamEvent } from "../../src/session/types";
import type { Message } from "../../src/workspace/workspace";
import { assertSyntheticCorpusClean } from "../corpus/synthetic/assert-clean";

const CORPUS = path.resolve(__dirname, "../corpus/synthetic");
const SESSION_FILES = [
  "branching-compacted.jsonl",
  "framing-edge-lines.jsonl",
  "subagent-siblings-tree.jsonl",
] as const;
const CORPUS_FILES = [...SESSION_FILES, "child-transcript-truncated.jsonl"] as const;

function corpusFile(name: (typeof CORPUS_FILES)[number]): string {
  return path.join(CORPUS, name);
}

function expectedRecords(filePath: string): unknown[] {
  return fs
    .readFileSync(filePath, "utf8")
    .split(/\r?\n/)
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as unknown);
}

function decodeChunked(filePath: string): unknown[] {
  const bytes = fs.readFileSync(filePath);
  const decoder = new LfJsonLineDecoder();
  const records: unknown[] = [];
  // Split inside UTF-8 characters as well as at every possible record boundary.
  for (let offset = 0; offset < bytes.length; offset++) {
    records.push(...decoder.push(bytes.subarray(offset, offset + 1)));
  }
  // Native Session v3 accepts a final unterminated JSON record. The LF wire
  // framer deliberately does not, so supply only its required delimiter when
  // checking that every original JSON value survives arbitrary byte splits.
  if (bytes.length && bytes[bytes.length - 1] !== 0x0a) {
    records.push(...decoder.push(Buffer.from("\n")));
  }
  records.push(...decoder.end());
  return records;
}

function message(id: string, events: StreamEvent[], timestamp = 1): Message {
  return {
    id,
    kind: "agent",
    agentId: "synthetic-agent",
    content: "",
    timestamp,
    status: "done",
    events,
  };
}

function withHistory(messages: Message[], check: (index: HistoryIndex) => void): void {
  const directory = temporaryDirectory("synthetic-corpus-history-");
  const history = new HistoryDb(path.join(directory, "history.db"));
  let index: HistoryIndex | undefined;
  try {
    history.save("synthetic-session", messages, "all");
    index = new HistoryIndex(path.join(directory, "history-index.db"), history.file);
    expect(index.sync(5_000)).toBe(true);
    check(index);
  } finally {
    index?.close();
    history.close();
  }
}

function assertSummaryShape(original: Message[], summarized: Message[]): void {
  expect(summarized).toHaveLength(original.length);
  for (const [index, summary] of summarized.entries()) {
    expect(summary.detail).toBe("summary");
    expect(summary.events).toHaveLength(original[index].events?.length ?? 0);
    for (const [eventIndex, event] of (summary.events ?? []).entries()) {
      const source = original[index].events![eventIndex];
      expect(event.kind).toBe(source.kind);
      if (["text", "thinking", "tool_result"].includes(event.kind)) {
        expect(event.content).toBe("");
        expect(event.contentLength).toBe(source.content.length);
      }
      if (event.kind === "tool_use") {
        expect(event.bodyLength).toBe(source.content.length);
        expect(event.content.length).toBeLessThanOrEqual(201);
      }
    }
  }
}

describe("Synthetic Pi corpus privacy", () => {
  it("accepts only the checked-in public-constant corpus", () => {
    expect(
      fs
        .readdirSync(CORPUS)
        .filter((name) => name.endsWith(".jsonl"))
        .sort(),
    ).toEqual([...CORPUS_FILES].sort());
    for (const name of CORPUS_FILES) assertSyntheticCorpusClean(corpusFile(name));
  });

  it.each([
    [
      "unknown top-level field",
      [{ type: "session", version: 3, id: "clean", extra: true }],
      "unknown field",
    ],
    [
      "unknown nested field",
      [
        { type: "session", version: 3, id: "clean" },
        {
          type: "message",
          id: "leaf",
          parentId: null,
          message: { role: "assistant", content: [{ type: "text", text: "clean", extra: true }] },
        },
      ],
      "unknown field",
    ],
    [
      "image field",
      [{ type: "session", version: 3, id: "clean", image: "not-allowed" }],
      "image or attachment",
    ],
    [
      "Base64 payload",
      [
        {
          type: "session",
          version: 3,
          id: "clean",
          timestamp: 0,
          data: "data:text/plain;base64,QUJD",
        },
      ],
      "Base64",
    ],
    ["host path", [{ type: "session", version: 3, id: "/Users/example/private" }], "host path"],
    [
      "access token",
      [{ type: "session", version: 3, id: "ghp_syntheticinvalid" }],
      "token pattern",
    ],
    ["public domain", [{ type: "session", version: 3, id: "example.com" }], "public domain"],
    ["public IP", [{ type: "session", version: 3, id: "203.0.113.9" }], "IP address"],
    ["email address", [{ type: "session", version: 3, id: "person@example.com" }], "email address"],
  ])("privacy/schema sentinel rejects %s", (_name, records, reason) => {
    const directory = temporaryDirectory("synthetic-corpus-sentinel-");
    const filePath = path.join(directory, "violation.jsonl");
    fs.writeFileSync(filePath, `${records.map((record) => JSON.stringify(record)).join("\n")}\n`);
    expect(() => assertSyntheticCorpusClean(filePath)).toThrow(reason);
  });

  it("keeps U+2028/U+2029 inside JSON, handles CRLF, and preserves the strict EOF boundary", () => {
    const bytes = fs.readFileSync(corpusFile("framing-edge-lines.jsonl"));
    expect(bytes[bytes.length - 1]).not.toBe(0x0a);
    expect(bytes.includes(Buffer.from("\r\n"))).toBe(true);
    expect(bytes.includes(Buffer.from("\u2028"))).toBe(true);
    expect(bytes.includes(Buffer.from("\u2029"))).toBe(true);

    const decoder = new LfJsonLineDecoder();
    decoder.push(bytes);
    expect(() => decoder.end()).toThrowError(
      expect.objectContaining<Partial<PiRpcFrameError>>({ code: "incomplete_tail_frame" }),
    );
  });

  it.each(CORPUS_FILES)("preserves every corpus record across UTF-8 byte splits: %s", (name) => {
    expect(decodeChunked(corpusFile(name))).toEqual(expectedRecords(corpusFile(name)));
  });
  it("indexes returned output under separate sibling cards without reading their private transcripts", () => {
    const events: StreamEvent[] = [];
    const cards = new PiSubagents(
      (e) => events.push(e),
      () => Promise.resolve(undefined),
    );
    for (const [index, agent] of ["alpha", "beta"].entries())
      cards.tool(
        "call",
        {
          runId: "siblings",
          results: [{ index, agent, exitCode: 0, finalOutput: agent + " retained output" }],
        },
        true,
      );
    const original = [message("reply", events)];
    withHistory(original, (index) => {
      for (const sibling of ["alpha", "beta"]) {
        const task = events.find(
          (e) => e.kind === "subagent_done" && e.subagent?.summary?.startsWith(sibling),
        )?.subagent?.taskId;
        expect(task).toBeTruthy();
        expect(
          index.search({ terms: [sibling + " retained output"], subagentTaskId: task, limit: 10 })
            .hits.length,
        ).toBeGreaterThan(0);
      }
      const version = new DatabaseSync(index.file, { readOnly: true });
      try {
        expect(version.prepare("pragma user_version").get()).toEqual({ user_version: 5 });
      } finally {
        version.close();
      }
      assertSummaryShape(original, summarizeMessages(original));
    });
  });
});

interface TrackAFailure {
  file: number;
  line: number;
  bytes: number;
  type: string;
}

interface TrackAResult {
  filesSeen: number;
  failures: TrackAFailure[];
}

function listTrackAFiles(root: string): string[] {
  const files: string[] = [];
  const walk = (directory: string): void => {
    const entries = fs.readdirSync(directory, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const item = path.join(directory, entry.name);
      if (entry.isDirectory()) walk(item);
      else if (entry.isFile() && entry.name.endsWith(".jsonl")) files.push(item);
    }
  };
  walk(root);
  return files;
}

function trackAFrames(bytes: Buffer, onLine: (completed: number) => void): number {
  const decoder = new LfJsonLineDecoder();
  let offset = 0;
  let completed = 0;
  while (offset < bytes.length) {
    const newline = bytes.indexOf(0x0a, offset);
    const end = newline === -1 ? bytes.length : newline + 1;
    decoder.push(bytes.subarray(offset, end));
    if (newline !== -1) {
      completed += 1;
      onLine(completed);
    }
    offset = end;
  }
  if (bytes.length && bytes[bytes.length - 1] !== 0x0a) {
    decoder.push(Buffer.from("\n"));
    completed += 1;
    onLine(completed);
  }
  decoder.end();
  return completed;
}

function formatTrackAFailures(failures: readonly TrackAFailure[]): string {
  return failures
    .map(
      (failure) =>
        `file #${failure.file}, line ${failure.line}, bytes ${failure.bytes}, error ${failure.type}`,
    )
    .join("\n");
}

function runTrackA(root: string, limit?: number): TrackAResult {
  let files: string[];
  try {
    files = listTrackAFiles(root);
  } catch {
    return { filesSeen: 0, failures: [{ file: 0, line: 0, bytes: 0, type: "scan_error" }] };
  }
  if (limit !== undefined) files = files.slice(0, limit);
  const failures: TrackAFailure[] = [];
  if (!files.length) return { filesSeen: 0, failures };

  for (const [fileIndex, filePath] of files.entries()) {
    const anonymousFile = fileIndex + 1;
    let bytes = Buffer.alloc(0);
    let completedLines = 0;
    try {
      bytes = fs.readFileSync(filePath);
      try {
        trackAFrames(bytes, (completed) => {
          completedLines = completed;
        });
      } catch (error) {
        failures.push({
          file: anonymousFile,
          line: Math.max(1, completedLines + 1),
          bytes: bytes.length,
          type: error instanceof PiRpcFrameError ? error.code : "frame_error",
        });
        continue;
      }
    } catch {
      failures.push({
        file: anonymousFile,
        line: Math.max(1, completedLines),
        bytes: bytes.length,
        type: "offline_pipeline_error",
      });
    }
  }
  return { filesSeen: files.length, failures };
}

describe("Local Pi corpus scanner self-test", () => {
  it("honors recursive scanning and limits without exposing paths or bodies in errors", () => {
    const directory = temporaryDirectory("local-corpus-scanner-");
    fs.mkdirSync(path.join(directory, "nested"));
    fs.copyFileSync(
      corpusFile("branching-compacted.jsonl"),
      path.join(directory, "nested", "01-valid.jsonl"),
    );
    const privateBody = "track-a-private-body-marker";
    const invalid = `{"type":"session","version":3,"id":"${privateBody}"}\n{not-json}\n`;
    fs.writeFileSync(path.join(directory, "zz-invalid.jsonl"), invalid);
    fs.writeFileSync(path.join(directory, "ignored.txt"), privateBody);

    const limited = runTrackA(directory, 1);
    expect(limited).toEqual({ filesSeen: 1, failures: [] });
    const result = runTrackA(directory);
    expect(result.filesSeen).toBe(2);
    expect(result.failures).toEqual([
      { file: 2, line: 2, bytes: Buffer.byteLength(invalid), type: "invalid_json" },
    ]);
    const report = formatTrackAFailures(result.failures);
    expect(report).toBe(`file #2, line 2, bytes ${Buffer.byteLength(invalid)}, error invalid_json`);
    expect(report).not.toContain(directory);
    expect(report).not.toContain("zz-invalid.jsonl");
    expect(report).not.toContain(privateBody);
    expect(JSON.stringify(result.failures)).not.toContain(privateBody);
  });
});

describe.skipIf(!process.env.PI_CORPUS_DIR)("Local Pi corpus (opt-in via PI_CORPUS_DIR)", () => {
  it("runs local Session v3 files with anonymous-only failure reporting", () => {
    const parsedLimit = Number(process.env.PI_CORPUS_LIMIT);
    const limit = Number.isSafeInteger(parsedLimit) && parsedLimit > 0 ? parsedLimit : undefined;
    const result = runTrackA(process.env.PI_CORPUS_DIR!, limit);
    if (result.failures.length) console.error(formatTrackAFailures(result.failures));
    expect(result.failures).toEqual([]);
    expect(result.filesSeen).toBeGreaterThan(0);
  });
});
