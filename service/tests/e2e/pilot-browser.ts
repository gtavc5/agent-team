import { join } from "node:path";
import { chromium, type Browser, type BrowserContextOptions, type Page } from "playwright";
import { afterAll } from "vitest";
import { ensureWebviewBuilt } from "../../../scripts/dev/browser-harness";
import type { Server } from "../../src/server/server";
import type { WorkspaceState } from "../../src/workspace/types";
import { observeBrowserErrors } from "./pilot-assertions";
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
  exercise: (page: Page, server: Server) => Promise<void>,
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
        ...contextOptions,
      });
      try {
        const page = await context.newPage();
        page.setDefaultTimeout(6_000);
        const checkErrors = observeBrowserErrors(page);
        await page.addInitScript((id) => {
          if (!localStorage.getItem("activeWsId")) localStorage.setItem("activeWsId", id);
        }, firstWorkspaceId);
        await page.goto(origin);
        try {
          await exercise(page, server);
        } catch (error) {
          console.error(
            await page
              .locator("body")
              .innerText()
              .catch(() => "(page unavailable)"),
          );
          throw error;
        }
        checkErrors();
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
