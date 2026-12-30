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
