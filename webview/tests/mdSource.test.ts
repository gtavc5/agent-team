// @vitest-environment node
import { expect, it } from "vitest";
import { prepareSource } from "../src/chat/mdSource";

it.each([
  ["长度为$n$; SiO$_2$", "长度为$$n$$; SiO$$_2$$"],
  [
    String.raw`so \(\text{中文 a_b} + \mathrm{x_1}\) holds`,
    String.raw`so $$\text{中文 a\_b} + \mathrm{x_1}$$ holds`,
  ],
  [String.raw`区间为\(\left[0,1\right)\)`, String.raw`区间为$$\left[0,1\right)$$`],
  [
    String.raw`\(\begin{matrix}(a\\)b\end{matrix}\)`,
    String.raw`$$\begin{matrix}(a\\)b\end{matrix}$$`,
  ],
  [
    String.raw`$$\text{first_item $x_i$ last_item}$$`,
    "$$\n" + String.raw`\text{first\_item $x_i$ last\_item}` + "\n$$",
  ],
  ["- sum:\n  \\[ \\sum_i x_i \\]\n", "- sum:\n  $$\n  \\sum_i x_i\n  $$\n"],
  [
    "$$\\begin{aligned}\na &= b\n\\end{aligned}$$\n\nAfter.",
    "$$\n\\begin{aligned}\na &= b\n\\end{aligned}\n$$\n\nAfter.",
  ],
  ["$$ some text\n\nlater $x$", "\\$\\$ some text\n\nlater $$x$$"],
  ["write $$...$$ or $$…$$ then $x$", String.raw`write \$\$...\$\$ or \$\$…\$\$ then $$x$$`],
  ["It`s $x$ fine\n\nand `code $a$b`", "It`s $$x$$ fine\n\nand `code $a$b`"],
])("normalizes TeX in %s without swallowing adjacent text", (source, text) => {
  expect(prepareSource(source)).toEqual({ text, hasMath: true });
});

it.each([
  "costs $5 and $10",
  "set $HOME and ${USER}",
  '{"$ref": "#/$defs/Node"}',
  ".debug$S vs .debug$T",
  "awk '{ if ($0 ~ /^[0-9]+$/) print $1 }'",
  "unbalanced $x_{1$",
  String.raw`write "\(x\)" or use /\(x\)/`,
  String.raw`\s*\(x\)*`,
  String.raw`\((?:a|b)\)`,
  String.raw`*\[interrupted\]* and a\[0\]`,
  "$\\alpha 是角度$",
  "run `echo $a$b` then\n\n```sh\necho $x$ \\(y\\)\n```\n",
  "> ~~~\n> echo $a$b\n> ~~~",
  "~~~sh\r\necho $a$b\r\n~~~\r\n",
  "GET https://example.test/a?$select=subject&$top=5",
  "see [docs](https://example.test/$v$/x)",
  "<https://example.test/中文> 和 [中文](https://example.test/中文)",
])("leaves non-TeX syntax byte-exact: %s", (text) => {
  expect(prepareSource(text)).toEqual({ text, hasMath: false });
});

it.each([
  ["www.example.com。下一句", "[www.example.com](http://www.example.com)。下一句"],
  ["访问https://x.com/a.。好", "访问<https://x.com/a>.。好"],
  ["见“https://x.com/a”——然后", "见“<https://x.com/a>”——然后"],
])("retains the punctuation around %s", (source, text) => {
  expect(prepareSource(source)).toEqual({ text, hasMath: false });
});

it.each([
  ["~/runs/~~old~~/x.json", String.raw`~/runs/\~\~old\~\~/x.json`],
  ["~/runs/~~old~~/loss_v2.json", String.raw`~/runs/\~\~old\~\~/loss\_v2.json`],
  ["~~旧方案~~"],
  ["~~改 src/a.ts~~"],
  ["~~src/old.ts~~"],
  ["~~src/a.ts 和 src/b.ts~~"],
  ["~~src/old/~~"],
  ["~~/abs/old_v2.ts~~", String.raw`~~/abs/old\_v2.ts~~`],
  ["~~~/runs/old_v2.json~~", String.raw`~~~/runs/old\_v2.json~~`],
  ["~user/foo"],
])("keeps literal path tildes or strikethrough in thinking prose: %s", (source, text = source) => {
  expect(prepareSource(String.raw`Compare ${source} and \(L=\sum_i x_i^2\)`, true)).toEqual({
    text: String.raw`Compare ${text} and $$L=\sum_i x_i^2$$`,
    hasMath: true,
  });
});

it("handles truncated fences, escapes and delimiters", () => {
  for (const source of ["\\", "$", "$$", "`", "```", "\\[a", "\\(", "$a", "$$a", "$\\"]) {
    expect(() => prepareSource(source)).not.toThrow();
  }
});

it("bounds expensive scans in normal and thinking source", () => {
  for (const [source, thinking] of [
    ["\\(a ".repeat(20_000) + "[^x]\\)", false],
    [String.raw`\(\text{中文 ${"{".repeat(10_000)}x${"}".repeat(10_000)}}\)`, false],
    ["``a ```b ````c ".repeat(20_000), false],
    ["$$a$$ b\n".repeat(20_000), false],
    ["https://x.com/中".repeat(10_000), false],
    ["src/_x_/*/".repeat(20_000), true],
    [String.raw`\[ -f x `.repeat(20_000) + String.raw`\]`, true],
    [' --grep="*'.repeat(12_000), true],
  ] as const) {
    const start = performance.now();
    prepareSource(source, thinking);
    expect(performance.now() - start, source.slice(0, 12)).toBeLessThan(300);
  }
});
