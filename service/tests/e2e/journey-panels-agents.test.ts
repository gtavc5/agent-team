import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, normalize, sep } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { readNote, writeNote } from "../../src/project/notes";
import { ProjectStore } from "../../src/project/store";
import { recordUsage } from "../../src/usage/ledger";
import { loadAll, saveIndex, saveWorkspace } from "../../src/workspace/state";
import { deferred } from "../unit/helpers/async";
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
    writeFileSync(join(seed.worktrees.wakeTime, "wake-only.txt"), "Wake only\n");
    const filesDir = join(seed.worktrees.mobilePanels, "journey files");
    mkdirSync(filesDir);
    writeFileSync(
      join(filesDir, "broken.md"),
      "Open [missing.ts:2](missing.ts#L2), [a marked line](source.md#L3) or [a binary file](data.bin).\n",
    );
    writeFileSync(join(filesDir, "sample.ts"), "const recovered = true;\n");
    writeFileSync(join(filesDir, "source.md"), "# Source root\n\nRead this line.\n");
    writeFileSync(join(filesDir, "data.bin"), Buffer.alloc(3072));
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
      await panel.getByTitle("Parent folder").click();
      await entry("broken.md").click();
      await panel.getByText("a marked line", { exact: true }).click();
      await panel.locator(".code-mark").waitFor();
      expect(
        await panel
          .locator(".code-mark")
          .evaluate((element) => element.getBoundingClientRect().height),
      ).toBe(18);
      await panel.getByRole("button", { name: "Preview", exact: true }).click();
      await panel.getByRole("heading", { name: "Source root" }).waitFor();

      await panel.getByTitle("Parent folder").click();
      await entry("data.bin").click();
      await panel.locator(".file-note", { hasText: /^Binary file \(3\.0 KB\)/ }).waitFor();
      expect(await panel.locator(".code-view, .file-image").count()).toBe(0);
      const raw = panel.getByRole("link", { name: "Raw", exact: true });
      const rawResponse = await page.request.get(
        new URL((await raw.getAttribute("href"))!, origin).href,
      );
      expect((await rawResponse.body()).equals(Buffer.alloc(3072))).toBe(true);
    },
  );
}, 45_000);

it("retains the companion panel pin across reload and closes on deliberate Escape", async () => {
  await fixture.withPage(options, async (page) => {
    await page.goto(fixture.origin);
    const agents = page.getByRole("complementary", { name: "Agents", exact: true });
    const openAgents = () => page.getByRole("button", { name: "Agents and sessions" }).click();
    const pin = agents.getByRole("button", { name: "Pin beside the chat" });
    await openAgents();
    await expect.poll(() => pin.getAttribute("aria-pressed")).toBe("true");
    await pin.click();
    await expect.poll(() => pin.getAttribute("aria-pressed")).toBe("false");
    await page.reload();
    await openAgents();
    await expect.poll(() => pin.getAttribute("aria-pressed")).toBe("false");

    await agents.getByRole("button", { name: "Maximise over the chat" }).click();
    expect(await agents.locator(".side-panel-resize").count()).toBe(0);
    await page.locator("nav.side-rail").getByRole("button", { name: "Files", exact: true }).click();
    const files = page.getByRole("complementary", { name: "Files", exact: true });
    await expect
      .poll(() =>
        files.getByRole("button", { name: "Maximise over the chat" }).getAttribute("aria-pressed"),
      )
      .toBe("false");
    await files.evaluate((element) =>
      element.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", isComposing: true, bubbles: true }),
      ),
    );
    expect(await files.isVisible()).toBe(true);
    await page.keyboard.press("Escape");
    await files.waitFor({ state: "detached" });
  });
}, 45_000);

