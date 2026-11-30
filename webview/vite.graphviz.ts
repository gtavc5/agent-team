import vm from "node:vm";
import type { Plugin } from "vite";

const EMBEDDED_WASM = /function findWasmBinary\(\)\{return binaryDecode\(('(?:\\.|[^'\\])*')\)\}/s;

/** Replace Viz's inline byte string with a bundled, same-origin asset. */
export function externalizeGraphvizWasm(
  code: string,
  emit: (bytes: Uint8Array) => string,
): string | null {
  const match = EMBEDDED_WASM.exec(code);
  if (!match) return null;
  // Evaluate only the quoted literal from the pinned Viz package. Its own
  // binaryDecode maps each Latin-1 code unit back to the original WASM byte.
  const encoded = vm.runInNewContext(match[1], {}, { timeout: 1000 }) as string;
  const bytes = Uint8Array.from(encoded, (char) => char.charCodeAt(0) & 0xff);
  if (!WebAssembly.validate(bytes))
    throw new Error("@viz-js/viz contains an invalid embedded WASM module");
  const reference = emit(bytes);
  return code.replace(
    EMBEDDED_WASM,
    `function findWasmBinary(){return fetch(import.meta.ROLLUP_FILE_URL_${reference},{credentials:"same-origin"}).then(response=>{if(!response.ok)throw new Error("Graphviz WASM failed to load: "+response.status);return response.arrayBuffer()})}`,
  );
}

export function graphvizWasmAsset(): Plugin {
  let reference = "";
  return {
    name: "graphviz-wasm-asset",
    apply: "build",
    transform(code, id) {
      if (
        !/[\\/]node_modules[\\/]@viz-js[\\/]viz[\\/](?:dist[\\/]viz|lib[\\/]backend)\.js$/.test(id)
      )
        return;
      const transformed = externalizeGraphvizWasm(code, (bytes) => {
        reference ||= this.emitFile({
          type: "asset",
          name: "graphviz.wasm",
          source: bytes,
        });
        return reference;
      });
      // A changed upstream layout must fail closed rather than restore the
      // monolithic JavaScript chunk or silently skip the renderer.
      if (!transformed) throw new Error(`Could not extract @viz-js/viz WASM from ${id}`);
      return { code: transformed, map: null };
    },
  };
}
