import { mkdtempDisposableSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import assert from "node:assert/strict";
import { test } from "node:test";
import { tmpdir } from "node:os";
import { ImportBoundaries } from "./import-boundaries.ts";
import { importSpecifiers, resolveSource } from "./source-syntax.ts";

function check(files: Record<string, string>) {
  using dir = mkdtempDisposableSync(join(tmpdir(), "yaat-imports-"));
  const repo = dir.path;
  const graph = new ImportBoundaries(repo);
  for (const [name, source] of Object.entries(files)) {
    const file = join(repo, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, source);
  }
  for (const name of Object.keys(files)) {
    const file = join(repo, name);
    for (const specifier of importSpecifiers(file, readFileSync(file, "utf8"))) {
      const dep = resolveSource(file, specifier, repo);
      if (!dep) throw Error("Unresolved fixture import: " + specifier);
      graph.add(file, dep);
    }
  }
  graph.check();
}

void test("rejects a nested package cycle even when the individual files form a DAG", () => {
  const files = {
    "service/src/usage/context/pi/reader.ts": 'import type { Row } from "../ledger/types.js";',
    "service/src/usage/context/ledger/types.ts": "export type Row = string;",
    "service/src/usage/context/ledger/index.ts": 'export * from "../pi/query";',
    "service/src/usage/context/pi/query.ts": "export const query = 1;",
  };
  assert.throws(() => check(files), /Package cycle.*context: ledger, pi/);
  check({ ...files, "service/src/usage/context/ledger/index.ts": 'export * from "./types";' });
});

void test("ACP quarantine covers dynamic imports, shared exports, and proxy type references", () => {
  const provider = { "service/src/acp-provider/index.ts": "export const id=1;" };
  const source = 'void import("../../acp-provider");';
  check({ ...provider, "service/src/session/acp/adapter.ts": source });
  assert.throws(
    () => check({ ...provider, "service/src/session/acp/other.ts": source }),
    /ACP quarantine/,
  );
  assert.throws(
    () =>
      check({ ...provider, "shared/exports.ts": 'export * from "../service/src/acp-provider";' }),
    /ACP quarantine/,
  );
  assert.throws(
    () =>
      check({
        "service/src/acp-proxy/metrics.ts": "export type Health=string;",
        "service/src/session/types.ts": 'type H=import("../acp-proxy/metrics").Health;',
      }),
    /ACP quarantine/,
  );
});

void test("detects a cycle spanning production source roots", () => {
  assert.throws(
    () =>
      check({
        "shared/workspace-types.ts":
          'export type {AgentState} from "../service/src/workspace/types"; export type WireMessage = string;',
        "service/src/workspace/types.ts":
          'import type {WireMessage} from "../../../shared/workspace-types";export type AgentState = WireMessage[];',
      }),
    /Package cycle.*service, shared/,
  );
});

for (const [from, to] of [
  ["service/src", "webview/src"],
  ["webview/src", "service/src"],
  ["shared", "service/src"],
  ["shared", "webview/src"],
]) {
  void test(`rejects a one-way type import from ${from} to ${to}`, () => {
    const root = from === "shared" ? ".." : "../..";
    const files = {
      [`${from}/consumer.ts`]: `import type { Row } from "${root}/${to}/types";`,
      [`${to}/types.ts`]: "export type Row = string;",
    };
    assert.throws(() => check(files), /Cross-root import/);
    const pkg = "agent-team-" + to.split("/")[0];
    files[`${from}/consumer.ts`] = `export type {Row} from "${pkg}/src/types";`;
    assert.throws(() => check(files), /Cross-root import/);
  });
}
