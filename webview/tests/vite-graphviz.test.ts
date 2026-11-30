// @vitest-environment node
import { readFileSync } from "node:fs";
import { assert, expect, it, vi } from "vitest";
import config from "../vite.config";
import { graphvizWasmAsset } from "../vite.graphviz";

const paths = (file: string) => [`/repo/${file}`, `C:/repo/${file}`.replaceAll("/", "\\")];
const viz = "node_modules/@viz-js/viz/dist/viz.js";
it.each(paths(viz))("externalizes real Viz WASM for %s", (id) => {
  const source = readFileSync(new URL(`../../${viz}`, import.meta.url), "utf8");
  const emitFile = vi.fn(
    (_asset: { name: string; source: Uint8Array<ArrayBuffer> }) => "asset-ref",
  );
  const transform = graphvizWasmAsset().transform as (code: string, id: string) => { code: string };
  const { code } = transform.call({ emitFile }, source, id);
  expect(emitFile).toHaveBeenCalledOnce();
  const [asset] = emitFile.mock.calls[0];
  expect(asset).toMatchObject({ type: "asset", name: "graphviz.wasm" });
  expect(asset.source.byteLength).toBeGreaterThan(1_000_000);
  expect(WebAssembly.validate(asset.source)).toBe(true);
  expect(code).toContain("import.meta.ROLLUP_FILE_URL_asset-ref");
  expect(code).toContain('credentials:"same-origin"');
  expect(code).not.toContain("findWasmBinary(){return binaryDecode(");
});

it("matches each vendor group on Windows and POSIX", () => {
  const output = config.build?.rolldownOptions?.output;
  assert(output && !Array.isArray(output) && typeof output.codeSplitting === "object");
  const examples = {
    "react-vendor": "react",
    "markdown-vendor": "react-markdown",
    "syntax-highlight": "highlight.js",
    "mermaid-extras": "roughjs",
    "mermaid-parser": "@mermaid-js/parser",
  };
  for (const [name, pkg] of Object.entries(examples)) {
    const test = output.codeSplitting.groups?.find((group) => group.name === name)?.test;
    assert(test instanceof RegExp, `Missing matcher for ${name}`);
    for (const path of paths(`node_modules/${pkg}/index.js`)) expect(path).toMatch(test);
  }
});
