import { join } from "node:path";
import { expect, it } from "vitest";
import { runDemoJourney } from "./demo-journey-harness";

const options = { viewport: { width: 402, height: 742 }, timeout: 10_000 };

it("keeps the conversation visible while holding the phone timeline with a wallpaper set", async () => {
  await runDemoJourney(
    "yaat-wallpaper-tap-",
    { ...options, isMobile: true, hasTouch: true, reducedMotion: "reduce" },
    async (page, { origin }) => {
      await page.goto(origin);
      const openDrawer = async () => {
        await page.getByRole("button", { name: /^Search and switch/ }).tap();
        await page
          .getByRole("dialog", { name: "Command palette" })
          .getByRole("button", { name: "Workspaces", exact: true })
          .tap();
      };
      await openDrawer();
      await page.locator(".task-item", { hasText: "mobile panels" }).click();
      const chat = page.locator(".messages", { hasText: "sheet 头部已经改好" });
      await chat.waitFor();
      await page.locator(".sidebar-overlay").waitFor({ state: "detached" });

      const lane = (await page.locator(".chat-lane").boundingBox())!;
      await openDrawer();
      const appearance = page.getByRole("button", { name: "Appearance", exact: true });
      await appearance.waitFor();
      await appearance.tap();
      await page
        .locator(".appearance-popover input[type=file]")
        .setInputFiles(join(__dirname, "../../../webview/public/icons/icon-192.png"));
      await page.getByRole("button", { name: "Preview wallpaper" }).waitFor();
      await page.keyboard.press("Escape");
      await page.getByRole("button", { name: /^Close workspace menu:/ }).tap();
      await page.locator(".sidebar-overlay").waitFor({ state: "detached" });

      const cdp = await page.context().newCDPSession(page);
      await cdp.send("Input.dispatchTouchEvent", {
        type: "touchStart",
        touchPoints: [{ x: lane.x + lane.width - 6, y: 360 }],
      });
      await page.waitForTimeout(550);
      expect(await chat.evaluate((el) => el.checkVisibility({ checkOpacity: true }))).toBe(true);
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    },
  );
}, 45_000);

it("keeps the phone file toolbar on one row when opening Markdown", async () => {
  await runDemoJourney(
    "yaat-mobile-files-",
    { ...options, isMobile: true, hasTouch: true, reducedMotion: "reduce" },
    async (page, { origin, seed }) => {
      await page.goto(origin + "/?ws=" + seed.workspaces.mobile);
      await page.locator(".header-rail").getByRole("button", { name: "Files", exact: true }).tap();
      const files = page.getByRole("complementary", { name: "Files" });
      await files.getByText("NOTES.md", { exact: true }).tap();
      await files.locator(".file-markdown").waitFor();
      const toolbar = files.locator(".fp-file-bar");
      const parent = (await toolbar.getByTitle("Parent folder").boundingBox())!;
      const action = (await toolbar.getByRole("button").last().boundingBox())!;
      expect(action.y).toBeLessThan(parent.y + parent.height);
    },
  );
}, 30_000);
