// @vitest-environment node
import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { externalizeGraphvizWasm, graphvizWasmAsset } from "../vite.graphviz";

it("emits Viz's real WASM as a same-origin asset instead of inline JavaScript", () => {
  const url = new URL("../../node_modules/@viz-js/viz/dist/viz.js", import.meta.url);
  const source = readFileSync(url, "utf8");
  const emit = vi.fn((_bytes: Uint8Array) => "test-reference");
  const transformed = externalizeGraphvizWasm(source, emit);

  expect(transformed).not.toBeNull();
  expect(emit).toHaveBeenCalledOnce();
  const bytes = emit.mock.calls[0][0];
  expect(bytes.byteLength).toBeGreaterThan(1_000_000);
  expect([...bytes.slice(0, 4)]).toEqual([0, 97, 115, 109]);
  expect(WebAssembly.validate(bytes as Uint8Array<ArrayBuffer>)).toBe(true);
  expect(transformed).toContain("import.meta.ROLLUP_FILE_URL_test-reference");
  expect(transformed).toContain('credentials:"same-origin"');
  expect(transformed).not.toContain("findWasmBinary(){return binaryDecode(");
});

it("uses Rollup's content-hashed asset name for the WASM URL", () => {
  const plugin = graphvizWasmAsset();
  const emitFile = vi.fn((_asset: { name: string; source: Uint8Array }) => "hashed-reference");
  const transform = plugin.transform as unknown as (
    this: { emitFile: typeof emitFile },
    code: string,
    id: string,
  ) => { code: string };
  const binary = String.fromCharCode(0, 97, 115, 109, 1, 0, 0, 0);
  const context = { emitFile, transform };
  const code = `function findWasmBinary(){return binaryDecode('${binary}')}`;
  const output = context.transform(code, "/repo/node_modules/@viz-js/viz/dist/viz.js");
  const asset = emitFile.mock.calls[0][0];
  expect(asset).toMatchObject({ type: "asset", name: "graphviz.wasm" });
  expect(asset.source).toBeInstanceOf(Uint8Array);
  expect(output.code).toContain("import.meta.ROLLUP_FILE_URL_hashed-reference");
});
