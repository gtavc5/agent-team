import { appendFileSync, cpSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import { WEB_DIR } from "../../../scripts/dev/browser-harness";
import { runDemoJourney } from "./demo-journey-harness";

it("switches the active session into a live preview and waits for drafts before refreshing", async () => {
  const script = resolve(__dirname, "../../../scripts/build-web.mjs");
  const { publish } = (await import(script)) as {
    publish: (dir: string, build: (stage: string) => void) => string;
  };
  await runDemoJourney("ui-preview-", { timeout: 12000 }, async (page, { origin, seed }) => {
    const build = (version: number) =>
      publish(join(seed.worktrees.mobilePanels, "dist/webview-preview"), (stage) => {
        cpSync(WEB_DIR, stage, { recursive: true });
        appendFileSync(join(stage, "index.html"), `<!-- Version ${version} -->`);
      });
    const first = build(1);
    const ws = seed.workspaces.mobile;
    await page.goto(`${origin}/?debug=1&ws=${ws}`);
    await page.getByRole("button", { name: "Previews", exact: true }).click();
    await page.getByRole("button", { name: /This session · ui\/mobile-panels/ }).click();
    const chip = page.getByRole("button", { name: /Preview .*Back to Production/ });
    await chip.waitFor();
    expect(new URL(page.url()).searchParams.get("ws")).toBe(ws);
    expect(await page.locator("#ui-rescue").isVisible()).toBe(false);
    const input = page.locator("textarea.chat-input");
    await input.fill("keep my draft");
    await input.blur();
    const next = build(2);
    const meta = page.locator('meta[name="yaat-build"]');
    const poll = () =>
      page.waitForResponse(
        async (response) =>
          response.url().endsWith("/api/ui") &&
          ((await response.json()) as { current: { buildId: string } }).current.buildId === next,
      );
    // Let the first update pass its stability window before clearing the draft.
    await poll();
    await poll();
    expect(await meta.getAttribute("content")).toBe(first);
    expect(await input.inputValue()).toBe("keep my draft");
    await input.fill("");
    await input.blur();
    const picker = page.waitForEvent("filechooser");
    await page.getByRole("button", { name: "Attach files" }).click();
    const chooser = await picker;
    await poll();
    expect(await meta.getAttribute("content")).toBe(first);
    await chooser.setFiles([]);
    await page.waitForFunction(
      (id) => document.querySelector<HTMLMetaElement>('meta[name="yaat-build"]')?.content === id,
      next,
    );
    await chip.click();
    await page.waitForURL((url) => url.pathname === "/" && url.searchParams.get("ws") === ws);
    await input.waitFor();
    expect(await chip.count()).toBe(0);
  });
}, 45000);
