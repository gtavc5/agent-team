import { buildSync } from "esbuild";
import { resolve } from "node:path";

// Vite can also load the HTTP server in a browser-like test realm. Compile
// both entry points in the build process, never in the consuming JS realm.
export const previewProgramModule =
  /[\\/](previewRuntime\.ts\?program|server[\\/]http[\\/]preview-program\.ts)$/;

// The sandbox cannot load modules. Inline exactly the same standalone browser
// program into file responses and snippets, never the enclosing bundle's helpers.
export function bundlePreview(root: string) {
  const result = buildSync({
    absWorkingDir: root,
    entryPoints: ["webview/src/media/previewRuntime.ts"],
    bundle: true,
    format: "iife",
    platform: "browser",
    target: "es2022",
    write: false,
    metafile: true,
    minify: true,
  });
  return {
    source: result.outputFiles[0].text,
    inputs: Object.keys(result.metafile.inputs).map((file) => resolve(root, file)),
  };
}
