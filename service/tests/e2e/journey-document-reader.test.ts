import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Locator, Page } from "playwright";
import { expect, it } from "vitest";
import { ProjectStore } from "../../src/project/store";
import { historyMessage } from "../unit/helpers/history";
import { pilotBrowser, sandboxAgent } from "./pilot-browser";

const button = `<button onclick="this.textContent=self.origin">Check origin</button>`;
const action = (root: Locator, name: string) => root.getByRole("button", { name, exact: true });

function previewChecks(page: Page) {
  const blocked: { channel: string; message: RegExp }[] = [];
  const expectStatic = async (frame: Locator) => {
    await frame.contentFrame().getByRole("button", { name: "Check origin" }).waitFor();
    expect(await frame.getAttribute("sandbox")).toBe("");

    blocked.push({ channel: "console", message: /Blocked script execution.*sandboxed/i });
  };
  const checkFrame = async (root: Locator, dir?: string) => {
    const frame = root.locator("iframe");
    const content = frame.contentFrame();
    const check = content.getByRole("button", { name: "Check origin" });
    await expectStatic(frame);

    const style = () =>
      check.evaluate((el) => getComputedStyle(el).getPropertyValue("--version").trim());
    if (dir) {
      expect(await style()).toBe("original");
      const viewport = root.getByLabel("Viewport width");
      for (const preset of ["mobile", "tablet", "desktop"]) {
        await viewport.selectOption(preset);
        const label = await viewport.locator("option:checked").innerText();
        const advertised = Number(/(\d+)\s*px/.exec(label)?.[1]);
        await expect.poll(() => check.evaluate(() => window.innerWidth)).toBe(advertised);
      }
      await viewport.selectOption("responsive");
      const [tab] = await Promise.all([
        page.waitForEvent("popup"),
        root.getByRole("link", { name: "Open preview in a new tab" }).click(),
      ]);
      await tab.getByRole("button", { name: "Check origin" }).waitFor();
      expect(await tab.evaluate(() => self.origin)).toBe("null");
      await tab.close();

      writeFileSync(join(dir, "style.css"), "button { --version: updated }");
    }
    await action(root, "Run JS").click();
    await expect.poll(() => frame.getAttribute("sandbox")).toBe("allow-scripts");

    if (dir) expect(await style()).toBe("original");
    await check.click();
    await content.getByRole("button", { name: "null" }).waitFor();
    await action(root, "JS On").click();
    await expectStatic(frame);
  };

  return { checkFrame, expectStatic, blocked };
}

it("copies across Markdown snippets and runs chat HTML only on request", async () => {
  await pilotBrowser(
    (root) => [
      {
        id: "pilot",
        hostId: "local",
        name: "Chat",
        project: "Chat",
        createdAt: 1,
        cwd: root,
        agents: [sandboxAgent(root, root)],
        messages: [
          historyMessage(
            "snippet",
            ["Intro", "", "```md", "First", "", "Second", "```", "", "```html", button, "```"].join(
              "\n",
            ),
            1,
            {
              agentId: "pilot-agent",
            },
          ),
        ],
      },
    ],
    async (page) => {
      const { checkFrame, blocked } = previewChecks(page);
      await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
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
      await checkFrame(chat);

      return blocked;
    },
  );
}, 15000);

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
        writeFileSync(join(dir, "style.css"), "button { --version: original }");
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
          messages: [],
        },
      ];
    },
    async (page) => {
      await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);

      const { checkFrame, expectStatic, blocked } = previewChecks(page);
      await page
        .getByRole("navigation")
        .getByRole("button", { name: "Files", exact: true })
        .click();
      const files = page.getByRole("complementary", { name: "Files" });
      await files.getByRole("button", { name: /^guide.md/ }).click();
      const read = async (root: Locator, narrow: boolean, dir: string) => {
        await root.getByRole("button", { name: /^Metadata/ }).click();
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

        const mark = root.locator(".code-mark");
        await mark.waitFor();
        const lineHeight = await root
          .locator("pre code")
          .evaluate((el) => parseFloat(getComputedStyle(el).lineHeight));
        expect((await mark.boundingBox())!.height / lineHeight).toBeCloseTo(2, 1);
        await action(root, "Preview").click();
        await root.getByRole("heading", { name: "Second" }).waitFor();
        await action(root, "Back").click();
        await root.getByRole("heading", { name: "Details" }).waitFor();
        await action(root, "Forward").click();
        await root.getByRole("heading", { name: "Second" }).waitFor();
        writeFileSync(join(dir, "second.md"), "# Updated\nHello\nWorld\n");
        await action(root, "Refresh").click();
        await root.getByRole("heading", { name: "Updated" }).waitFor();
        await action(root, "Back").click();
        await root.getByText("Open page").click();
        await checkFrame(root, dir);
        await action(root, "Source").click();
        await root.locator("pre").getByText("Check origin", { exact: false }).first().waitFor();
        await action(root, "Preview").click();
        await expectStatic(root.locator("iframe"));
      };
      await page.setViewportSize({ width: 390, height: 844 });
      await read(files, true, dirs[0]);
      await page.setViewportSize({ width: 1680, height: 960 });
      await page.getByRole("button", { name: "Objectives of Reader project" }).click();
      await page.getByRole("button", { name: "Notes", exact: true }).click();
      await page.getByRole("treeitem", { name: "guide.md", exact: true }).click();
      await page.getByRole("treeitem", { name: "guide.md", exact: true }).click();

      const notes = page.getByRole("region", { name: "guide.md" });
      await notes.waitFor();
      expect(await action(notes, "Back").count()).toBe(0);
      await read(page.getByRole("main").getByRole("region"), false, dirs[1]);
      return blocked;
    },
  );
}, 30_000);
