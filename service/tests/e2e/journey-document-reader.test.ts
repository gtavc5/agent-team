import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Locator } from "playwright";
import { expect, it } from "vitest";
import { ProjectStore } from "../../src/project/store";
import { historyMessage } from "../unit/helpers/history";
import { pilotBrowser, sandboxAgent } from "./pilot-browser";

it("reads documents in Files and Notes and runs only explicitly enabled HTML previews", async () => {
  const dirs: string[] = [];
  await pilotBrowser(
    (root) => {
      const cwd = join(root, "workspace");
      const store = new ProjectStore(root);
      store.save({
        id: "reader",
        name: "Reader project",
        schemaVersion: 2,
        status: "active",
        root: cwd,
        createdAt: 1,
        lead: { hostId: "local", workspaceId: "pilot" },
        leadWorkspaceId: "pilot",
      });
      const button = `<button onclick="this.textContent=self.origin">Check origin</button>`;
      for (const dir of [cwd, store.notesDir("reader")]) {
        dirs.push(dir);
        mkdirSync(dir, { recursive: true });
        writeFileSync(
          join(dir, "guide.md"),
          [
            "---",
            "title: Reader example",
            "tags: [alpha, beta]",
            "---",
            "# Guide",
            "",
            "Paragraph.\n\n".repeat(40),
            "## Details",
            "",
            "[Read source](./second.md:2-3) and [Open page](./sample.html).",
            "",
            "More.\n\n".repeat(45),
          ].join("\n"),
        );
        writeFileSync(join(dir, "second.md"), "# Second\nHello\nWorld\n");
        writeFileSync(
          join(dir, "sample.html"),
          `<!doctype html><link rel="stylesheet" href="style.css">${button}`,
        );
        writeFileSync(join(dir, "style.css"), "button { font-size: 23px }");
      }
      return [
        {
          hostId: "local",
          project: "Reader project",
          createdAt: 1,
          cwd,
          id: "pilot",
          name: "Reader",
          projectLink: { projectId: "reader", role: "lead" },
          agents: [sandboxAgent(root, cwd)],
          messages: [
            historyMessage(
              "snippet",
              [
                "Intro",
                "",
                "```md",
                "First",
                "",
                "Second",
                "```",
                "",
                "```html",
                button,
                "```",
              ].join("\n"),
              1,
              {
                agentId: "pilot-agent",
              },
            ),
          ],
        },
      ];
    },
    async (page) => {
      await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
      const blocked: { channel: string; message: string }[] = [];
      const expectStatic = async (frame: Locator) => {
        await frame.contentFrame().getByRole("button", { name: "Check origin" }).waitFor();
        expect(await frame.getAttribute("sandbox")).toBe("");
        const url = await frame.evaluate((el: HTMLIFrameElement) => el.src || "about:srcdoc");
        blocked.push({
          channel: "console",
          message: `Blocked script execution in '${url}' because the document's frame is sandboxed and the 'allow-scripts' permission is not set.`,
        });
      };
      const action = (root: Locator, name: string) =>
        root.getByRole("button", { name, exact: true });
      const checkFrame = async (root: Locator, file: boolean) => {
        const frame = root.locator("iframe");
        const content = frame.contentFrame();
        const check = content.getByRole("button", { name: "Check origin" });
        await expectStatic(frame);
        if (file) {
          expect(await check.evaluate((el) => getComputedStyle(el).fontSize)).toBe("23px");
          for (const [preset, width] of [
            ["mobile", 375],
            ["tablet", 768],
            ["desktop", 1280],
          ] as const) {
            await root.getByLabel("Viewport width").selectOption(preset);
            await expect.poll(() => check.evaluate(() => window.innerWidth)).toBe(width);
          }
          await root.getByLabel("Viewport width").selectOption("responsive");
          const [tab] = await Promise.all([
            page.waitForEvent("popup"),
            root.getByRole("link", { name: "Open preview in a new tab" }).click(),
          ]);
          await tab.getByRole("button", { name: "Check origin" }).waitFor();
          expect(await tab.evaluate(() => self.origin)).toBe("null");
          await tab.close();
          for (const dir of dirs) writeFileSync(join(dir, "style.css"), "button {font-size:31px}");
        }
        await action(root, "Run JS").click();
        await expect.poll(() => frame.getAttribute("sandbox")).toBe("allow-scripts");
        if (file) expect(await check.evaluate((el) => getComputedStyle(el).fontSize)).toBe("23px");
        await check.click();
        await content.getByRole("button", { name: "null" }).waitFor();
        if (file) {
          for (const dir of dirs) writeFileSync(join(dir, "style.css"), "button {font-size:23px}");
        }
        await action(root, "JS On").click();
        await expectStatic(frame);
      };
      const chat = page.locator(".messages");
      const intro = await chat.getByText("Intro", { exact: true }).elementHandle();
      await chat.getByText("First", { exact: true }).evaluate((el, start) => {
        const range = document.createRange();
        range.setStartBefore(start);
        range.setEndAfter(el);
        window.getSelection()!.removeAllRanges();
        window.getSelection()!.addRange(range);
      }, intro);
      await page.keyboard.press("ControlOrMeta+c");
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("Intro\n\nFirst");
      await checkFrame(chat, false);
      await page
        .locator("nav.side-rail")
        .getByRole("button", { name: "Files", exact: true })
        .click();
      const files = page.locator(".files-panel");
      await files.getByRole("button", { name: /^guide.md/ }).click();
      const read = async (root: Locator, narrow: boolean) => {
        await action(root, "Metadata · 2 fields").click();
        await root.getByText("Reader example").waitFor();
        await action(root, "Outline").click();
        const outline = root.getByRole("navigation", { name: "Document outline" });
        await outline.waitFor();
        expect(await root.getByRole("dialog", { name: "Outline" }).count()).toBe(narrow ? 1 : 0);
        expect(await root.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);

        await action(outline, "Details").click();
        if (narrow) await action(root, "Outline").click();
        await expect
          .poll(() => action(outline, "Details").getAttribute("aria-current"))
          .toBe("location");
        await action(root, "Outline").click();
        await root.getByRole("button", { name: "Copy link to section" }).last().click();
        expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
          "./guide.md#details",
        );
        await root.getByRole("heading", { name: "Details" }).evaluate((el) => {
          const selection = window.getSelection()!;
          const range = document.createRange();
          range.selectNode(el);
          selection.removeAllRanges();
          selection.addRange(range);
        });
        await page.keyboard.press("ControlOrMeta+c");
        await expect
          .poll(() => page.evaluate(() => navigator.clipboard.readText()))
          .toBe("## Details");
        await root.getByText("Read source").click();
        await root.locator("pre").getByText("Second", { exact: false }).first().waitFor();
        const mark = await root.locator(".code-mark").boundingBox();
        expect(mark?.height).toBe(36);
        await action(root, "Preview").click();
        await root.getByRole("heading", { name: "Second" }).waitFor();
        await action(root, "Back").click();
        await root.getByRole("heading", { name: "Details" }).waitFor();
        await action(root, "Forward").click();
        await root.getByRole("heading", { name: "Second" }).waitFor();
        writeFileSync(join(dirs[narrow ? 0 : 1], "second.md"), "# Updated\nHello\nWorld\n");
        await action(root, "Refresh").click();
        await root.getByRole("heading", { name: "Updated" }).waitFor();
        await action(root, "Back").click();
        await root.getByText("Open page").click();
        await checkFrame(root, true);
        await action(root, "Source").click();
        await root.locator("pre").getByText("Check origin", { exact: false }).first().waitFor();
        await action(root, "Preview").click();
        await expectStatic(root.locator("iframe"));
      };
      await page.setViewportSize({ width: 390, height: 844 });
      await page.evaluate(() => (document.documentElement.dataset.theme = "dark"));
      await read(files, true);
      await page.setViewportSize({ width: 1680, height: 960 });
      await page.evaluate(() => (document.documentElement.dataset.theme = "light"));
      await page.getByRole("button", { name: "Objectives of Reader project" }).click();
      await page.getByRole("button", { name: "Notes", exact: true }).click();
      await page.getByRole("treeitem", { name: "guide.md", exact: true }).click();
      await page.getByRole("treeitem", { name: "guide.md", exact: true }).click();
      expect(
        await page
          .locator(".bn-preview")
          .getByRole("button", { name: "Back", exact: true })
          .count(),
      ).toBe(0);
      await read(page.getByRole("main").filter({ has: page.locator(".bn-preview") }), false);
      return blocked;
    },
  );
}, 30_000);
