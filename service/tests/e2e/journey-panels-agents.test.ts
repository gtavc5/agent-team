import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { readNote, writeNote } from "../../src/project/notes";
import { ProjectStore } from "../../src/project/store";
import { recordUsage } from "../../src/usage/ledger";
import { loadAll } from "../../src/workspace/state";
import { runDemoJourney, startDemoFixture, type DemoFixture } from "./demo-journey-harness";

const options = { viewport: { width: 1280, height: 800 }, timeout: 10_000 };

let fixture: DemoFixture;

beforeAll(async () => {
  fixture = await startDemoFixture("yaat-panels-agents-", (dir, seed) => {
    recordUsage(dir, {
      source: "acp",
      unit: "inference",
      id: "70",
      sessionId: "offline-acp",
      workspaceId: seed.workspaces.lead,
      timestamp: Date.now() - 1000,
      model: "offline-acceptance-model-high",
      input: 23325,
      cacheRead: 143166,
      cacheWrite: 0,
      output: 207,
      price: { kind: "unpriced", usd: null },
    });
    const filesDir = join(seed.worktrees.mobilePanels, "journey files");
    mkdirSync(filesDir);
    writeFileSync(join(filesDir, "broken.md"), "Open [missing.ts:2](missing.ts#L2).\n");
    writeFileSync(join(filesDir, "sample.ts"), "const recovered = true;\n");
  });
}, 45_000);

afterAll(async () => {
  await fixture?.close();
});

it("loads saved Usage and opens the seeded workspace from Top sessions", async () => {
  await fixture.withPage(options, async (page) => {
    const { origin } = fixture;
    await page.goto(origin);
    for (const reload of [false, true]) {
      if (reload) await page.reload();
      const dialog = page.getByRole("dialog", { name: "Usage" });
      await Promise.all([
        page.waitForResponse(
          (res) =>
            new URL(res.url()).pathname === "/api/usage/overview" &&
            new URL(res.url()).searchParams.get("range") === "30d",
        ),
        page.getByRole("button", { name: "Usage", exact: true }).click(),
      ]);
      await dialog.getByText("Top sessions", { exact: true }).waitFor();
      const leadRow = dialog.getByRole("button", { name: /agent-team/ });
      await leadRow.waitFor();
      await expect.poll(() => leadRow.textContent()).toContain("166.7K");
      await leadRow.click();
      await dialog.waitFor({ state: "detached" });
      await page.locator(".ws-group-header.active", { hasText: "agent-team" }).waitFor();
      await page.locator(".messages", { hasText: "面板在大屏上太小了" }).waitFor();
    }
  });
}, 45_000);

