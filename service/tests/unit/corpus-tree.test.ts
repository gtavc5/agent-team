import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { LfJsonLineDecoder, PiRpcFrameError } from "../../src/session/pi-rpc";
import { assertSyntheticCorpusClean } from "../corpus/synthetic/assert-clean";
import { testDirectory } from "./helpers/temp-directory";

const corpus = path.resolve(__dirname, "../corpus/synthetic");
const files = [
  "branching-compacted.jsonl",
  "child-transcript-truncated.jsonl",
  "framing-edge-lines.jsonl",
  "subagent-siblings-tree.jsonl",
];
const header = { type: "session", version: 3, id: "clean" };
const read = (name: string) => fs.readFileSync(path.join(corpus, name));

it("accepts only the checked-in public-constant corpus", () => {
  expect(
    fs
      .readdirSync(corpus)
      .filter((name) => name.endsWith(".jsonl"))
      .sort(),
  ).toEqual(files);
  for (const name of files) assertSyntheticCorpusClean(path.join(corpus, name));
});

it.each([
  ["unknown field", { ...header, extra: true }],
  ["image or attachment", { ...header, image: "not-allowed" }],
  ["Base64", { ...header, timestamp: 0, data: "data:text/plain;base64,QUJD" }],
  ["host path", { ...header, id: "/Users/example/private" }],
  ["token pattern", { ...header, id: "ghp_syntheticinvalid" }],
  ["public domain", { ...header, id: "example.com" }],
  ["IP address", { ...header, id: "203.0.113.9" }],
  ["email address", { ...header, id: "person@example.com" }],
])("rejects %s in a corpus header", (reason, record) => {
  const file = path.join(testDirectory("synthetic-corpus-sentinel-"), "violation.jsonl");
  fs.writeFileSync(file, `${JSON.stringify(record)}\n`);
  expect(() => assertSyntheticCorpusClean(file)).toThrow(reason);
});

it("rejects an unknown field inside nested assistant content", () => {
  const file = path.join(testDirectory("synthetic-corpus-sentinel-"), "nested.jsonl");
  const message = {
    type: "message",
    id: "leaf",
    parentId: null,
    message: { role: "assistant", content: [{ type: "text", text: "clean", extra: true }] },
  };
  fs.writeFileSync(file, `${JSON.stringify(header)}\n${JSON.stringify(message)}\n`);
  expect(() => assertSyntheticCorpusClean(file)).toThrow("unknown field");
});

it.each(files)("preserves the corpus records across UTF-8 byte boundaries: %s", (name) => {
  const bytes = read(name);
  const decoder = new LfJsonLineDecoder();
  const actual: unknown[] = [];
  for (let i = 0; i < bytes.length; i++) actual.push(...decoder.push(bytes.subarray(i, i + 1)));
  // A native Session v3 file may omit the delimiter that the RPC wire requires.
  if (bytes.at(-1) !== 10) actual.push(...decoder.push("\n"));
  actual.push(...decoder.end());
  const source = bytes
    .toString("utf8")
    .split(/\r?\n/)
    .filter((line) => line.trim());
  expect(actual).toEqual(source.map((line) => JSON.parse(line) as unknown));
});

it("rejects an unterminated RPC tail after CRLF and Unicode separators", () => {
  const bytes = read("framing-edge-lines.jsonl");
  for (const separator of ["\r\n", "\u2028", "\u2029"])
    expect(bytes.includes(Buffer.from(separator))).toBe(true);
  const decoder = new LfJsonLineDecoder();
  decoder.push(bytes);
  expect(() => decoder.end()).toThrow(expect.objectContaining({ code: "incomplete_tail_frame" }));
});

interface ScanFailure {
  file: number;
  line: number;
  bytes: number;
  type: string;
}

function corpusFiles(root: string): string[] {
  const entries = fs.readdirSync(root, { withFileTypes: true });
  return entries
    .sort((a, b) => a.name.localeCompare(b.name))
    .flatMap((entry) => {
      const item = path.join(root, entry.name);
      if (entry.isDirectory()) return corpusFiles(item);
      return entry.isFile() && entry.name.endsWith(".jsonl") ? [item] : [];
    });
}

function scanFile(filename: string, file: number): ScanFailure | undefined {
  let line = 1;
  let bytes = 0;
  try {
    const input = fs.readFileSync(filename);
    bytes = input.length;
    const decoder = new LfJsonLineDecoder();
    for (let start = 0; start < input.length; line++) {
      const newline = input.indexOf(10, start);
      const end = newline === -1 ? input.length : newline + 1;
      decoder.push(input.subarray(start, end));
      if (newline === -1) decoder.push("\n");
      start = end;
    }
    decoder.end();
  } catch (error) {
    const type = error instanceof PiRpcFrameError ? error.code : "offline_pipeline_error";
    return { file, line, bytes, type };
  }
}

function scanCorpus(root: string, limit?: number) {
  let selected: string[];
  try {
    selected = corpusFiles(root).slice(0, limit);
  } catch {
    return { filesSeen: 0, failures: [{ file: 0, line: 0, bytes: 0, type: "scan_error" }] };
  }
  const failures = selected.flatMap((name, i) => scanFile(name, i + 1) ?? []);
  return { filesSeen: selected.length, failures };
}

const summarize = ({ file, line, bytes, type }: ScanFailure) =>
  `file #${file}, line ${line}, bytes ${bytes}, error ${type}`;

it("scans nested files, respects the limit, and reports only anonymous error data", () => {
  const root = testDirectory("local-corpus-scanner-");
  fs.mkdirSync(path.join(root, "nested"));
  fs.writeFileSync(path.join(root, "nested", "valid.jsonl"), read("branching-compacted.jsonl"));
  const invalid = '{"type":"session","version":3,"id":"private-body"}\n{not-json}\n';
  fs.writeFileSync(path.join(root, "zz-private.jsonl"), invalid);
  fs.writeFileSync(path.join(root, "ignored.txt"), "private-body");
  expect(scanCorpus(root, 1)).toEqual({ filesSeen: 1, failures: [] });
  const { filesSeen, failures } = scanCorpus(root);
  expect(filesSeen).toBe(2);
  const bytes = Buffer.byteLength(invalid);
  expect(failures).toEqual([{ file: 2, line: 2, bytes, type: "invalid_json" }]);
  expect(failures.map(summarize)).toEqual([`file #2, line 2, bytes ${bytes}, error invalid_json`]);
});

describe.skipIf(!process.env.PI_CORPUS_DIR)("Local Pi corpus (opt-in via PI_CORPUS_DIR)", () => {
  it("runs local Session v3 files with anonymous-only failure reporting", () => {
    const limit = Number(process.env.PI_CORPUS_LIMIT);
    const { filesSeen, failures } = scanCorpus(
      process.env.PI_CORPUS_DIR!,
      Number.isSafeInteger(limit) && limit > 0 ? limit : undefined,
    );
    if (failures.length) console.error(failures.map(summarize).join("\n"));
    expect(failures).toEqual([]);
    expect(filesSeen).toBeGreaterThan(0);
  });
});
