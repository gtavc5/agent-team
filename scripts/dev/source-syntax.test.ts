import assert from "node:assert/strict";
import { mkdirSync, mkdtempDisposableSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { importSpecifiers, resolveSource } from "./source-syntax.ts";

const imports = `
  import { member } from './import.js';
  export { member } from './export.js';
  export * from './star.js';
  type T = import('./types.js').T;
  const lazy = import('./lazy.js');
  const example = "import('./fake')";
  const template = import(\`./template.js\`);
`;

void test("finds static, re-exported, dynamic and type imports without scanning strings", () => {
  const expected = [
    "./import.js",
    "./export.js",
    "./star.js",
    "./types.js",
    "./lazy.js",
    "./template.js",
  ];
  assert.deepEqual(importSpecifiers("view.tsx", imports), expected);
  const legacy = "import adapter = require('./adapter.cjs'); require('./legacy'); require(name);";
  assert.deepEqual(importSpecifiers("server.ts", imports + legacy, true), [
    ...expected,
    "./adapter.cjs",
    "./legacy",
  ]);
  assert.throws(() => importSpecifiers("view.tsx", "import(name)"), /Nonliteral import/);
  assert.throws(() => importSpecifiers("view.tsx", "import(`./${name}`)"), /Nonliteral import/);
});

void test("resolves the source edges of both import guards", () => {
  using fixture = mkdtempDisposableSync(join(tmpdir(), "yaat-source-"));
  for (const name of [
    "target.ts",
    "target.js",
    "module.mts",
    "legacy.cts",
    "dir/index.ts",
    "dir.ts",
    "other.js",
    "other/index.ts",
    "pkg/index.ts",
    "pkg/entry.ts",
    "pkg/package.json",
    "style.css",
  ]) {
    const path = join(fixture.path, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, name.endsWith(".json") ? '{"main":"entry.js"}' : "");
  }
  const from = join(fixture.path, "main.ts");
  for (const [specifier, expected] of [
    ["./target.js", "target.ts"],
    ["./module.mjs", "module.mts"],
    ["./legacy.cjs", "legacy.cts"],
    ["./dir/", "dir/index.ts"],
    ["./dir", "dir.ts"],
    ["./pkg", "pkg/entry.ts"],
  ]) {
    assert.equal(resolveSource(from, specifier), join(fixture.path, expected));
  }
  assert.equal(resolveSource(from, "./other"), join(fixture.path, "other.js"));
  assert.equal(resolveSource(from, "./other", true), join(fixture.path, "other/index.ts"));
  for (const [file, specifier] of [
    ["dir/main.ts", "."],
    ["dir/main.ts", "./."],
    ["dir/sub/main.ts", ".."],
  ]) {
    assert.equal(
      resolveSource(join(fixture.path, file), specifier),
      join(fixture.path, "dir/index.ts"),
    );
  }
  for (const specifier of ["./missing", "./style.css", "vitest"])
    assert.equal(resolveSource(from, specifier), undefined);
});
