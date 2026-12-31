import assert from "node:assert/strict";
import { mkdtempDisposableSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { writeJsonl } from "./capture-io.ts";
import { sanitizer } from "./capture-pi.ts";
import { createJourneySanitizer } from "./capture-pi-journeys.ts";

void test("a private JSONL capture is owner-only and cannot overwrite an existing file", () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "yaat-capture-tooling-"));
  const file = join(dir.path, "capture.jsonl");
  const options = { flag: "wx", mode: 0o600 };
  writeJsonl(file, [{ private: true }], options);
  if (process.platform !== "win32") assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.throws(() => writeJsonl(file, [], options), { code: "EEXIST" });
  assert.equal(readFileSync(file, "utf8"), '{"private":true}\n');
});

void test("foreground timeout redaction preserves observed counters only at reviewed paths", () => {
  const clean = sanitizer(undefined, { foregroundTimeout: true });
  const record = {
    partialResult: {
      details: {
        results: [{ exitCode: 7, toolCalls: [{ expandedText: "hold_fixture private" }] }],
      },
    },
    args: { progress: { lastActivityAt: 987654321 }, futureField: "/private/path" },
  };
  assert.deepEqual(clean(record), {
    partialResult: {
      details: { results: [{ exitCode: 7, toolCalls: [{ expandedText: "hold_fixture" }] }] },
    },
    args: { progress: { lastActivityAt: 0 }, field1: "sample" },
  });
  assert.deepEqual(sanitizer()(record), {
    partialResult: { details: { results: [{ exitCode: 0, toolCalls: [{ field0: "sample" }] }] } },
    args: { field0: { field0: 0 }, field1: "sample" },
  });
});

void test("journey sanitizer scrubs dynamic object keys containing UUIDs or host paths", () => {
  const san = createJourneySanitizer(["/Users/sentinel/tmp-capture"]);
  const input = {
    nested: {
      "12345678-1234-4123-8123-123456789abc": {
        "/Users/sentinel/private/file.ts": "value",
      },
    },
  };
  const out = JSON.stringify(san.walk(input));
  assert.equal(out.includes("12345678-1234-4123-8123-123456789abc"), false);
  assert.equal(out.includes("/Users/sentinel"), false);
});