it("recovers from a real missing file linked by the workspace preview", async () => {
  await fixture.withPage(
    {
      ...options,
      ignoreConsoleError: (message, origin) => {
        const url = message.location().url;
        return (
          url.startsWith(`${origin}/api/file?`) &&
          /[\\/]missing\.ts$/.test(new URL(url).searchParams.get("path") ?? "") &&
          message.text().includes("404")
        );
      },
    },
    async (page) => {
      const { origin } = fixture;
      await page.goto(origin);
      await page.locator(".task-item", { hasText: "mobile panels" }).click();
      await page.locator(".messages", { hasText: "sheet 头部已经改好" }).waitFor();
      await page
        .locator("nav.side-rail")
        .getByRole("button", { name: "Files", exact: true })
        .click();
      const panel = page.locator(".files-panel");
      const entry = (name: string) =>
        panel.locator(".dir-entry-name").getByText(name, { exact: true });
      await panel.getByRole("button", { name: /^journey files\// }).click();
      await entry("broken.md").click();
      const [response] = await Promise.all([
        page.waitForResponse(
          (res) => new URL(res.url()).pathname === "/api/file" && res.url().includes("missing.ts"),
        ),
        panel.getByText("missing.ts:2", { exact: true }).press("Enter"),
      ]);
      expect(response.status()).toBe(404);
      await panel.getByText("No such file or directory").waitFor();
      await panel.getByTitle("Parent folder").click();
      await entry("sample.ts").click();
      await expect
        .poll(() => panel.locator(".code-text").textContent())
        .toBe("const recovered = true;\n");
    },
  );
}, 45_000);

it("sets both persisted themes before the app bundle and restores the workspace", async () => {
  await fixture.withPage({ ...options, colorScheme: "light" }, async (page) => {
    const { origin } = fixture;
    const bundle = "**/assets/index-*.js";
    const bootstrap = async (theme: "light" | "dark") => {
      let release!: () => void;
      let requested!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const blocked = new Promise<void>((resolve) => {
        requested = resolve;
      });
      await page.route(bundle, async (route) => {
        requested();
        await held;
        await route.continue();
      });
      try {
        await page.goto(origin, { waitUntil: "commit" });
        await blocked;
        expect(await page.locator("#root .app").count()).toBe(0);
        expect(
          await page.evaluate(() => [
            document.documentElement.dataset.theme,
            document.documentElement.style.colorScheme,
            document.querySelector('meta[name="theme-color"]')?.getAttribute("content"),
          ]),
        ).toEqual([theme, theme, theme === "dark" ? "#141416" : "#f2f2f2"]);
      } finally {
        release();
        await page.unrouteAll({ behavior: "wait" });
      }
    };
    expect(await (await page.request.get(`${origin}/manifest.webmanifest`)).json()).toMatchObject({
      theme_color: "#f2f2f2",
    });
    await bootstrap("light");
    await page.locator(".task-item", { hasText: "mobile panels" }).click();
    const chat = page.locator(".messages", { hasText: "sheet 头部已经改好" });
    for (const choice of ["dark", "light"] as const) {
      await chat.waitFor();
      await page.getByRole("button", { name: "Appearance", exact: true }).click();
      await page
        .getByRole("group", { name: "Theme" })
        .getByRole("button", { name: choice === "dark" ? "Dark" : "Light", exact: true })
        .click();
      await page.emulateMedia({ colorScheme: choice === "dark" ? "light" : "dark" });
      await bootstrap(choice);
      await chat.waitFor();
      expect(await page.locator("html").getAttribute("data-theme")).toBe(choice);
    }
    // The header must reach the right edge even when the rail fades away.
    const appearance = page.getByRole("button", { name: "Appearance", exact: true });
    await appearance.click();
    await page
      .locator(".appearance-popover input[type=file]")
      .setInputFiles(join(__dirname, "../../../webview/public/icons/icon-192.png"));
    const preview = page.getByRole("button", { name: "Hold to preview" });
    await preview.hover();
    const visible = () => chat.evaluate((el) => el.checkVisibility({ checkOpacity: true }));
    await page.mouse.down();
    await expect.poll(visible).toBe(false);
    const header = (await page.locator(".chat-header").boundingBox())!;
    expect(header.x + header.width).toBe(page.viewportSize()!.width);
    await page.mouse.up();
    await expect.poll(visible).toBe(true);
    await page.keyboard.press("Escape");
    await page.keyboard.press("Alt+p");
    await page.getByRole("dialog", { name: "Wallpaper preview" }).waitFor();
    await page.keyboard.press("Escape");
    await expect.poll(visible).toBe(true);
  });
}, 45_000);

it("reopens a note edited on disk without losing the conversation", async () => {
  await fixture.withPage(options, async (page) => {
    const { origin, dir, seed } = fixture;
    await page.goto(`${origin}/#chat-anchor`);
    await page.getByRole("button", { name: "Objectives of agent-team" }).click();
    const board = page.getByRole("dialog");
    await board.getByRole("button", { name: "Notes" }).click();
    const note = board.getByRole("treeitem", { name: "mobile-spec.md" });
    await note.click();
    await board.getByRole("heading", { name: "Mobile Panels Spec" }).waitFor();
    const notes = new ProjectStore(dir).notesDir(seed.projectId);
    const original = readNote(notes, "mobile-spec");
    const marker = "Updated on disk while the board was open.";
    const updated = writeNote(
      notes,
      "mobile-spec",
      `${original.content}\n${marker}\n`,
      original.version,
    );
    try {
      await board.getByRole("button", { name: "Close the file" }).click();
      await note.click();
      await board.getByText(marker, { exact: true }).waitFor();
      await board.getByRole("button", { name: "Close", exact: true }).click();
      await page.locator(".messages", { hasText: "分成两件事" }).waitFor();
      expect(page.url()).toBe(`${origin}/#chat-anchor`);
    } finally {
      writeNote(notes, "mobile-spec", original.content, updated.version);
    }
  });
}, 45_000);

// Uses an isolated server fixture because restoring and deleting mutates workspace state on disk.
it("restores an archived session and requires confirmation to delete it", async () => {
  await runDemoJourney("yaat-archive-", options, async (page, { origin, dir, seed }) => {
    await page.goto(origin);
    const group = page.locator(".ws-group:has(> .ws-group-project)", { hasText: "agent-team" });
    await group.locator(".ws-archive-toggle").click();
    await group.locator(".task-item-archived", { hasText: "file routes" }).click();
    await page.getByRole("button", { name: "Restore", exact: true }).click();
    const routes = group.locator(".task-item", { hasText: "file routes" });
    const remove = async () => {
      await routes.hover();
      await routes.getByTitle("Delete session", { exact: true }).click();
    };
    const dialog = page.getByRole("dialog", { name: "Delete file routes?" });
    await remove();
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await dialog.waitFor({ state: "hidden" });
    await remove();
    await dialog.getByRole("button", { name: "Delete session", exact: true }).click();
    await routes.waitFor({ state: "hidden" });
    await expect
      .poll(() => loadAll(dir).some((ws) => ws.id === seed.workspaces.routes))
      .toBe(false);
  });
}, 45_000);
