import { mkdtempSync, realpathSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  chromium,
  type Browser,
  type BrowserContextOptions,
  type ConsoleMessage,
  type Page,
} from "playwright";
import { afterAll, expect } from "vitest";
import { ensureWebviewBuilt } from "../../../scripts/dev/browser-harness";
import { seedDemo, type SeedDemoResult } from "../../../scripts/dev/seed-demo";
import { Server } from "../../src/server/server";
import { closeHistory } from "../../src/workspace/state";

type Prepare = (dir: string, seed: SeedDemoResult) => void;
type PageOptions = BrowserContextOptions & {
  timeout: number;
  ignoreConsoleError?: (message: ConsoleMessage, origin: string) => boolean;
};

let sharedBrowser: Promise<Browser> | undefined;

async function acquireBrowser(): Promise<Browser> {
  if (sharedBrowser) {
    const existing = await sharedBrowser.catch(() => undefined);
    if (existing?.isConnected()) return existing;
    sharedBrowser = undefined;
  }
  sharedBrowser = chromium.launch();
  return sharedBrowser;
}

afterAll(async () => {
  const browser = await sharedBrowser?.catch(() => undefined);
  sharedBrowser = undefined;
  await browser?.close();
});

export interface DemoFixture {
  dir: string;
  seed: SeedDemoResult;
  server: Server;
  origin: string;
  withPage(options: PageOptions, run: (page: Page) => Promise<void>): Promise<void>;
  close(): Promise<void>;
}

export async function startDemoFixture(prefix: string, prepare?: Prepare): Promise<DemoFixture> {
  ensureWebviewBuilt();
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  const previousHost = process.env.AGENT_TEAM_HOST;
  let server: Server | undefined;
  let origin: string;
  let seed: SeedDemoResult;
  try {
    seed = seedDemo(dir, { quiet: true, writeConfig: true, lightweightRepo: true });
    prepare?.(dir, seed);
    closeHistory(dir);
    process.env.AGENT_TEAM_HOST = "127.0.0.1";
    server = new Server(0, dir, join(__dirname, "../../../dist/webview"), undefined, seed.repo);
    origin = `http://127.0.0.1:${await server.listening}`;
  } catch (error) {
    try {
      await server?.close();
    } finally {
      closeHistory(dir);
      await rm(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
    }
    throw error;
  } finally {
    if (previousHost === undefined) delete process.env.AGENT_TEAM_HOST;
    else process.env.AGENT_TEAM_HOST = previousHost;
  }

  let closed = false;
  return {
    dir,
    seed,
    server,
    origin,
    async withPage({ timeout, ignoreConsoleError, ...options }, run) {
      const browser = await acquireBrowser();
      const context = await browser.newContext(options);
      try {
        const errors: string[] = [];
        context.on("page", (page) => {
          page.on("console", (message) => {
            if (message.type() === "error" && !ignoreConsoleError?.(message, origin))
              errors.push(message.text());
          });
          page.on("pageerror", (error) => errors.push(error.message));
        });
        const page = await context.newPage();
        page.setDefaultTimeout(timeout);
        await run(page);
        expect(errors, "Chromium errors").toEqual([]);
      } finally {
        await context.close();
      }
    },
    async close() {
      if (closed) return;
      closed = true;
      try {
        await server.close();
      } finally {
        closeHistory(dir);
        // A Git child can still hold its working directory after close() on Windows.
        await rm(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
      }
    },
  };
}

export async function runDemoJourney(
  prefix: string,
  options: PageOptions,
  run: (
    page: Page,
    fixture: { dir: string; seed: SeedDemoResult; server: Server; origin: string },
  ) => Promise<void>,
  prepare?: Prepare,
) {
  const fixture = await startDemoFixture(prefix, prepare);
  try {
    await fixture.withPage(options, (page) => run(page, fixture));
  } finally {
    await fixture.close();
  }
}
