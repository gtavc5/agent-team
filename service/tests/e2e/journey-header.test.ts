import { expect, it } from "vitest";
import { runDemoJourney } from "./demo-journey-harness";

it("aligns desktop header marks and keeps phone panel actions inside the header", async () => {
  await runDemoJourney(
    "header-",
    { timeout: 7000, reducedMotion: "reduce" },
    async (page, { origin, seed }) => {
      await page.goto(`${origin}/?ws=${seed.workspaces.lead}`);
      await page.locator(".agents-chip").waitFor();
      for (const [width, height] of [
        [1470, 1026],
        [1280, 800],
        [390, 844],
      ]) {
        await page.setViewportSize({ width, height });
        for (const colorScheme of ["light", "dark"] as const) {
          await page.emulateMedia({ colorScheme });
          await page.locator(`html[data-theme="${colorScheme}"]`).waitFor();
          await page
            .locator(width === 390 ? ".header-rail button" : ".side-rail button")
            .first()
            .waitFor();
          const metrics = await page.evaluate(() => {
            const box = (sel: string) => document.querySelector(sel)!.getBoundingClientRect();
            const center = (sel: string) => {
              const b = box(sel);
              return (b.top + b.bottom) / 2;
            };
            const header = box(".chat-header");
            const rail = document.querySelector(".side-rail .rail-page");
            return {
              left: center(".mobile-menu-btn"),
              middle: center(".agents-chip"),
              right: center(".side-rail .icon"),
              sidebar: rail?.getBoundingClientRect().width ? center(".sidebar-header .icon") : 0,
              divider: rail
                ? rail.getBoundingClientRect().bottom -
                  parseFloat(getComputedStyle(rail, "::before").bottom)
                : null,
              header: header.bottom,
              phone: box(".header-rail button").bottom,
            };
          });
          if (width === 390) {
            expect(Math.abs(metrics.left - metrics.middle)).toBeLessThanOrEqual(1);
            expect(metrics.phone).toBeGreaterThan(metrics.middle);
            expect(metrics.phone).toBeLessThanOrEqual(metrics.header);
          } else {
            for (const y of [metrics.left, metrics.sidebar, metrics.right])
              expect(Math.abs(y - metrics.middle)).toBeLessThanOrEqual(1);
            expect(metrics.divider).toBeCloseTo(metrics.header, 0);
          }
        }
      }
    },
  );
}, 30000);
