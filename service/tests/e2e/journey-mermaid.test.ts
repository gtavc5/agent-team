import { expect, it } from "vitest";
import { pilotBrowser, sandboxAgent } from "./pilot-browser";

const layouts = [
  ["flowchart LR\nStart --> Finish", "Finish"],
  [
    "flowchart TD\nsubgraph Outer\nsubgraph Inner\nA --> B\nend\nend\nB -->|across| Outside",
    "across",
  ],
  ["stateDiagram-v2\nIdle --> Busy", "Busy"],
  ["classDiagram\nAnimal <|-- Zebra", "Zebra"],
  ["erDiagram\nCUSTOMER ||--o{ ORDER : places", "places"],
].map(([source, label]) => [`---\nconfig:\n  layout: elk\n---\n${source}`, label]);
const diagrams = [
  ...layouts,
  ['pie title Fruit\n"Apple" : 3', "Apple"],
  ['gitGraph\ncommit id: "first"', "first"],
  ["architecture-beta\nservice api(server)[Gateway]", "Gateway"],
  ['packet-beta\n0-7: "Header"', "Header"],
];

it("keeps diagrams off the initial chat path and renders ELK and parser diagrams on demand", async () => {
  await pilotBrowser(
    (root) => [
      {
        id: "diagram-pilot",
        name: "Diagrams",
        project: "Diagrams",
        cwd: root,
        hostId: "local",
        agents: [sandboxAgent(root, root)],
        messages: [
          {
            id: "examples",
            kind: "user",
            timestamp: 1,
            status: "done",
            agentId: null,
            content: diagrams.map(([src]) => `\`\`\`mermaid\n${src}\n\`\`\``).join("\n\n"),
          },
        ],
        createdAt: 1,
      },
    ],
    async (page) => {
      const blocks = page.locator("#msg-examples .code-block");
      await blocks.first().waitFor();
      const resources = () =>
        page.evaluate(() =>
          performance.getEntriesByType("resource").map((e) => new URL(e.name).pathname),
        );
      expect(
        (await resources()).filter((p) => /\/assets\/(?:elk|mermaid|graphviz)/i.test(p)),
      ).toEqual([]);
      const workers: string[] = [];
      page.on("worker", (worker) => workers.push(worker.url()));
      await page.evaluate(() => {
        window.Worker = class extends Worker {
          postMessage(
            message: { cmd?: string },
            options?: Transferable[] | StructuredSerializeOptions,
          ) {
            if (message.cmd === "layout") performance.mark("elk-layout");
            if (Array.isArray(options)) super.postMessage(message, options);
            else super.postMessage(message, options);
          }
        };
      });
      // Fail the first real worker load. The UI must surface the rejection,
      // and the same preview must work on retry rather than wedging the queue.
      await page.route(
        "**/elk-worker.min-*.js",
        (route) =>
          route.fulfill({
            contentType: "application/javascript",
            body: 'throw new Error("test worker failure")',
          }),
        { times: 1 },
      );
      await blocks.first().getByRole("button", { name: "Preview diagram" }).click();
      await page
        .locator("#msg-examples .code-block + [role=alert]")
        .filter({ hasText: "ELK worker error" })
        .waitFor();
      await blocks.first().getByRole("button", { name: "Show code" }).click();
      const count = () => page.evaluate(() => performance.getEntriesByName("elk-layout").length);
      for (const [i, [, label]] of diagrams.entries()) {
        const block = blocks.nth(i),
          before = await count();
        await block.getByRole("button", { name: "Preview diagram" }).click();
        const svg = block.locator(".diagram-preview > svg");
        await svg.waitFor();
        expect(await svg.textContent()).toContain(label);
        expect(await svg.getAttribute("viewBox")).toMatch(/^[-.\d]+ [-.\d]+ [\d.]+ [\d.]+$/);
        if (i < layouts.length) expect(await count()).toBeGreaterThan(before);
        if (i === 1) {
          const lengths = await svg
            .locator("path.flowchart-link")
            .evaluateAll((paths) => paths.map((p) => (p as SVGPathElement).getTotalLength()));
          expect(lengths).toHaveLength(2);
          expect(Math.min(...lengths)).toBeGreaterThan(0);
        }
      }
      expect(workers).toHaveLength(2);
      expect(workers[0]).toEqual(workers[1]);
      expect(new URL(workers[1]).origin).toBe(new URL(page.url()).origin);
      expect(new URL(workers[0]).pathname).toMatch(/^\/assets\/elk-worker\.min-[\w-]+\.js$/);
      expect(await resources()).toEqual(
        expect.arrayContaining([expect.stringMatching(/\/mermaid-parser-[\w-]+\.js$/)]),
      );
    },
  );
}, 45_000);
