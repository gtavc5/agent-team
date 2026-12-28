import { playwright } from "@vitest/browser-playwright";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

import { elkWorkerAlias } from "./vite.elk.ts";
import { previewProgram } from "./vite.preview.ts";

export default defineConfig({
  plugins: [react(), elkWorkerAlias(), previewProgram()],
  optimizeDeps: {
    include: [
      "hast-util-to-jsx-runtime",
      "mdast-util-gfm",
      "micromark-extension-gfm",
      "react-dom/client",
      "remark-cjk-friendly/parseOnly",
    ],
  },
  test: {
    include: ["tests/browser/**/*.browser.test.{ts,tsx}"],
    // Bind an ephemeral IPv4 loopback port so browser runs can overlap.
    api: { host: "127.0.0.1", port: 0 },
    browser: {
      enabled: true,
      headless: true,
      provider: playwright(),
      instances: [{ browser: "chromium" }],
    },
  },
});
