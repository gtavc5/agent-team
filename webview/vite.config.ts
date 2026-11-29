import * as fs from "fs";
import * as path from "path";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { bundleBudget } from "./vite.budget";
import { elkWorkerAlias } from "./vite.elk";
import { graphvizWasmAsset } from "./vite.graphviz";

const outDir = "../dist/webview";

export default defineConfig({
  plugins: [
    react(),
    graphvizWasmAsset(),
    elkWorkerAlias(),
    bundleBudget(),
    (() => {
      let resolvedOutDir = "";
      return {
        // public/replay.jsonl is a local capture for `npm run dev -- ?replay`
        // (real session transcripts); it must never reach the served bundle.
        name: "drop-replay-log",
        apply: "build" as const,
        configResolved(config: { root: string; build: { outDir: string } }) {
          resolvedOutDir = path.resolve(config.root, config.build.outDir);
        },
        closeBundle() {
          fs.rmSync(path.join(resolvedOutDir, "replay.jsonl"), { force: true });
        },
      };
    })(),
  ],
  base: "./",
  // The KaTeX stylesheet and the renderer rehype-katex bundles must be one
  // version: npm installs a copy per dependent.
  resolve: { dedupe: ["katex"] },
  build: {
    outDir,
    emptyOutDir: true,
    // @mermaid-js/parser's Langium monolith (mermaid#6015); revisit in v13.
    // bundleBudget still enforces 500 kB for every other minified chunk.
    chunkSizeWarningLimit: 700,
    // Inlined, the font's small slices would load with the stylesheet
    // whether a page shows their characters or not.
    assetsInlineLimit: (file) => (file.endsWith(".woff2") ? false : undefined),
    rollupOptions: {
      output: {
        onlyExplicitManualChunks: true,
        manualChunks(id, { getModuleInfo }) {
          const name = /node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(id)?.[1];
          if (!name) return;
          // Group Mermaid's static core dependencies by their importer, not
          // upstream's generated filenames. Diagram-specific imports stay lazy.
          if (
            name === "mermaid" &&
            getModuleInfo(id)?.importers.some((parent) => parent.endsWith("/mermaid.core.mjs"))
          ) {
            return "mermaid-core-shared";
          }
          if (name === "react" || name === "react-dom" || name === "scheduler") {
            return "react-vendor";
          }
          if (name === "highlight.js" || name === "lowlight") return "syntax-highlight";
          if (name === "marked" || name === "roughjs") return "mermaid-extras";
          if (name === "@mermaid-js/parser") return "mermaid-parser";
          if (
            name === "react-markdown" ||
            name === "remark-parse" ||
            name === "remark-rehype" ||
            name === "remark-gfm" ||
            name === "remark-cjk-friendly" ||
            (name.startsWith("mdast-util-") && name !== "mdast-util-math") ||
            (name.startsWith("micromark") && name !== "micromark-extension-math") ||
            name.startsWith("unist-util-") ||
            [
              "bail",
              "ccount",
              "comma-separated-tokens",
              "decode-named-character-reference",
              "devlop",
              "escape-string-regexp",
              "estree-util-is-identifier-name",
              "extend",
              "get-east-asian-width",
              "hast-util-to-jsx-runtime",
              "hast-util-whitespace",
              "html-url-attributes",
              "inline-style-parser",
              "is-plain-obj",
              "longest-streak",
              "markdown-table",
              "property-information",
              "space-separated-tokens",
              "style-to-js",
              "style-to-object",
              "trim-lines",
              "trough",
              "unified",
              "vfile",
              "vfile-message",
            ].includes(name)
          ) {
            return "markdown-vendor";
          }
        },
      },
    },
  },
});