it("keeps a repeated file link on the newer preview when the prior read arrives late", async () => {
  await fixture.withPage(options, async (page) => {
    const { origin, seed } = fixture;
    const { file, label } = seed.fileLinks[0];
    const original = readFileSync(file, "utf8");
    const selectedWorkspace = seed.workspaces.past;
    const matchesFile = (url: URL) =>
      url.pathname === "/api/file" &&
      url.searchParams.get("ws") === selectedWorkspace &&
      normalize(url.searchParams.get("path") ?? "") === file;
    const captured = deferred<string>();
    const release = deferred();
    let reads = 0;
    await page.route(matchesFile, async (route) => {
      if (++reads !== 1) return route.continue();
      const response = await route.fetch();
      const body = (await response.json()) as { content: string };
      captured.resolve(body.content);
      await release.promise;
      await route.fulfill({ response });
    });
    try {
      writeFileSync(file, original + "\nOld preview body.\n");
      await page.goto(origin);
      await page.locator(".ws-archive-toggle").click();
      await page.locator(".task-item-archived", { hasText: "parser crash" }).click();
      const link = page.locator(".messages .file-ref", { hasText: label });
      await link.click();
      expect(await captured.promise).toContain("Old preview body.");
      writeFileSync(file, original + "\nNew preview body.\n");
      await link.click();
      const preview = page.locator(".files-panel .code-text");
      await expect.poll(() => preview.textContent()).toContain("New preview body.");
      expect(reads).toBe(2);
      const late = page.waitForResponse((res) => matchesFile(new URL(res.url())));
      release.resolve();
      await (await late).finished();
      await page.evaluate(
        () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
      );
      expect(await preview.textContent()).toContain("New preview body.");
      expect(await preview.textContent()).not.toContain("Old preview body.");
    } finally {
      release.resolve();
      await page.unroute(matchesFile);
      writeFileSync(file, original);
    }
  });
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

it("keeps the phone menu anchored and reveals wallpaper only during a stationary edge hold", async () => {
  const viewport = { width: 402, height: 742 };
  await fixture.withPage(
    { ...options, viewport, isMobile: true, hasTouch: true, reducedMotion: "reduce" },
    async (page) => {
      await page.goto(fixture.origin);
      const menu = page.locator(".mobile-menu-btn");
      await menu.tap();
      await page.locator(".task-item", { hasText: "mobile panels" }).click();
      const chat = page.locator(".messages", { hasText: "sheet 头部已经改好" });
      await chat.waitFor();
      await page.locator(".sidebar-overlay").waitFor({ state: "detached" });
      await page.evaluate(() => document.fonts.ready);

      const icon = menu.locator(".icon");
      const closedIcon = (await icon.boundingBox())!;
      const closed = (await menu.boundingBox())!;
      const agents = (await page
        .getByRole("button", { name: "Agents and sessions" })
        .boundingBox())!;
      expect(closed.y).toBeCloseTo(agents.y, 0);
      expect(closed.height).toBeCloseTo(agents.height, 0);
      const lane = (await page.locator(".chat-lane").boundingBox())!;
      expect(lane.x).toBeGreaterThan(0);
      expect(lane.x).toBeLessThan(5);
      expect(lane.x).toBeCloseTo(viewport.width - lane.x - lane.width, 0);

      // Tap just outside the painted menu chip, within its touch area.
      await page.touchscreen.tap(closed.x + closed.width / 2, closed.y - 3);
      const appearance = page.getByRole("button", { name: "Appearance", exact: true });
      await appearance.waitFor();
      expect(await icon.boundingBox()).toEqual(closedIcon);
      const themeIcon = (await appearance.locator(".icon").boundingBox())!;
      expect(themeIcon.y + themeIcon.height / 2).toBeCloseTo(
        closedIcon.y + closedIcon.height / 2,
        0,
      );
      const opened = (await menu.boundingBox())!;
      expect([opened.x, opened.y]).toEqual([closed.x, closed.y]);
      // Suppress pointer releases upstream of the preview listener while
      // preserving Chromium's independent, native touch event stream.
      const interruption = await page.evaluateHandle(() => {
        const fault = { armed: false, blocked: 0 };
        for (const type of ["pointerup", "pointercancel", "lostpointercapture"]) {
          window.addEventListener(
            type,
            (event) => {
              if (!fault.armed) return;
              fault.blocked++;
              event.stopImmediatePropagation();
            },
            true,
          );
        }
        return fault;
      });
      await appearance.tap();
      await page
        .locator(".appearance-popover input[type=file]")
        .setInputFiles(join(__dirname, "../../../webview/public/icons/icon-192.png"));
      await page.getByRole("button", { name: "Hold to preview" }).waitFor();
      await page.keyboard.press("Escape");
      await menu.tap();
      await page.locator(".sidebar-overlay").waitFor({ state: "detached" });

      const cdp = await page.context().newCDPSession(page);
      const touch = (
        type: "touchStart" | "touchMove" | "touchEnd" | "touchCancel",
        x?: number,
        y = 360,
      ) =>
        cdp.send("Input.dispatchTouchEvent", {
          type,
          touchPoints: x === undefined ? [] : [{ x, y }],
        });
      const visible = () => chat.evaluate((el) => el.checkVisibility({ checkOpacity: true }));
      const left = lane.x + 6;
      const right = lane.x + lane.width - 6;
      await touch("touchStart", left);
      await page.waitForTimeout(80);
      expect(await visible()).toBe(true);
      await touch("touchEnd");
      await page.waitForTimeout(550);
      expect(await visible()).toBe(true);
      for (const [x, release] of [
        [left, "touchEnd"],
        [right, "touchCancel"],
      ] as const) {
        for (const interrupted of [false, true]) {
          await touch("touchStart", x);
          await expect.poll(visible).toBe(false);
          if (interrupted)
            await interruption.evaluate((fault) => {
              fault.armed = true;
              fault.blocked = 0;
            });
          await touch(release);
          await expect.poll(visible).toBe(true);
          if (interrupted)
            expect(
              await interruption.evaluate((fault) => {
                fault.armed = false;
                return fault.blocked;
              }),
            ).toBeGreaterThan(0);
        }
      }

      await page.emulateMedia({ reducedMotion: "no-preference" });
      await touch("touchStart", left);
      await expect.poll(visible).toBe(false);
      // Sample the actual release and seek the return curve without sleeping
      // for a fixed fraction of the animation on a busy CI runner.
      const recovery = await chat.evaluateHandle((el) => {
        const workspace = el.closest(".workspace-body")!;
        const opacity = () => Number(getComputedStyle(workspace).opacity);
        const sample: number[] = [];
        window.addEventListener(
          "touchend",
          () => {
            const start = opacity();
            const veil = Number(getComputedStyle(document.body, "::before").opacity);
            const fade = workspace
              .getAnimations()
              .find(
                (motion) =>
                  motion instanceof CSSTransition && motion.transitionProperty === "opacity",
              );
            if (fade) fade.currentTime = Number(fade.effect!.getComputedTiming().endTime) / 2;
            sample.push(start, veil, opacity());
          },
          { once: true },
        );
        return sample;
      });
      await touch("touchEnd");
      const [start, veil, middle] = await recovery.jsonValue();
      expect(start).toBeGreaterThan(0);
      expect(veil).toBeCloseTo(start, 2);
      expect(middle - start).toBeGreaterThan(1 - middle);
      expect(middle).toBeLessThan(1);
      await expect
        .poll(() => page.locator(".workspace-body").evaluate((el) => getComputedStyle(el).opacity))
        .toBe("1");

      await page.emulateMedia({ reducedMotion: "reduce" });
      const before = await chat.evaluate((el) => el.scrollTop);
      await touch("touchStart", left, 300);
      await touch("touchMove", left, 390);
      await page.waitForTimeout(550);
      expect(await visible()).toBe(true);
      await touch("touchEnd");
      expect(await chat.evaluate((el) => el.scrollTop)).toBeLessThan(before);
    },
  );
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
      await page.keyboard.press("Escape");
      await board.getByRole("region", { name: "mobile-spec.md" }).waitFor({ state: "detached" });
      await note.and(page.locator(":focus")).waitFor();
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

it("renames, archives, restores, and seals a project from its board", async () => {
  await runDemoJourney("yaat-board-state-", options, async (page, { origin, dir, seed }) => {
    const stored = () => new ProjectStore(dir).require(seed.projectId);
    await page.goto(origin);
    await page.locator(".task-item", { hasText: "mobile panels" }).click();
    const report = page.getByRole("button", { name: "Reports to lead", exact: true });
    await report.waitFor();
    await page.getByRole("button", { name: "Objectives of agent-team" }).click();
    const board = page.getByRole("dialog", { name: / objectives$/ });
    const rename = board.getByTitle("Rename");
    const input = board.getByRole("textbox", { name: "Project name" });
    await rename.click();
    await input.fill("Abandoned name");
    await input.press("Escape");
    await rename.waitFor();
    expect(stored().name).toBe("agent-team");

    await rename.click();
    await input.fill("新名字");
    await input.evaluate((element) =>
      element.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true }),
      ),
    );
    await input.and(page.locator(":focus")).waitFor();
    expect(stored().name).toBe("agent-team");
    await input.fill("  Saved Board  ");
    await input.press("Enter");
    await page.getByRole("dialog", { name: "Saved Board objectives" }).waitFor();
    expect(stored().name).toBe("Saved Board");

    await board.getByRole("button", { name: "Archive project" }).click();
    await expect.poll(() => stored().archivedAt).toBeTypeOf("number");
    await board.getByRole("button", { name: "Restore project" }).click();
    await expect.poll(() => stored().archivedAt ?? null).toBeNull();

    const seal = board.getByRole("button", { name: "Seal project", exact: true });
    const confirm = page.getByRole("dialog", { name: "Seal project" });
    await seal.click();
    await confirm.getByRole("button", { name: "Cancel" }).click();
    await confirm.waitFor({ state: "detached" });
    expect(stored().status).toBe("active");
    await seal.click();
    await confirm.getByRole("button", { name: "Seal project", exact: true }).click();
    await board.getByText("Sealed (read-only)", { exact: true }).waitFor();
    expect(stored().status).toBe("sealed");
    for (const name of ["Archive project", "Delete project", "Seal project"]) {
      expect(await board.getByRole("button", { name, exact: true }).count()).toBe(0);
    }
    expect(await rename.count()).toBe(0);
    await board.getByRole("button", { name: "Close", exact: true }).click();
    await board.waitFor({ state: "detached" });
    expect(await report.count()).toBe(0);
  });
}, 45_000);

// Uses an isolated server fixture because restoring and deleting mutates workspace state on disk.
it("restores an archived session and requires confirmation to delete it", async () => {
  await runDemoJourney("yaat-archive-", options, async (page, { origin, dir, seed }) => {
    await page.goto(origin);
    const group = page.locator(".ws-group:has(> .ws-group-project)", { hasText: "agent-team" });
    await page.getByRole("button", { name: "Agents and sessions" }).click();
    const agents = page.getByRole("complementary", { name: "Agents" });
    const lead = agents.locator(".ap-session.active");
    await lead.waitFor();
    const unfold = lead.locator('.ap-toggle[aria-expanded="false"]');
    if (await unfold.isVisible()) await unfold.click();
    await lead.getByRole("button", { name: /^Actions for / }).waitFor();
    expect(
      await lead.locator(".report-switch,[aria-label=Archive],[aria-label=Stop]").count(),
    ).toBe(0);
    const past = agents.locator(".ap-archived");
    expect(await past.evaluate((el: HTMLDetailsElement) => el.open)).toBe(false);
    await past.locator("summary").click();
    const card = agents.getByRole("region", { name: "file routes", exact: true });
    const expand = card.locator('.ap-toggle[aria-expanded="false"]');
    if (await expand.isVisible()) await expand.click();
    await card.getByRole("button", { name: "Restore", exact: true }).click();
    await past.getByText("file routes", { exact: true }).waitFor({ state: "detached" });
    const reporting = card.getByRole("button", { name: "Reports to lead", exact: true });
    if (await expand.isVisible()) await expand.click();
    await reporting.click();
    await card.getByRole("button", { name: "Not reporting", exact: true }).waitFor();
    const saved = () => loadAll(dir).find((w) => w.id === seed.workspaces.routes);
    await expect.poll(() => saved()?.projectLink?.unreported).toBe(true);
    await card.getByRole("button", { name: /^Actions for / }).click();
    await page.getByRole("button", { name: "Remove Shorekeeper", exact: true }).click();
    await page
      .getByRole("dialog", { name: "Remove Shorekeeper?" })
      .getByRole("button", { name: "Remove agent" })
      .click();
    await expect.poll(() => saved()?.agents.length).toBe(0);
    await agents.getByRole("button", { name: "Close Agents" }).click();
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

it("completes a real directory and sends a project name only outside existing roots", async () => {
  await runDemoJourney(
    "yaat-session-folder-",
    {
      ...options,
      ignoreConsoleError: (m) =>
        m.text().startsWith("[server] Startup Pi model discovery is disabled."),
    },
    async (page, { origin, seed, dir }) => {
      const outside = seed.repo + "-extra";
      mkdirSync(outside);
      const stale = outside.slice(0, -2);
      const held = deferred<() => void>();
      const creates: Record<string, unknown>[] = [];
      await page.routeWebSocket(`ws://${new URL(origin).host}/`, (client) => {
        const upstream = client.connectToServer();
        client.onMessage((raw) => {
          const frame = JSON.parse(String(raw)) as Record<string, unknown>;
          if (frame.type === "create_workspace") creates.push(frame);
          upstream.send(raw);
        });
        upstream.onMessage((raw) => {
          const frame = JSON.parse(String(raw)) as Record<string, unknown>;
          if (frame.type === "dirs" && frame.prefix === stale) held.resolve(() => client.send(raw));
          else client.send(raw);
        });
      });
      await page.goto(origin);
      const create = async () => {
        const i = creates.length;
        await dialog.getByRole("button", { name: "Create session", exact: true }).click();
        await expect.poll(() => creates.length).toBe(i + 1);
        return creates[i];
      };
      const group = page.getByTitle("Open the lead of agent-team", { exact: true });
      await group.hover();
      const open = page.getByTitle("New session in agent-team", { exact: true });
      await open.click();
      const dialog = page.getByRole("dialog", { name: "New Session" });
      const field = dialog.getByRole("combobox", { name: "Directory path" });
      const project = dialog.getByRole("textbox", { name: "Project", exact: true });
      expect(await field.inputValue()).toBe(seed.repo);
      expect(await dialog.getByRole("checkbox").count()).toBe(0);
      for (const known of [seed.repo, seed.repo + "/src", seed.worktrees.mobilePanels]) {
        await field.fill(known);
        expect(await project.count()).toBe(0);
      }
      const option = dialog.getByRole("option", { name: outside + sep, exact: true });
      await field.fill(stale);
      const release = await held.promise;
      await field.fill(outside + "-missing");
      release();
      await page.evaluate(
        () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
      );
      expect(await option.count()).toBe(0);
      await field.fill(outside.slice(0, -1));
      await option.waitFor();
      await field.evaluate((el: HTMLInputElement) => {
        el.blur();
        el.focus();
      });
      await expect.poll(() => option.count()).toBe(1);
      await field.press("Escape");
      await option.waitFor({ state: "hidden" });
      await field.press("Escape");
      await dialog.waitFor({ state: "hidden" });
      await group.hover();
      await open.click();
      await field.fill(outside.slice(0, -1));
      await option.click();
      expect(await field.inputValue()).toBe(outside + sep);
      await project.fill("  Second project  ");
      expect(await create()).toMatchObject({
        hostId: "local",
        path: outside + sep,
        projectName: "Second project",
      });
      // The demo disables Pi discovery. Creating a Lead requires a model, adding a session to an existing project does not.
      await group.hover();
      await open.click();
      await dialog.getByRole("textbox", { name: "Name", exact: true }).fill("New worker");
      expect(await create()).toEqual({
        type: "create_workspace",
        name: "New worker",
        hostId: "local",
        path: seed.repo,
      });
      await expect
        .poll(() => loadAll(dir).find((ws) => ws.name === "New worker")?.projectLink)
        .toMatchObject({ projectId: seed.projectId, role: "worker" });
    },
  );
}, 45000);

it("refreshes the open local diff when switching worktrees and selects the worker's doing objective", async () => {
  await fixture.withPage({ ...options, reducedMotion: "no-preference" }, async (page) => {
    await page.goto(fixture.origin);
    const mobile = page.locator(".task-item", { hasText: "mobile panels" });
    await mobile.click();
    await page.getByRole("button", { name: "Objectives of agent-team" }).click();
    await page.getByRole("heading", { name: "Panels on phones" }).waitFor();
    await page.getByRole("button", { name: "Close", exact: true }).click();
    await page.getByRole("button", { name: "Changes", exact: true }).click();
    const drawer = page.getByRole("complementary", { name: "Changes" });
    await drawer.getByRole("button", { name: "Local", exact: true }).click();
    await drawer.getByText("Untracked", { exact: true }).waitFor();
    await drawer.getByText("sample.ts", { exact: true }).click();
    await drawer
      .getByText(/recovered/)
      .first()
      .waitFor();
    const arrivals = await drawer.evaluateHandle((panel) => {
      const contents: string[] = [];
      panel.addEventListener("animationstart", (event) => {
        if (event.target instanceof HTMLElement) contents.push(event.target.innerText);
      });
      return contents;
    });
    await page.locator(".task-item", { hasText: "wake-up time" }).click();
    await drawer.getByText("wake-only.txt", { exact: true }).waitFor();
    await expect.poll(() => arrivals.evaluate((rows) => rows.join(""))).toContain("wake-only.txt");
    expect(await drawer.getByRole("button", { name: "Local" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
    expect(await drawer.getByText(/recovered/).count()).toBe(0);
  });
}, 45000);

it("centers hits inside a long message, steps through matches and finds a separate Aside turn", async () => {
  await runDemoJourney(
    "yaat-search-hits-",
    options,
    async (page, { origin }) => {
      await page.goto(origin);
      const input = page.getByPlaceholder("Search messages…");
      const find = async (query: string) => {
        await input.fill(query);
        await page
          .locator(".search-result-item", { hasText: new RegExp(query, "i") })
          .first()
          .click();
      };
      const current = () =>
        page.evaluate(() => {
          const hit = CSS.highlights.get("search-current")?.values().next().value;
          if (!(hit instanceof Range)) return null;
          const host = document.querySelector(".messages")!.getBoundingClientRect();
          const mark = hit.getBoundingClientRect();
          return {
            text: hit.toString(),
            centered:
              Math.abs(mark.top + mark.height / 2 - host.top - host.height / 2) < host.height / 8,
          };
        });
      await input.fill("UnpairedPin MissingPin OR orchidpin");
      await page
        .locator(".search-result-item", { hasText: /orchidpin/i })
        .first()
        .click();
      await expect.poll(current).toEqual({ text: "OrchidPin", centered: true });
      await page.getByRole("button", { name: "Next match" }).click();
      await expect.poll(current).toEqual({ text: "orchidpin", centered: true });
      await page.getByRole("button", { name: "Previous match" }).click();
      await expect.poll(current).toEqual({ text: "OrchidPin", centered: true });
      await page.keyboard.press("Escape");
      await expect.poll(current).toBeNull();
      await find("foldedpin");
      await page.locator("details[open]", { hasText: "FoldedPin" }).waitFor();
      await find("buriedpin");
      await expect.poll(async () => (await current())?.text).toBe("BuriedPin");
      await find("thistlepin");
      await expect.poll(async () => (await current())?.text).toBe("ThistlePin");
      await page.getByRole("button", { name: "Collapse", exact: true }).click();
      await expect.poll(current).toBeNull();
      await find("orchidpin");
      await expect.poll(async () => (await current())?.text).toBe("OrchidPin");
      await input.fill("");
      await expect.poll(current).toBeNull();
      await page.getByRole("button", { name: "Files", exact: true }).click();
      await page.getByTitle("Changes against the base branch").click();
      await page.locator("#msg-review-lines .file-ref").click();
      await page
        .getByRole("complementary", { name: "Files" })
        .getByText("webview/src/styles.css", { exact: true })
        .waitFor();
    },
    (dir, seed) => {
      const workspaces = loadAll(dir);
      const mobile = workspaces.find((ws) => ws.id === seed.workspaces.mobile)!;
      const anchor = mobile.messages!.find((m) => m.kind === "agent")!;
      const padding = "An ordinary line of the review.\n\n".repeat(35);
      const message = {
        id: "review-lines",
        kind: "user" as const,
        agentId: null,
        status: "done" as const,
        timestamp: Date.now(),
        content:
          "UnpairedPin\n\n" +
          padding +
          "OrchidPin\n\n" +
          padding +
          "orchidpin\n\n" +
          padding +
          "<details><summary>Review</summary>\n\nFoldedPin\n\n</details>\n\n" +
          "```txt\n" +
          "ab\n".repeat(5000) +
          "BuriedPin\n" +
          "ab\n".repeat(5000) +
          "```\n\n`webview/src/styles.css`",
      };
      mobile.messages!.push(message);
      saveWorkspace(dir, mobile);
      const aside = {
        ...mobile,
        id: "ws-review-aside",
        name: "Review",
        projectLink: undefined,
        agents: [],
        aside: {
          parentWorkspaceId: mobile.id,
          anchorMessageId: anchor.id,
          anchor: { messageId: anchor.id, content: anchor.content, author: "Reviewer" },
          advisors: {},
        },
        messages: [{ ...message, id: "review-aside", content: "Separate ThistlePin ThistlePin" }],
      };
      saveWorkspace(dir, aside);
      saveIndex(dir, [...workspaces.map((w) => w.id), aside.id]);
    },
  );
}, 45000);
