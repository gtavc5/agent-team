import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import type { TelemetryStore } from "../../src/storage/telemetry";
import { runDemoJourney } from "./demo-journey-harness";

it("does not count opening a chat file link as an explicit Files panel action", async () => {
  await runDemoJourney(
    "yaat-telemetry-",
    { viewport: { width: 1280, height: 800 }, timeout: 10_000 },
    async (page, { origin, seed }) => {
      await page.goto(origin);
      await page.locator(".messages", { hasText: "分成两件事" }).waitFor();
      await page.getByRole("button", { name: "Archived", exact: true }).click();
      await page.getByRole("button", { name: "Open archived parser crash" }).click();
      await page.locator(".messages .file-ref", { hasText: seed.fileLinks[0].label }).click();
      await page.locator(".files-panel .code-view").waitFor();

      await expect
        .poll(
          async () => {
            const response = await fetch(`${origin}/api/telemetry/summary`);
            const report = (await response.json()) as ReturnType<TelemetryStore["summary"]>;
            return report.counts.filter(
              ({ action }) => action === "chat.file_link" || action === "panel.files",
            );
          },
          { timeout: 10_000 },
        )
        .toEqual([{ action: "chat.file_link", layout: "wide", outcome: "trigger", count: 1 }]);
    },
    (dir) => appendFileSync(join(dir, "config.toml"), "\n[telemetry]\nenabled = true\n"),
  );
}, 60_000);

it("records mobile quick switching, ranked results and unsuccessful action searches", async () => {
  await runDemoJourney(
    "yaat-telemetry-search-",
    { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, timeout: 10_000 },
    async (page, { origin, seed }) => {
      await page.goto(origin + "/?ws=" + seed.workspaces.solo);
      await page.locator(".messages").first().waitFor();
      const open = page.locator(".mobile-menu-btn");
      const input = page.getByRole("combobox");
      await open.tap();
      const first = page.locator(".palette-quick strong").first();
      const title = await first.innerText();
      await page.locator(".palette-peek button").first().tap();
      await input.waitFor({ state: "hidden" });
      await open.tap();
      await page.getByRole("button", { name: "Actions", exact: true }).tap();
      await input.fill("没有这条命令");
      await page.getByText("No results", { exact: true }).waitFor();
      await page.getByRole("button", { name: "Close palette" }).tap();
      await open.tap();
      // Both halves of the latest exchange match. Peek suppresses the duplicate.
      await input.fill("mobile OR sheet");
      const row = page.getByRole("option").filter({ hasText: "mobile panels" }).first();
      // The total mounts only once results match the query. Narrow layouts hide the count.
      await page.locator(".palette-count").waitFor({ state: "attached" });
      expect(await page.locator(".palette-peek").isVisible()).toBe(false);
      await row.tap();
      await expect
        .poll(
          async () => {
            const response = await fetch(origin + "/api/telemetry/summary");
            const report = (await response.json()) as ReturnType<TelemetryStore["summary"]>;
            return report.searches
              .filter((s) => s.outcome === "cancel" || s.outcome === "activate")
              .map((entry) => ({
                ...entry,
                first: entry.top?.[0],
                previewShown: !!entry.preview,
                timed: typeof entry.ready_ms === "number",
              }))
              .reverse();
          },
          { timeout: 10_000 },
        )
        .toMatchObject([
          {
            layout: "narrow",
            mode: "home",
            query: "",
            via: "peek",
            preview: { title, rank: 1 },
            selected: { kind: "session", title, rank: 1 },
          },
          { mode: "Actions", query: "没有这条命令", results: 0, outcome: "cancel", top: [] },
          {
            mode: "All",
            query: "mobile OR sheet",
            previewShown: false,
            via: "row",
            timed: true,
            first: { title: "mobile panels", rank: 1 },
            selected: { kind: "session", title: "mobile panels", rank: 1 },
          },
        ]);
    },
    (dir) => appendFileSync(join(dir, "config.toml"), "\n[telemetry]\nenabled = true\n"),
  );
}, 60_000);
