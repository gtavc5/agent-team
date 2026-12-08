import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempDisposableSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const require = createRequire(import.meta.url);

test("lint keeps project boundaries, native Hooks and precise suppressions", () => {
  using fixture = mkdtempDisposableSync(join(tmpdir(), "yaat-lint-"));
  const cwd = fixture.path;
  const put = (name, text) => {
    const path = join(cwd, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  };
  copyFileSync(new URL("../../.oxlintrc.json", import.meta.url), join(cwd, ".oxlintrc.json"));
  // Oxlint resolves the type-aware helper from the lint root.
  const modules = fileURLToPath(new URL("../../node_modules", import.meta.url));
  symlinkSync(modules, join(cwd, "node_modules"), "junction");
  for (const [path, include] of [
    ["tsconfig.json", ["scripts", "service/tests/snap"]],
    ["service/tsconfig.json", ["src"]],
    ["webview/tsconfig.json", ["src", "vite.config.ts", "vitest.browser.config.ts"]],
  ]) {
    put(path, JSON.stringify({ compilerOptions: { jsx: "react-jsx" }, include }));
  }
  const floating = "export function floating() { Promise.resolve(42); }\n";
  const typed = [
    "scripts/types.ts",
    "service/src/types.ts",
    "service/tests/snap/types.ts",
    "webview/src/types.ts",
  ];
  for (const path of [...typed, "webview/vite.config.ts", "webview/vitest.browser.config.ts"])
    put(path, floating);
  put("scripts/plain.mjs", floating + "const unused = 1;\n");
  put("scripts/variables.ts", "const typeOnly = 1;\nexport type Value = typeof typeOnly;\n");
  for (const dir of [".yaat", "dist"]) put(`${dir}/private.ts`, "const unused = 1;\n");
  const hooks = `
import { useEffect, useState } from "react";
export function App({ enabled }: { enabled: boolean }) {
  if (enabled) useState(1);
  useEffect(() => console.log(enabled), []);
  // oxlint-disable-next-line react/exhaustive-deps
  useEffect(() => console.log(enabled), []);
}
`;
  put("webview/src/hooks.tsx", hooks);
  put("scripts/hooks.tsx", hooks.replace(/  \/\/ oxlint-disable-next-line.*\n/, ""));
  put(
    "scripts/directives.ts",
    `
// oxlint-disable-next-line typescript/no-floating-promises
Promise.resolve(42);
// oxlint-disable-next-line typescript/no-floating-promises
void Promise.resolve(42);
`,
  );

  const manifest = require.resolve("oxlint/package.json");
  const cli = join(dirname(manifest), require(manifest).bin.oxlint);
  const { error, status, stdout, stderr } = spawnSync(
    process.execPath,
    [cli, "--type-aware", "--format=json"],
    { cwd, encoding: "utf8", timeout: 20_000 },
  );
  assert.ifError(error);
  assert.equal(status, 1, stderr || stdout);
  assert.match(stdout.trim(), /^\{/, stderr || stdout);
  const { diagnostics } = JSON.parse(stdout);
  assert.deepEqual(
    diagnostics
      .map(
        ({ filename, code, severity, message }) =>
          `${filename.replaceAll("\\", "/")} ${code ?? message.split(" (")[0]} ${severity}`,
      )
      .sort(),
    [
      ...typed.map((path) => `${path} typescript(no-floating-promises) error`),
      "scripts/directives.ts Unused oxlint-disable directive error",
      "scripts/plain.mjs eslint(no-unused-vars) error",
      "scripts/variables.ts eslint(no-unused-vars) error",
      "webview/src/hooks.tsx react-hooks(exhaustive-deps) warning",
      "webview/src/hooks.tsx react-hooks(rules-of-hooks) error",
    ].sort(),
  );
});
