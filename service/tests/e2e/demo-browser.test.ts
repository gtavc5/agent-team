import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { formatBenchmarkTable, runDemoBrowserSuite } from "../../../scripts/dev/bench-demo";
import { WEB_DIR } from "../../../scripts/dev/browser-harness";
import { seedDemo } from "../../../scripts/dev/seed-demo";

function checkSeed({ baseDir: base, projectId, workspaces }: ReturnType<typeof seedDemo>) {
  const config = join(base, "config.toml");
  const project = join(base, "projects", projectId, "project.json");
  const index = join(base, "cache", "index.json");
  const projectsBefore = readFileSync(project, "utf8");
  const { workspaceIds } = JSON.parse(readFileSync(index, "utf8")) as { workspaceIds: string[] };
  expect(workspaceIds).toContain(workspaces.lead);
  expect(existsSync(join(base, ".agent-team"))).toBe(false);
  expect(existsSync(join(base, ".yaat"))).toBe(false);
  if (process.platform !== "win32") {
    expect(statSync(config).mode & 0o777).toBe(0o600);
    expect(statSync(join(base, "projects")).mode & 0o777).toBe(0o700);
    expect(statSync(join(base, "cache")).mode & 0o777).toBe(0o700);
  }
  expect(() => seedDemo(base, { quiet: true })).toThrow("seed an empty instance dir");
  expect(readFileSync(project, "utf8")).toBe(projectsBefore);
}

function checkBuildBoundaries() {
  const html = readFileSync(join(WEB_DIR, "index.html"), "utf8");
  const initial = [...html.matchAll(/(?:src|href)="\.\/assets\/([^"/]+\.js)"/g)].map((m) => m[1]);
  const assets = join(WEB_DIR, "assets");
  const entry = initial.find((name) => name.startsWith("index-"));
  expect(entry).toBeDefined();
  expect(statSync(join(assets, entry!)).size).toBeLessThan(400_000);
  expect(initial).toEqual(expect.arrayContaining([expect.stringMatching(/^markdown-vendor-/)]));
  const emitted = readdirSync(assets);
  for (const prefix of [
    "BoardPage",
    "UsageDashboard",
    "mermaidRenderer",
    "graphvizRenderer",
    "mermaid-parser",
    "elk-worker.min",
  ]) {
    expect(emitted.some((name) => name.startsWith(`${prefix}-`) && name.endsWith(".js"))).toBe(
      true,
    );
    expect(initial.some((name) => name.startsWith(`${prefix}-`))).toBe(false);
  }
  const wasm = emitted.find((name) => /^graphviz-[\w-]+\.wasm$/.test(name));
  expect(wasm).toBeDefined();
  const renderer = emitted.find((name) => name.startsWith("graphvizRenderer-"))!;
  expect(readFileSync(join(assets, renderer), "utf8")).toContain(wasm);
  expect(WebAssembly.validate(readFileSync(join(assets, wasm!)))).toBe(true);
}

// Full-stack Chromium Demo E2E + Performance Regression Gate.
// Runs against the real seeded demo (scripts/dev/seed-demo.ts), real Server +
// HostRegistry/LocalHost, real built dist/webview bundle, real headless
// Playwright Chromium, and the live Workspace 🎬 Replay Demo fixture.
//
// Calibrated against real Windows Server CI baselines (hydration 719ms,
// switchP95 142ms, boardOpen 151ms, replayP95Commit 29.5ms, heapAfter 13.1MB,
// heapDelta +0.9MB, domNodes 1550, serverRss 183MB): ~4x-5x latency headroom
// plus practical memory/DOM bounds so regressions are caught without flaking
// under laptop/CI CPU variance.
const CEILINGS = {
  hydrationMs: 3_500,
  workspaceSwitchP95Ms: 600,
  boardOpenMs: 750,
  replayP95CommitMs: 120,
  clientHeapAfterMb: 128,
  clientHeapDeltaMb: 32,
  clientDomNodesAfter: 4_500,
  serverRssMb: 400,
};

describe("full-stack Demo Browser E2E + Performance Benchmark", () => {
  it("drives all seeded Demo and Replay Demo journeys in Chromium within performance ceilings", async () => {
    const result = await runDemoBrowserSuite({ afterSeed: checkSeed });
    checkBuildBoundaries();
    console.log(`\n${formatBenchmarkTable(result)}\n`);

    expect(result.journeysVerified).toEqual([
      "archived-reply-file-links",
      "hydration-sidebar-archive-search",
      "workspace-switch-history-git-indicators",
      "side-panels-files-diff-asklines-agents",
      "board-objectives-graph-issues-notes",
      "replay-demo-cancel-desktop-and-mobile",
    ]);

    expect(result.consoleErrors, "unexpected browser console errors").toEqual([]);
    expect(result.pageErrors, "unexpected uncaught page errors").toEqual([]);
    expect(result.portClosed, "server port should be closed after teardown").toBe(true);

    const { metrics } = result;
    expect(metrics.desktopOverflowPx, "desktop 1280x800 horizontal overflow").toBeLessThanOrEqual(
      1,
    );
    expect(metrics.mobileOverflowPx, "mobile 390x844 horizontal overflow").toBeLessThanOrEqual(1);

    expect(metrics.hydrationMs).toBeLessThan(CEILINGS.hydrationMs);
    expect(metrics.workspaceSwitchP95Ms).toBeLessThan(CEILINGS.workspaceSwitchP95Ms);
    expect(metrics.boardOpenMs).toBeLessThan(CEILINGS.boardOpenMs);
    expect(metrics.replay.dispatchedFrames).toBe(metrics.replay.totalFrames);
    expect(metrics.replay.p95CommitMs).toBeLessThan(CEILINGS.replayP95CommitMs);
    expect(metrics.clientAfterReplay.jsHeapUsedMb).toBeLessThan(CEILINGS.clientHeapAfterMb);
    expect(metrics.clientHeapDeltaMb).toBeLessThan(CEILINGS.clientHeapDeltaMb);
    expect(metrics.clientAfterReplay.domNodes).toBeLessThan(CEILINGS.clientDomNodesAfter);
    expect(metrics.serverAfterReplay.rssMb).toBeLessThan(CEILINGS.serverRssMb);
  }, 120_000);
});
