import { configDefaults, defineConfig } from "vitest/config";
import { parseCLI } from "vitest/node";

// Service unit, snapshot, and behavioral tests; E2E suites run via vitest.e2e.config.mjs
// and webview has its own vitest setup (jsdom + browser).
const unit = {
  include: ["tests/**/*.test.{ts,mjs}"],
  tags: [
    { name: "mixed-tier", description: "Run only explicitly tagged tests from this file in Fast" },
    { name: "fast", description: "A Fast regression in a mixed-tier file" },
    { name: "shutdown-stress", description: "Orphan and leak stress for local Slow runs" },
    {
      name: "offline-migration",
      description: "Requires no running YAAT or deploy process on Windows",
    },
  ],
  exclude: [...configDefaults.exclude, "tests/e2e/**"],
  // Wake-up times render as local clock times in the snap transcripts.
  env: { TZ: "UTC" },
};
const foreground = "tests/unit/instance-layout.test.ts";
// Windows migration rejects any foreground YAAT process, even in another checkout.
function windowsProjects() {
  // Vitest does not forward CLI exclusions to inline projects.
  const cli = parseCLI(["vitest", ...process.argv.slice(2)]).options;
  const exclude = [...unit.exclude, ...(cli.exclude ?? [])];
  const config = { ...unit, exclude };
  // Vitest 5 otherwise merges the root include glob into both projects.
  return [
    { extends: false, test: { ...config, name: "unit", exclude: [...exclude, foreground] } },
    {
      extends: false,
      test: { ...config, name: "foreground", include: [foreground], sequence: { groupOrder: 1 } },
    },
  ];
}
export default defineConfig({
  test: { ...unit, projects: process.platform === "win32" ? windowsProjects() : undefined },
});
