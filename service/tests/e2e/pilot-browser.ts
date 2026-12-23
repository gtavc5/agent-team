import { join } from "node:path";
import { chromium, type Browser, type BrowserContextOptions, type Page } from "playwright";
import { afterAll } from "vitest";
import { ensureWebviewBuilt } from "../../../scripts/dev/browser-harness";
import type { Server } from "../../src/server/server";
import type { WorkspaceState } from "../../src/workspace/types";
import { observeBrowserErrors, type ExpectedBrowserError } from "./pilot-assertions";
import { pilotServer } from "./pilot-server";

export { pilotModel, sandboxAgent } from "./pilot-server";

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

export async function pilotBrowser(
  setup: (root: string) => WorkspaceState[],
  exercise: (page: Page, server: Server) => Promise<void | ExpectedBrowserError[]>,
  contextOptions?: BrowserContextOptions,
) {
  ensureWebviewBuilt(false, true);
  await pilotServer(
    setup,
    async (origin, server, firstWorkspaceId) => {
      const browser = await acquireBrowser();
      const context = await browser.newContext({
        viewport: { width: 1280, height: 800 },
        reducedMotion: "reduce",
        // Seed only the app origin. Init scripts also run in opaque sandbox frames.
        storageState: {
          cookies: [],
          origins: [{ origin, localStorage: [{ name: "activeWsId", value: firstWorkspaceId }] }],
        },
        ...contextOptions,
      });
      try {
        const page = await context.newPage();
        page.setDefaultTimeout(6_000);
        const checkErrors = observeBrowserErrors(page);
        await page.goto(origin);
        try {
          const expected = await exercise(page, server);
          checkErrors(expected ?? []);
        } catch (error) {
          console.error(
            await page
              .locator("body")
              .innerText()
              .catch(() => "(page unavailable)"),
          );
          throw error;
        }
      } finally {
        await context.close();
      }
    },
    join(__dirname, "../../../dist/webview"),
  );
}

export const selectSession = (page: Page, name: string) =>
  page.locator(".sidebar").getByText(name, { exact: true }).click();

export async function refreshSession(page: Page, ready: () => Promise<unknown>) {
  await page.reload();
  await ready();
}
