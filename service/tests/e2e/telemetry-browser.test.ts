import { appendFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import type { TelemetryBatch } from "../../../shared/telemetry";
import type { TelemetryStore } from "../../src/storage/telemetry";
import { runDemoJourney } from "./demo-journey-harness";

const options = { viewport: { width: 1280, height: 800 }, timeout: 10_000 };
const configure = (enabled: boolean) => (dir: string) =>
  appendFileSync(join(dir, "config.toml"), `\n[telemetry]\nenabled = ${enabled}\n`);
const summary = async (origin: string) =>
  (await (await fetch(`${origin}/api/telemetry/summary`)).json()) as ReturnType<
    TelemetryStore["summary"]
  >;

it.each([true, false])(
  "reports only explicit confirmation outcomes (enabled=%s)",
  async (enabled) => {
    await runDemoJourney(
      "yaat-telemetry-",
      options,
      async (page, { origin, dir }) => {
        const endpoint = `${origin}/api/telemetry`;
        let posts = 0;
        page.on("request", (request) => {
          if (request.url() === endpoint) posts++;
        });
        await page.goto(origin);
        const action = "confirm.clear_context";
        const agents = page.getByRole("button", { name: "Agents and sessions" });
        const open = page.getByRole("button", { name: /Clear .*'s context/ }).first();
        const dialog = page.getByRole("dialog", { name: /Clear .*'s context\?/ });
        const flushed = enabled
          ? page.waitForResponse(
              (response) => response.url() === endpoint && response.status() === 204,
            )
          : undefined;
        await agents.click();
        const unfold = page.locator('.ap-session.active .ap-toggle[aria-expanded="false"]');
        if (await unfold.isVisible()) await unfold.click();
        await open.click();
        await dialog.waitFor();
        await page.keyboard.press("Escape");
        await open.click();
        await dialog.getByRole("button", { name: "Clear context", exact: true }).press("Enter");
        await open.click();
        await dialog.waitFor();
        if (flushed) await flushed;
        else
          await expect(page.waitForRequest(endpoint, { timeout: 5500 })).rejects.toThrow("Timeout");
        await page.goto("about:blank");
        if (!enabled) {
          expect(posts).toBe(0);
          expect(await summary(origin)).toMatchObject({ enabled: false, recentChains: [] });
          expect(
            readdirSync(join(dir, "state")).filter((name) => name.startsWith("telemetry.db")),
          ).toEqual([]);
          return;
        }
        await expect
          .poll(async () =>
            (await summary(origin)).recentChains[0]?.map((row) => [row.action, row.outcome]),
          )
          .toEqual([
            ["panel.agents", "trigger"],
            [action, "open"],
            [action, "cancel"],
            [action, "open"],
            [action, "confirm"],
            [action, "open"],
          ]);
        const report = await summary(origin);
        expect(report.counts.filter((row) => row.action === action)).toEqual(
          [
            ["cancel", 1],
            ["confirm", 1],
            ["open", 3],
          ].map(([outcome, count]) => ({ action, layout: "wide", outcome, count })),
        );
        expect(report.transitions).toContainEqual(
          expect.objectContaining({
            from_action: "panel.agents",
            to_action: action,
            from_layout: "wide",
            to_layout: "wide",
          }),
        );
      },
      configure(enabled),
    );
  },
  60_000,
);

it("posts semantic file-link and workspace actions without sending destinations", async () => {
  await runDemoJourney(
    "yaat-telemetry-",
    options,
    async (page, { origin, seed }) => {
      const batches: TelemetryBatch[] = [];
      page.on("request", (request) => {
        if (request.url() === `${origin}/api/telemetry` && request.method() === "POST")
          batches.push(request.postDataJSON() as TelemetryBatch);
      });
      await page.goto(origin);
      await page.locator(".messages", { hasText: "分成两件事" }).waitFor();
      await page.locator(".ws-archive-toggle").click();
      await page.locator(".task-item-archived", { hasText: "parser crash" }).click();
      await page.locator(".messages .file-ref", { hasText: seed.fileLinks[0].label }).click();
      await page.locator(".files-panel .code-view").waitFor();
      await page.getByRole("button", { name: "Close Files", exact: true }).click();

      const actions = [
        "sidebar.archive_toggle",
        "workspace.switch",
        "chat.file_link",
        "panel.close",
      ];
      await expect
        .poll(async () => (await summary(origin)).counts, { timeout: 10_000 })
        .toEqual(
          [...actions]
            .sort()
            .map((action) => ({ action, layout: "wide", outcome: "trigger", count: 1 })),
        );
      expect(
        (await summary(origin)).recentChains.map((chain) => chain.map((row) => row.action)),
      ).toEqual([actions]);
      expect(batches.flatMap(({ events }) => events.map(({ action }) => action))).toEqual(actions);
      for (const batch of batches) {
        expect(Object.keys(batch).sort()).toEqual(["events", "tab_run_id"]);
        for (const event of batch.events)
          expect(Object.keys(event).sort()).toEqual(["action", "layout", "outcome", "ts"]);
      }
    },
    configure(true),
  );
}, 60_000);
