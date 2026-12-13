import { configDefaults, defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";

import { elkWorkerAlias } from "./vite.elk.ts";

export default defineConfig({
  plugins: [react(), elkWorkerAlias()],
  test: {
    environment: "jsdom",
    // Use jsdom storage, not Node's experimental global localStorage.
    execArgv: ["--no-experimental-webstorage"],
    // Required for @testing-library/react's automatic DOM cleanup between tests.
    globals: true,
    tags: [
      { name: "mixed-tier", description: "Fast selects tagged cases in this file" },
      { name: "fast", description: "A Fast regression in a mixed-tier file" },
      { name: "history-stress", description: "Large transcript paging for Slow and CI" },
    ],
    include: ["tests/**/*.test.{ts,tsx}"],
    exclude: [...configDefaults.exclude, "tests/browser/**"],
    // jsdom needs the rendered ranking layout to compute accessible button names.
    css: { include: [/UsageOverview\.css$/] },
  },
});
