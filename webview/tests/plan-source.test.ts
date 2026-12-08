// @vitest-environment node
import { expect, it } from "vitest";
import { CHAT_AGGREGATE_CAP, MAX_MD_BLOCK_CHARS, planSource } from "../src/ui/planSource";
import { utf8Length } from "../src/ui/format";

function formattedJson(kb: number, edgeRows = 0) {
  const edges = Array<string>(edgeRows).fill("short");
  return JSON.stringify(
    [...edges, ...Array<string>(kb).fill("界" + "x".repeat(1015)), ...edges],
    null,
    2,
  );
}
const minifiedJson = (kb: number) => JSON.stringify({ data: "x".repeat(kb * 1024 - 11) });
const paragraphs = (count: number, size: number) =>
  Array.from({ length: count }, (_, i) => `${i}: ${"x".repeat(size)}`).join("\n\n");

it.each([
  ["short text", "Keep *Markdown* exactly.\r\n"],
  ["the block limit", "x".repeat(MAX_MD_BLOCK_CHARS)],
  [
    "a 30 KB details report",
    `<details>\n<summary>Report</summary>\n\n${paragraphs(20, 1500)}\n\n</details>`,
  ],
])("planSource leaves %s untouched", (_, text) => {
  expect(planSource(text)).toMatchObject({ text, raws: [] });
});

it("planSource keeps the incident prompt and substitutes both oversized JSON blocks", () => {
  const prompt = "Show data:";
  const blocks = [formattedJson(672), formattedJson(202, 7)];
  const { text, raws, marker } = planSource([prompt, ...blocks].join("\n\n") + "\n\n");
  expect(raws).toHaveLength(2);
  const fences = new RegExp(`^\`{3}${marker}[01]\\n[\\s\\S]*?^\`{3}$`, "gm");
  expect(text.match(fences)?.map((fence) => fence.split("\n")[0])).toEqual([
    `\`\`\`${marker}0`,
    `\`\`\`${marker}1`,
  ]);
  const remaining = text.replace(fences, "");
  expect(remaining.trim()).toBe(prompt);
  expect(Math.max(...remaining.split("\n\n").map((block) => block.length))).toBeLessThanOrEqual(
    MAX_MD_BLOCK_CHARS,
  );
  for (const [index, { raw, lines, bytes, head, tail }] of raws.entries()) {
    expect(raw).toBe(blocks[index]);
    expect(lines).toBe(raw.split("\n").length);
    expect(bytes).toBe(Buffer.byteLength(raw));
    expect(head.split("\n").length).toBeLessThanOrEqual(6);
    expect(head.length).toBeLessThanOrEqual(400);
    expect(tail.split("\n").length).toBeLessThanOrEqual(4);
    expect(tail.length).toBeLessThanOrEqual(240);
  }
});

it("planSource retains log prefixes in the excerpt and its raw source", () => {
  const log = Array.from({ length: 1000 }, (_, i) => `[INFO]: finished processing job ${i}`).join(
    "\n",
  );
  const { text, raws, marker } = planSource(log);
  expect(text.startsWith(`\`\`\`${marker}0\n`)).toBe(true);
  expect(raws).toMatchObject([{ raw: log }]);
  expect(raws[0].head).toMatch(/^\[INFO\]:/);
  expect(raws[0].tail).toMatch(/\[INFO\]: finished processing job 999$/);
});

it("planSource elides characters rather than lines in 874 KB of minified JSON", () => {
  const raw = minifiedJson(874);
  const { raws } = planSource(raw);
  expect(raws).toMatchObject([{ raw, lines: 1 }]);
  expect(raws[0].head).toMatch(/…$/);
  expect(raws[0].tail).toMatch(/^…/);
  expect(raws[0].elisionLabel).toMatch(/more chars · 874\.0 KB$/);
});

it.each([
  ["\n", "", "```"],
  ["\n\n", "", "~~~"],
  ["\n\n", "   ", "```"],
  ["\n", "  ", "~~~"],
])(
  "planSource unwraps fenced code after prose separated by %j with indent %j",
  (separator, indent, outerFence) => {
    const raw = `const marker = "yaat-excerpt-0 \`\`\`\`";\n${"// long comment\n".repeat(2000)}end();`;
    const input = `Here is the code:${separator}${indent}${outerFence}js example\n${raw}\n${indent}${outerFence}`;
    const { text, raws, marker } = planSource(input);
    expect(raws).toMatchObject([{ raw, language: "js" }]);
    expect(input).not.toContain(marker);
    expect(text.startsWith(`Here is the code:${separator}\`\`\`\`\`${marker}0\n`)).toBe(true);
    expect(text.endsWith("\n`````")).toBe(true);
    expect(planSource(input).marker).toBe(marker);
  },
);

it.each([
  ["Finished:", formattedJson(50)],
  ["Progress:", minifiedJson(50)],
])("planSource preserves the %s report prefix as Markdown prose", (prefix, raw) => {
  const { text, raws, marker } = planSource(`${prefix}\n${raw}`, { workerPrefix: prefix });
  expect(text.startsWith(`${prefix}\n\n\`\`\`${marker}0\n`)).toBe(true);
  expect(raws).toMatchObject([{ raw }]);
});

it("planSource folds only the tail of a 200 KB document and keeps folded fences intact", () => {
  const input = paragraphs(200, 1024);
  expect(planSource(input)).toMatchObject({ text: input, raws: [] });
  const { text, raws, marker } = planSource(input, { aggregateCap: CHAT_AGGREGATE_CAP });
  const fence = `\`\`\`${marker}0\n`;
  const kept = text.slice(0, text.indexOf(fence));
  expect(raws).toHaveLength(1);
  expect(kept.length).toBeGreaterThan(CHAT_AGGREGATE_CAP - 1100);
  expect(kept.length).toBeLessThanOrEqual(CHAT_AGGREGATE_CAP);
  expect(kept + raws[0].raw).toBe(input);
  expect(text.split(fence)).toHaveLength(2);

  // Aggregate fold starting directly on a fenced block must preserve the mixed tail verbatim.
  const fencedTail = `\`\`\`js\nconsole.log("${"x".repeat(2500)}");\n\`\`\`\n\nTail prose\n\n\`\`\`py\nprint(2)\n\`\`\``;
  const prefix = `${paragraphs(126, 1024)}\n\n`;
  expect(prefix.length).toBeLessThan(CHAT_AGGREGATE_CAP);
  const mixed = prefix + fencedTail;
  const folded = planSource(mixed, { aggregateCap: CHAT_AGGREGATE_CAP });
  const foldedKeep = folded.text.slice(
    0,
    folded.text.search(new RegExp(`\`+${folded.marker}0\\n`)),
  );
  expect(folded.raws).toHaveLength(1);
  expect(folded.raws[0].language).toBeUndefined();
  expect(folded.raws[0].raw).toBe(fencedTail);
  expect(foldedKeep + folded.raws[0].raw).toBe(mixed);
});

it("utf8Length matches TextEncoder across ASCII, CJK, surrogate pairs and unpaired surrogates", () => {
  for (const sample of ["", "ascii", "中文界", "a🚀b", "\ud800", "\udc00", "\ud800x\udc00"]) {
    expect(utf8Length(sample)).toBe(new TextEncoder().encode(sample).length);
  }
});
