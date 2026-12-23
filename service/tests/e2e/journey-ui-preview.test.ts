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
    // An idle tab can adopt each build while this tab has local work.
    const idle = await page.context().newPage();
    await idle.goto(page.url());
    const meta = 'meta[name="yaat-build"]';
    const waitForBuild = (tab: typeof page, id: string) =>
      expect.poll(() => tab.locator(meta).getAttribute("content"), { timeout: 12000 }).toBe(id);
    await waitForBuild(idle, first);
    const input = page.locator("textarea.chat-input");
    await input.fill("keep my draft");
    await input.blur();
    await waitForBuild(idle, build(2));
    expect(await page.locator(meta).getAttribute("content")).toBe(first);
    expect(await input.inputValue()).toBe("keep my draft");
    await input.fill("");
    await input.blur();
    const picker = page.waitForEvent("filechooser");
    await page.getByRole("button", { name: "Selection mode" }).click({ button: "right" });
    await page.getByRole("button", { name: "Attach files" }).click();
    const chooser = await picker;
    const latest = build(3);
    await waitForBuild(idle, latest);
    expect(await page.locator(meta).getAttribute("content")).toBe(first);
    await chooser.setFiles([]);
    await waitForBuild(page, latest);
    await chip.click();
    await page.waitForURL((url) => url.pathname === "/" && url.searchParams.get("ws") === ws);
    await input.waitFor();
    expect(await chip.count()).toBe(0);
  });
}, 45000);
