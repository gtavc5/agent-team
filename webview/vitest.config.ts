import { configDefaults, defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";

import { elkWorkerAlias } from "./vite.elk.ts";
import { previewProgram } from "./vite.preview.ts";

export default defineConfig({
  plugins: [react(), elkWorkerAlias(), previewProgram()],
  test: {
    environment: "jsdom",
    // Use jsdom storage, not Node's experimental global localStorage.
    execArgv: ["--no-experimental-webstorage"],
    // Required for @testing-library/react's automatic DOM cleanup between tests.
    globals: true,
    tags: [
      { name: "mixed-tier", description: "Fast selects tagged cases in this file" },
      { name: "fast", description: "A Fast regression in a mixed-tier file" },
    ],
    include: ["tests/**/*.test.{ts,tsx}"],
    exclude: [...configDefaults.exclude, "tests/browser/**"],
    // jsdom needs the rendered ranking layout to compute accessible button names.
    css: { include: [/UsageOverview\.css$/] },
  },
});
