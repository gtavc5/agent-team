import { appendFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TelemetryBatch } from "../../../shared/telemetry";
import type { TelemetryStore } from "../../src/storage/telemetry";
import { runDemoJourney, startDemoFixture, type DemoFixture } from "./demo-journey-harness";

const options = { viewport: { width: 1280, height: 800 }, timeout: 10_000 };
const configure = (enabled: boolean) => (dir: string) =>
  appendFileSync(join(dir, "config.toml"), `\n[telemetry]\nenabled = ${enabled}\n`);
const summary = async (origin: string) =>
  (await (await fetch(`${origin}/api/telemetry/summary`)).json()) as ReturnType<
    TelemetryStore["summary"]
  >;

async function runClearContextFlow(page: Page, origin: string) {
  await page.goto(origin);
  const agents = page.getByRole("button", { name: "Agents and sessions" });
  const actions = page
    .getByRole("complementary", { name: "Agents" })
    .getByRole("button", { name: /^Actions for / })
    .first();
  const open = async () => {
    await actions.click();
    await page.getByRole("button", { name: /Clear .*'s context/ }).click();
  };
  const dialog = page.getByRole("dialog", { name: /Clear .*'s context\?/ });
  await agents.click();
  const unfold = page.locator('.ap-session.active .ap-toggle[aria-expanded="false"]');
  if (await unfold.isVisible()) await unfold.click();
  await open();
  await dialog.waitFor();
  await page.keyboard.press("Escape");
  expect(await actions.evaluate((el) => document.activeElement === el)).toBe(true);
  await open();
  await dialog.getByRole("button", { name: "Clear context", exact: true }).press("Enter");
  await open();
  await dialog.waitFor();
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pagehide")));
  await page.goto("about:blank");
}

// The three enabled=true tests share one seeded server with isolated BrowserContexts
// and disjoint telemetry action sets; the clear_context test runs last because it mutates lead context.
describe("telemetry enabled", () => {
  let fixture: DemoFixture;

  beforeAll(async () => {
    fixture = await startDemoFixture("yaat-telemetry-", configure(true));
  }, 60_000);

  afterAll(async () => {
    await fixture?.close();
  });

  it("posts semantic file-link and workspace actions without sending destinations", async () => {
    await fixture.withPage(options, async (page) => {
      const { origin, seed } = fixture;
      // Force the real keepalive fetch fallback on pagehide so Chromium exposes the exact POST body
      // (Playwright's CDP bridge omits postData for Blob-backed sendBeacon payloads).
      await page.addInitScript(() => {
        navigator.sendBeacon = () => false;
      });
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
      await Promise.all([
        page.waitForResponse(
          (response) => response.url() === `${origin}/api/telemetry` && response.status() === 204,
        ),
        page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pagehide"))),
      ]);
      await page.goto("about:blank");

      const actions = [
        "sidebar.archive_toggle",
        "workspace.sidebar_switch",
        "chat.file_link",
        "panel.close",
      ];
      await expect
        .poll(async () => (await summary(origin)).recentChains[0]?.map((row) => row.action), {
          timeout: 10_000,
        })
        .toEqual(actions);
      const report = await summary(origin);
      expect(report.counts.filter((row) => actions.includes(String(row.action)))).toEqual(
        [...actions]
          .sort()
          .map((action) => ({ action, layout: "wide", outcome: "trigger", count: 1 })),
      );
      expect(batches.flatMap(({ events }) => events.map(({ action }) => action))).toEqual(actions);
      for (const batch of batches) {
        expect(Object.keys(batch).sort()).toEqual(["events", "tab_run_id"]);
        for (const event of batch.events)
          expect(Object.keys(event).sort()).toEqual(["action", "layout", "outcome", "ts"]);
      }
    });
  }, 60_000);

  it("records portal form decisions and ignores passive dismissal on page exit", async () => {
    await fixture.withPage(options, async (page) => {
      const { origin } = fixture;
      const writes: string[] = [];
      await page.routeWebSocket(`ws://${new URL(origin).host}/`, (socket) => {
        const server = socket.connectToServer();
        socket.onMessage((raw) => {
          const { type } = JSON.parse(String(raw)) as { type: string };
          if (["create_workspace", "create_project", "add_agent"].includes(type)) writes.push(type);
          else server.send(raw);
        });
        server.onMessage((raw) => {
          const msg = JSON.parse(String(raw)) as { type: string; config: { models: unknown } };
          if (msg.type === "init")
            msg.config.models = [{ id: "test/model", label: "Test", backend: "pi" }];
          socket.send(msg.type === "init" ? JSON.stringify(msg) : raw);
        });
      });
      await page.goto(origin);
      await page.getByRole("button", { name: "Agents and sessions" }).first().click();
      const unfold = page.locator('.ap-session.active .ap-toggle[aria-expanded="false"]');
      if (await unfold.isVisible()) await unfold.click();
      const kinds = ["session", "project", "agent"];
      for (const kind of kinds) {
        const opener =
          kind === "agent"
            ? page.getByRole("button", { name: "+ Agent" }).first()
            : page.getByTitle(`New ${kind}`, { exact: true });
        await opener.click();
        const dialog = page.getByRole("dialog", { name: new RegExp(`${kind}$`, "i") });
        await dialog.waitFor();
        const confirm = dialog.locator('button[type="submit"]');
        if (kind === "project") {
          expect(await confirm.isDisabled()).toBe(true);
          await dialog.getByPlaceholder("Project name…").fill("private");
          await dialog.getByRole("checkbox").check();
        }
        await confirm.click();
        await opener.click();
        if (kind === "session") await dialog.getByRole("button", { name: "Cancel" }).click();
        else if (kind === "project") await page.keyboard.press("Escape");
        else {
          await dialog.waitFor();
          // Click the backdrop, even when the previous form is still fading out.
          await page.mouse.click(1, 1);
        }
        await dialog.waitFor({ state: "detached" });
      }
      expect(writes).toEqual(["create_workspace", "create_project", "add_agent"]);
      await page.getByTitle("New session", { exact: true }).click();
      await page.getByRole("dialog", { name: "New Session" }).waitFor();
      await page.goto("about:blank");
      await expect
        .poll(async () =>
          (await summary(origin)).recentChains
            .flat()
            .flatMap(({ action, outcome }) =>
              typeof action === "string" &&
              typeof outcome === "string" &&
              action.startsWith("dialog.add_")
                ? [`${action}/${outcome}`]
                : [],
            ),
        )
        .toEqual([
          ...kinds.flatMap((kind) =>
            ["open", "confirm", "open", "cancel"].map((outcome) => `dialog.add_${kind}/${outcome}`),
          ),
          "dialog.add_session/open",
        ]);
    });
  }, 60_000);

  it("reports only explicit confirmation outcomes (enabled=true)", async () => {
    await fixture.withPage(options, async (page) => {
      const { origin } = fixture;
      const action = "confirm.clear_context";
      await runClearContextFlow(page, origin);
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
    });
  }, 60_000);
});

it("reports only explicit confirmation outcomes (enabled=false)", async () => {
  await runDemoJourney(
    "yaat-telemetry-off-",
    options,
    async (page, { origin, dir }) => {
      const endpoint = `${origin}/api/telemetry`;
      let posts = 0;
      page.on("request", (request) => {
        if (request.url() === endpoint) posts++;
      });
      await runClearContextFlow(page, origin);
      // pagehide flushes immediately when enabled; verify zero outbound posts and no DB file.
      expect(posts).toBe(0);
      expect(await summary(origin)).toMatchObject({ enabled: false, recentChains: [] });
      expect(
        readdirSync(join(dir, "state")).filter((name) => name.startsWith("telemetry.db")),
      ).toEqual([]);
    },
    configure(false),
  );
}, 60_000);
