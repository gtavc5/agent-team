import assert from "node:assert/strict";
import { mkdtempDisposableSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { writeJsonl } from "./capture-io.ts";
import { sanitizer } from "./capture-pi.ts";

void test("a private JSONL capture is owner-only and cannot overwrite an existing file", () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "yaat-capture-tooling-"));
  const file = join(dir.path, "capture.jsonl");
  const options = { flag: "wx", mode: 0o600 };
  writeJsonl(file, [{ private: true }], options);
  if (process.platform !== "win32") assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.throws(() => writeJsonl(file, [], options), { code: "EEXIST" });
  assert.equal(readFileSync(file, "utf8"), '{"private":true}\n');
});

void test("offline subagent redaction preserves observed counters only at reviewed paths", () => {
  const clean = sanitizer(undefined, { subagentScenario: true });
  const record = {
    completion: { results: [{ index: 1, finalOutput: "private" }] },
    result: { details: { results: [{ exitCode: 7, toolCalls: [{ expandedText: "$ private" }] }] } },
    args: { activity: { lastActivityAt: 987654321 }, futureField: "/private/path" },
  };
  assert.deepEqual(clean(record), {
    completion: { results: [{ index: 1, finalOutput: "xxxxxxx" }] },
    result: { details: { results: [{ exitCode: 7, toolCalls: [{ expandedText: "$" }] }] } },
    args: { activity: { lastActivityAt: 0 }, field1: "sample" },
  });
  assert.deepEqual(sanitizer()(record), {
    field0: { results: [{ index: 0, finalOutput: "sample" }] },
    result: { details: { results: [{ exitCode: 0, toolCalls: [{ field0: "sample" }] }] } },
    args: { field0: { field0: 0 }, field1: "sample" },
  });
});
