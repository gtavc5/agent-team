import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { crc32 } from "node:zlib";
import type { Locator } from "playwright";
import { expect, it } from "vitest";
import { yaatLayout } from "../../src/storage/layout";
import { ProjectStore } from "../../src/project/store";
import inputs from "../corpus/image-navigation.json";
import { historyMessage, userMessage } from "../unit/helpers/history";
import { pilotBrowser, sandboxAgent } from "./pilot-browser";

const pixel = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=",
  "base64",
);

function oversizedPng() {
  const text = Buffer.alloc(10 * 1024 * 1024, 0x61);
  text.write("Comment\0");
  const chunk = Buffer.alloc(12);
  chunk.writeUInt32BE(text.length);
  chunk.write("tEXt", 4);
  chunk.writeUInt32BE(crc32(text, crc32(chunk.subarray(4, 8))), 8);
  return Buffer.concat([
    pixel.subarray(0, -12),
    chunk.subarray(0, 8),
    text,
    chunk.subarray(8),
    pixel.subarray(-12),
  ]);
}

it("loads sandboxed PNG and SVG images in chat, Files and Notes", async () => {
  let docs = "",
    notes = "";
  await pilotBrowser(
    (root) => {
      const cwd = join(root, "workspace");
      const store = new ProjectStore(root);
      store.save({
        id: "image-project",
        name: "Image project",
        schemaVersion: 2,
        status: "active",
        root: cwd,
        createdAt: 1,
        lead: { hostId: "local", workspaceId: "image-pilot" },
        leadWorkspaceId: "image-pilot",
      });
      docs = join(cwd, "docs");
      notes = store.notesDir("image-project");
      const uploads = yaatLayout(root).uploadsDir;
      mkdirSync(uploads, { recursive: true });
      writeFileSync(join(uploads, "id.png"), pixel);
      const wideSvg =
        '<svg xmlns="http://www.w3.org/2000/svg" width="2000" height="400"><rect width="2000" height="400" fill="teal"/></svg>';
      for (const dir of [docs, notes]) {
        const nested = join(dir, "nested");
        const figures = join(dir, "figures");
        mkdirSync(figures, { recursive: true });
        mkdirSync(nested);
        writeFileSync(
          join(nested, dir === notes ? "note-guide.md" : "guide.md"),
          `![Small chart](${dir === notes ? "notes/figures" : "../figures"}/pixel.png?revision=1)\n\n![Wide chart](../figures/wide%20%E5%9B%BE.svg#chart)\n`,
        );
        writeFileSync(join(figures, "pixel.png"), pixel);
        writeFileSync(join(figures, "wide 图.svg"), wideSvg);
      }
      mkdirSync(join(notes, "nested", "figures"));
      writeFileSync(join(notes, "nested", "figures", "b.png"), pixel);
      appendFileSync(
        join(notes, "nested", "note-guide.md"),
        "\n![Attached](./figures/b.png)\n\nSee `notes/rules.md`.\n",
      );
      writeFileSync(join(notes, "rules.md"), "# Note rules\n");
      writeFileSync(join(docs, "figures", "图 a.png"), pixel);
      appendFileSync(
        join(docs, "nested", "guide.md"),
        "\n![Encoded](../figures/%E5%9B%BE%20a.png)\n",
      );
      writeFileSync(join(notes, "links.md"), "Open [the nested note](note-guide.md).\n");
      writeFileSync(join(notes, "figures", "standalone.svg"), wideSvg);
      // Use uncached URLs so the preceding Markdown preview cannot satisfy the native image load.
      writeFileSync(join(docs, "figures", "copy.png"), pixel);
      writeFileSync(join(docs, "figures", "copy 图.svg"), wideSvg);
      writeFileSync(join(docs, "figures", "large.png"), oversizedPng());
      writeFileSync(join(docs, "figures", "misrouted.png"), pixel);
      const base = { hostId: "local", project: "Image project", createdAt: 1, cwd };
      const lead = "image-pilot";
      // Leave the repository URL uncached for the Files response checks below.
      const wide = join(notes, "figures", "standalone.svg").replaceAll("\\", "/");
      return [
        {
          ...base,
          id: lead,
          name: "Image pilot",
          projectLink: { projectId: "image-project", role: "lead" },
          agents: [sandboxAgent(root, cwd)],
          messages: [
            historyMessage(
              "chart",
              `![Chart](<${wide}>)\n\n![Photo](uploads/id.png)\n\nSee \`notes/nested/note-guide.md\`.`,
              1,
              {
                agentId: "pilot-agent",
              },
            ),
            {
              ...userMessage("report", "![Result](figures/pixel.png)", 2),
              from: { role: "worker", workspaceId: "author", name: "Author" },
              reportKind: "final",
            },
          ],
        },
        {
          ...base,
          id: "author",
          name: "Author",
          cwd: docs,
          projectLink: { projectId: "image-project", role: "worker" },
          agents: [sandboxAgent(root, docs, "author-agent")],
          messages: [],
        },
        {
          ...base,
          id: "discussion",
          name: "Discussion",
          agents: [sandboxAgent(root, cwd, "advisor")],
          aside: {
            parentWorkspaceId: lead,
            anchorMessageId: "chart",
            anchor: { messageId: "chart", author: "Pilot Agent", content: "Chart" },
            advisors: {},
          },
          messages: [
            historyMessage("detail", "![Detail](docs/figures/pixel.png)", 3, {
              agentId: "advisor",
            }),
          ],
        },
      ];
    },
    async (page) => {
      const chat = page.locator(".messages");

      const loaded = async (name: string) => {
        const img = chat.getByRole("img", { name, exact: true });
        await img.evaluate((el: HTMLImageElement) => el.decode());
        return img;
      };
      const chart = await loaded(inputs.chart);
      await chart.click();
      const preview = page.getByRole("dialog", { name: "Chart" });
      expect(await preview.getByRole("img").getAttribute("src")).toBe(
        await chart.getAttribute("src"),
      );
      await preview.getByRole("button", { name: "Close" }).click();
      await (await loaded(inputs.upload)).click();
      const photo = page.getByRole("dialog", { name: "Photo" });
      expect(await photo.getByRole("link", { name: "Download" }).getAttribute("href")).toBe(
        "uploads/id.png?download=1",
      );
      await photo.getByRole("button", { name: "Close" }).click();
      await chat.getByRole("button", { name: "Expand", exact: true }).click();
      await loaded("Detail");
      await chat.getByText(/Pilot Agent Finished:$/).waitFor();
      const result = await loaded("Result");
      const author = page.locator(".task-item", { hasText: "Author" });
      await author.hover();
      await author.getByTitle("Actions for Author").click();
      await page.getByTitle("Delete session", { exact: true }).click();
      await page
        .getByRole("dialog")
        .getByRole("button", { name: "Delete session", exact: true })
        .click();
      await expect.poll(() => result.getAttribute("src")).toBeNull();
      await page
        .locator("nav.side-rail")
        .getByRole("button", { name: "Files", exact: true })
        .click();
      const panel = page.locator(".files-panel");
      for (const folder of inputs.folders)
        await panel.getByRole("button", { name: new RegExp("^" + folder) }).click();
      const checkPreview = async (
        entry: Locator,
        preview: Locator,
        location: "board" | "repository" | "workspace-note",
      ) => {
        const scope =
          location === "board"
            ? ["project", "image-project", "notes/"]
            : ["ws", "image-pilot", location === "repository" ? "/docs/" : "/notes/"];
        const [key, id, prefix] = scope;
        const assets = [
          ["pixel.png", "image/png", "Small chart", 1],
          ["wide 图.svg", "image/svg+xml", "Wide chart", 2000],
        ] as const;
        const responses = assets.map(([file]) =>
          page.waitForResponse((res) => {
            const url = new URL(res.url());
            return (
              url.pathname === "/api/file/raw" &&
              url.searchParams.get(key) === id &&
              url.searchParams
                .get("path")
                ?.replace(/\\/g, "/")
                .endsWith(`${prefix}figures/${file}`) === true
            );
          }),
        );
        const [results] = await Promise.all([Promise.all(responses), entry.click()]);
        for (const [i, [, mime, name, width]] of assets.entries()) {
          expect(results[i].status()).toBe(200);
          expect(results[i].headers()).toMatchObject({
            "content-type": mime,
            "content-security-policy": "sandbox",
            "x-content-type-options": "nosniff",
          });
          const image = preview.getByRole("img", { name });
          await expect
            .poll(() => image.evaluate((el: HTMLImageElement) => el.naturalWidth))
            .toBe(width);
        }
      };
      await checkPreview(
        panel.locator(".dir-entry-name").getByText(inputs.guide, { exact: true }),
        panel.locator(".file-markdown"),
        "repository",
      );
      const url = (path: string) => "api/file/raw?ws=image-pilot&path=" + encodeURIComponent(path);
      expect(await panel.getByRole("img", { name: "Encoded" }).getAttribute("src")).toBe(
        url(join(docs, "figures", "图 a.png")),
      );
      await panel.getByTitle("Parent folder").click();
      await panel.getByTitle("Parent folder").click();
      await panel.getByRole("button", { name: /^figures\// }).click();

      const reads: string[] = [];
      page.on("request", (request) => {
        const url = new URL(request.url());
        if (
          url.pathname === "/api/file/raw" &&
          url.searchParams.get("path")?.match(/\.(?:png|svg)$/)
        ) {
          reads.push(request.resourceType());
        }
      });
      async function checkCopy(name: string, dimensions = [1, 1]) {
        reads.length = 0;
        await panel.locator(".dir-entry-name").getByText(name, { exact: true }).click();
        const image = panel.getByRole("img");
        await image.evaluate((el: HTMLImageElement) => el.decode());
        expect(reads).toEqual(["image"]);
        const copy = panel.getByRole("button", { name: "Copy image" });
        await copy.press("Enter");
        await panel.getByRole("button", { name: "Copied" }).waitFor();
        expect(reads).toEqual(["image", "fetch"]);
        const actual = await page.evaluate(async () => {
          const [item] = await navigator.clipboard.read();
          const bitmap = await createImageBitmap(await item.getType("image/png"));
          const dimensions = [bitmap.width, bitmap.height];
          bitmap.close();
          return { types: item.types, dimensions };
        });
        expect(actual).toEqual({ types: ["image/png"], dimensions });
        return panel.getByRole("link", { name: "Download", exact: true });
      }
      await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
      const downloadLink = await checkCopy(inputs.copy.png);
      expect(await panel.getByRole("img").evaluate((el) => el.closest("a") === null)).toBe(true);
      const [download] = await Promise.all([page.waitForEvent("download"), downloadLink.click()]);
      expect(download.suggestedFilename()).toBe("copy.png");
      expect(await downloadLink.getAttribute("download")).toBe("copy.png");
      expect(await downloadLink.getAttribute("href")).toBe(
        url(join(docs, "figures", "copy.png")) + "&download=1",
      );
      expect(readFileSync(await download.path())).toEqual(pixel);
      await panel.getByTitle("Parent folder").click();
      await checkCopy(inputs.copy.svg, [2000, 400]);
      await panel.getByTitle("Parent folder").click();
      await checkCopy(inputs.copy.large);
      await panel.getByTitle("Parent folder").click();
      // An HTML page can be returned with HTTP 200 instead of the requested image.
      const html = await page.request.get(new URL("/", page.url()).href);
      await page.route(
        (u) =>
          u.pathname === "/api/file/raw" &&
          u.searchParams.get("path")?.endsWith("misrouted.png") === true,
        (route) => route.fulfill({ response: html }),
      );
      await panel.getByText(inputs.misrouted, { exact: true }).click();
      await panel.getByText(/response is not an image/i).waitFor();

      await checkPreview(
        chat.getByText(inputs.workspaceNote, { exact: true }),
        panel.locator(".file-markdown"),
        "workspace-note",
      );
      const rules = page.waitForRequest((req) => {
        const url = new URL(req.url());
        return (
          url.pathname === "/api/file" &&
          url.searchParams.get("path")?.replaceAll("\\", "/") ===
            join(notes, "rules.md").replaceAll("\\", "/")
        );
      });
      await panel.getByText(inputs.noteLink, { exact: true }).click();
      expect(new URL((await rules).url()).searchParams.get("ws")).toBe("image-pilot");
      await panel.getByRole("heading", { name: "Note rules" }).waitFor();
      await page.getByRole("button", { name: "Objectives of Image project" }).click();
      await page.getByRole("button", { name: "Notes", exact: true }).click();
      await page.getByRole("treeitem", { name: inputs.note, exact: true }).click();
      await checkPreview(
        page.getByText(inputs.nested, { exact: true }),
        page.getByRole("region", { name: "note-guide.md" }),
        "board",
      );
      const attachment = page
        .getByRole("region", { name: "note-guide.md" })
        .getByRole("img", { name: "Attached" });
      expect(await attachment.getAttribute("src")).toBe(
        "api/file/raw?project=image-project&path=notes%2Fnested%2Ffigures%2Fb.png",
      );
      await attachment.evaluate((el: HTMLImageElement) => el.decode());
    },
    { acceptDownloads: true },
  );
}, 30_000);
