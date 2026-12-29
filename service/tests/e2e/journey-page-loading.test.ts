import type { Page, Route } from "playwright";
import { expect, it } from "vitest";
import tape from "../corpus/page-loading.json";
import { deferred } from "../unit/helpers/async";
import { runDemoJourney } from "./demo-journey-harness";

const chunk = (name: string) => new RegExp("/assets/" + name + "-[^/]+\\.js$");

async function holdModule(page: Page, name: string) {
  const pending = deferred<Route>();
  await page.route(chunk(name), (route) => pending.resolve(route), { times: 1 });
  return async () => {
    const route = await pending.promise;
    await route.continue();
    // Wait for the same browser module to evaluate, including its imports.
    await page.addScriptTag({ type: "module", url: route.request().url() });
  };
}

it("keeps the draft, opener and active composition across delayed page loads and Retry", async () => {
  await runDemoJourney(
    "yaat-load-",
    {
      timeout: 8000,
      reducedMotion: "reduce",
      viewport: { width: 1280, height: 850 },
      ignoreConsoleError: (m, origin) =>
        m.location().url.startsWith(origin + "/assets/UsageDashboard-") && m.text().includes("404"),
    },
    async (page, { origin, seed }) => {
      const draft = page.locator("textarea.chat-input");
      const button = (name: string) => page.getByRole("button", { name, exact: true });
      await page.goto(origin + "/?debug=1&ws=" + seed.workspaces.lead);
      await draft.fill(tape.draft);
      for (const { chunk, open, key } of tape.cancel) {
        const release = await holdModule(page, chunk);
        const opener = button(open);
        await opener.focus();
        await opener.click();
        const name = chunk === "BoardPage" ? "agent-team objectives" : "Usage";
        const dialog = page.getByRole("dialog", { name, exact: true });
        await dialog.getByRole("status").waitFor();
        expect(
          await dialog
            .getByRole("button", { name: "Close", exact: true })
            .evaluate((el) => el === document.activeElement),
        ).toBe(true);
        await page.keyboard.press(key);
        await dialog.waitFor({ state: "detached" });
        expect(await opener.evaluate((el) => el === document.activeElement)).toBe(true);
        await release();
        expect(await dialog.count()).toBe(0);
        expect(await draft.inputValue()).toBe(tape.draft);
      }

      // Chromium can both preload and import the same missing chunk before the user retries.
      await page.reload();
      await draft.fill(tape.draft);
      const missing = await page.request.get(origin + "/assets/no-such-fixture-file.js");
      expect(missing.status()).toBe(tape.usage.failureStatus);
      const asset = chunk("UsageDashboard");
      await page.route(asset, (route) => route.fulfill({ response: missing }));
      await button(tape.usage.open).click();
      const usage = page.getByRole("dialog", { name: "Usage", exact: true });
      expect(await usage.getByRole("alert").textContent()).toContain("Could not load usage");
      expect(await draft.inputValue()).toBe(tape.draft);
      await page.unroute(asset);
      const resume = await holdModule(page, "UsageDashboard");
      await button(tape.usage.retry).click();
      expect(await usage.getByRole("status").textContent()).toBe("Loading usage…");
      await resume();
      await usage.getByRole("button", { name: "Refresh", exact: true }).waitFor();
      expect(await draft.inputValue()).toBe(tape.draft);
      await button(tape.usage.close).click();
      await usage.waitFor({ state: "detached" });

      const load = await holdModule(page, "CommandPalette");
      const input = page.getByRole("combobox", { name: "Sessions, files, code…" });
      const { shortcut, text, confirm, clear } = tape.palette;
      const cdp = await page.context().newCDPSession(page);
      await page.keyboard.press(shortcut);
      expect(await input.getAttribute("aria-busy")).toBe("true");
      const original = await input.elementHandle();
      await cdp.send("Input.imeSetComposition", {
        text,
        selectionStart: text.length,
        selectionEnd: text.length,
      });
      await page.keyboard.press(confirm);
      await load();
      expect(await original.evaluate((el) => el === document.activeElement)).toBe(true);
      expect(await input.inputValue()).toBe(text);
      await cdp.send("Input.insertText", { text: clear });
      await page.getByRole("button", { name: "All", pressed: true }).waitFor();
      expect(await input.inputValue()).toBe("");
      expect(await input.evaluate((el) => el === document.activeElement)).toBe(true);
      await cdp.detach();
    },
  );
}, 30000);
