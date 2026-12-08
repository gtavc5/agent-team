// Offline production-bundle benchmark. See service/tests/corpus/README.md.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { resolveInstanceDir } from "../../service/src/storage/layout";
import { INACTIVE_TRANSCRIPT_BUDGET } from "../../webview/src/state/transcriptRetention";
import {
  browserViewport,
  ensureWebviewBuilt,
  isolateBenchmarkRuntime,
  launchChromium,
  loopbackOrigin,
  onShutdownSignal,
  openProfilePage,
  removeTempDir,
  round,
  sampleCdpMemory,
  startLoopbackServer,
} from "./browser-harness";
import {
  extractAnonymizedWorkspace,
  fixtures,
  messageId,
  seedAnonymizedWorkspace,
  seedHeavyTranscript,
  type Fixture,
} from "./bench-heavy-transcript-seed";
import { isScriptMain, REPO_ROOT } from "./script-paths.mjs";
import { seedGit } from "./seed-corpus";

const tail = (ws: Fixture) => `#msg-${messageId(ws, ws.count - 1)}`;

export interface HeavyBenchmarkOptions {
  dryRun: boolean;
  workspace?: string;
  baseDir?: string;
}

const USAGE =
  "Usage: npm run bench:heavy -- [--dry-run] [--workspace <id> [--base-dir <yaat-dir>]]";

export function parseHeavyArgs(args: string[]): HeavyBenchmarkOptions {
  let dryRun = false;
  let workspace: string | undefined;
  let baseDir: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--dry-run") dryRun = true;
    else if (arg === "--workspace" && args[i + 1]) workspace = args[++i];
    else if (arg === "--base-dir" && args[i + 1]) baseDir = args[++i];
    else throw new Error(USAGE);
  }
  if (baseDir && !workspace) throw new Error(USAGE);
  return { dryRun, workspace, baseDir };
}

function pageTargets(count: number): Array<{ loaded: number; anchorSeq: number }> {
  const targets: Array<{ loaded: number; anchorSeq: number }> = [];
  for (let prev = 50; prev < Math.min(150, count); prev += 50) {
    targets.push({ loaded: Math.min(prev + 50, count), anchorSeq: Math.max(0, count - prev) });
  }
  return targets;
}

