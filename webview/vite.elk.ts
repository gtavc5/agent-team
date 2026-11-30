import { fileURLToPath } from "node:url";
import type { Plugin } from "vite";

export function elkWorkerAlias(): Plugin {
  const bundled = "elkjs/lib/elk.bundled.js";
  return {
    name: "elk-worker-alias",
    config: () => ({
      resolve: {
        alias: {
          [bundled]: fileURLToPath(new URL("./src/chat/elkWorkerBridge.ts", import.meta.url)),
        },
      },
      // Keep the bridge's ?url import in Vite's asset pipeline, even when
      // Rolldown prebundles Mermaid in dev or Vitest browser mode.
      optimizeDeps: { exclude: [bundled], include: ["elkjs/lib/elk-api.js"] },
    }),
  };
}