async function run(base: string, options: HeavyBenchmarkOptions, signal: AbortSignal) {
  const webDir = join(base, "webview");
  const callerCwd = process.env.INIT_CWD ?? process.cwd();
  const extracted = options.workspace
    ? extractAnonymizedWorkspace(
        resolveInstanceDir(
          options.baseDir ?? process.env.AGENT_TEAM_BASE_DIR ?? join(homedir(), ".yaat"),
          callerCwd,
        ),
        options.workspace,
        join(base, "anonymized-workspace.jsonl"),
      )
    : undefined;

  if (!options.dryRun) {
    assert(
      !existsSync(join(REPO_ROOT, "webview/public/replay.jsonl")),
      "Remove the local replay capture from webview/public before benchmarking",
    );
    ensureWebviewBuilt(true, true, webDir);
  }
  isolateBenchmarkRuntime(base);
  const revision = seedGit("-C", REPO_ROOT, "rev-parse", "--short", "HEAD").toString().trim();

  let primary: Fixture;
  let secondary: Fixture | undefined;
  let light: Fixture;
  let fixture: Record<string, number>;
  if (extracted) {
    const seeded = seedAnonymizedWorkspace(base, extracted.workspace);
    primary = seeded.primary;
    light = seeded.light;
    fixture = seeded.stats;
  } else {
    [primary, secondary, light] = fixtures;
    const stats = seedHeavyTranscript(base);
    assert.deepEqual([stats.workspaces, stats.active, stats.messages], [93, 8, 1902]);
    assert(stats.storedBytes > 40 * 1024 ** 2 && stats.summaryBytes < stats.storedBytes / 5);
    fixture = stats;
  }

  // Deliver a pending shutdown signal after the synchronous build and seed.
  await new Promise<void>((resolve) => setImmediate(resolve));
  signal.throwIfAborted();
  const modeMeta = extracted
    ? { mode: "workspace" as const, redactedBytes: extracted.redactedBytes }
    : {};
  if (options.dryRun) return { revision, ...modeMeta, fixture, dryRun: true };

  const server = await startLoopbackServer(base, webDir);
  try {
    const origin = loopbackOrigin(await server.listening);
    signal.throwIfAborted();
    const browser = await launchChromium({
      args: ["--disable-background-networking"],
      handleSIGINT: false,
      handleSIGTERM: false,
    });
    const interrupt = () => {
      void browser.close().catch(() => {});
    };
    signal.addEventListener("abort", interrupt, { once: true });
    try {
      signal.throwIfAborted();
      const context = await browser.newContext({
        viewport: browserViewport,
        serviceWorkers: "block",
      });
      let externalRequests = 0;
      await context.route(
        (url) => url.origin !== origin,
        (route) => {
          externalRequests++;
          return route.abort();
        },
      );
      const socketOrigin = origin.replace(/^http:/, "ws:");
      await context.routeWebSocket(
        (url) => url.origin !== socketOrigin,
        (ws) => {
          externalRequests++;
          void ws.close();
        },
      );
      const { page, cdp, consoleErrors, pageErrors } = await openProfilePage(context);
      page.setDefaultTimeout(20_000);
      const chat = page.locator(".messages");
      const list = chat.locator(".messages-content");
      const sample = async (label: string, loaded: number) => {
        await chat
          .locator(`.messages-content[data-loaded-messages="${loaded}"]`)
          .waitFor({ state: "attached" });
        const mounted = await chat.locator(".message").count();
        const inactivePayloadBytes = Number(
          await list.getAttribute("data-inactive-transcript-bytes"),
        );
        assert(mounted > 0 && mounted <= 45, `Mounted ${mounted} out of ${loaded} loaded messages`);
        assert(
          inactivePayloadBytes <= INACTIVE_TRANSCRIPT_BUDGET,
          "Expendable inactive history exceeded its budget",
        );
        return { label, loaded, mounted, inactivePayloadBytes, ...(await sampleCdpMemory(cdp)) };
      };
      const ready = async (ws: Fixture) => {
        await chat.locator(tail(ws)).waitFor({ state: "attached" });
        await page.evaluate(
          () =>
            new Promise<void>((resolve) =>
              requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
            ),
        );
      };
      const select = async (ws: Fixture) => {
        await page.locator(".sidebar").getByText(ws.name, { exact: true }).click();
        await ready(ws);
      };
      const pageOlder = async (ws: Fixture) => {
        const targets = pageTargets(ws.count);
        for (const { loaded, anchorSeq } of targets) {
          await chat.evaluate((el) => {
            el.scrollTop = 0;
          });
          const anchor = `#msg-${messageId(ws, anchorSeq)}`;
          await list
            .and(chat.locator(`[data-loaded-messages="${loaded}"]`))
            .locator(anchor)
            .waitFor({ state: "attached" });
        }
        return targets.at(-1)?.loaded;
      };
      const start = performance.now();
      await page.goto(origin, { waitUntil: "domcontentloaded" });
      await ready(primary);
      const coldNavigationMs = round(performance.now() - start);
      const curve = [await sample("primary initial", Math.min(50, primary.count))];
      const switchMs = [];
      for (let i = 0; i < 3; i++) {
        await select(light);
        const t0 = performance.now();
        await select(primary);
        switchMs.push(round(performance.now() - t0));
      }
      const primaryPaged = await pageOlder(primary);
      if (primaryPaged !== undefined) curve.push(await sample("primary paged", primaryPaged));
      if (secondary) {
        await select(secondary);
        const secondaryPaged = await pageOlder(secondary);
        if (secondaryPaged !== undefined)
          curve.push(await sample("secondary paged, primary inactive", secondaryPaged));
      }
      await select(light);
      curve.push(
        await sample(
          secondary ? "light, both leads inactive" : "light, primary inactive",
          light.count,
        ),
      );
      signal.throwIfAborted();
      assert.equal(externalRequests, 0, "Browser tried to make an external request");
      assert.deepEqual(consoleErrors, []);
      assert.deepEqual(pageErrors, []);
      return {
        revision,
        ...modeMeta,
        browser: browser.version(),
        fixture,
        coldNavigationMs,
        switchMs,
        curve,
      };
    } finally {
      signal.removeEventListener("abort", interrupt);
      await browser.close();
    }
  } finally {
    await server.close();
  }
}

if (isScriptMain("bench-heavy-transcript.ts")) {
  const options = parseHeavyArgs(process.argv.slice(2));
  const base = mkdtempSync(join(tmpdir(), "yaat-heavy-transcript-"));
  const abort = new AbortController();
  const offSignal = onShutdownSignal(() => abort.abort(new Error("Benchmark interrupted")));
  const report = console.log.bind(console);
  console.log = console.error.bind(console);
  try {
    report(JSON.stringify(await run(base, options, abort.signal), null, 2));
  } finally {
    offSignal();
    removeTempDir(base);
  }
}
