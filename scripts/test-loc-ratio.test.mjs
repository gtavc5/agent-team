import assert from "node:assert/strict";
import { mkdirSync, mkdtempDisposableSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { countCodeLines, formatTestLocFailure, measureTestLoc } from "./test-loc-ratio.mjs";

test("scans non-blank, non-comment code lines and excludes generated or fixture trees", () => {
  using sandbox = mkdtempDisposableSync(join(tmpdir(), "yaat-test-loc-"));
  const files = {
    "webview/src/view.tsx": [
      "// module header comment",
      "",
      "export function View() {",
      "  return (",
      "    <div>",
      "      {/* JSX comment excluded */}",
      "      <span>ok</span>",
      "    </div>",
      "  );",
      "}",
      "",
    ].join("\r\n"),
    "webview/src/styles.css": "body {}\n",
    "webview/tests/view.test.jsx": "// test comment\n\ntest();\n",
    "webview/tests/fixtures/tape.js": "fixture();\n",
    "service/src/main.mts": "/* block\n * comment\n */\nexport {}; // inline comment\n",
    "service/src/node_modules/dependency.cjs": "dep();\n",
    "service/tests/snap/replay.test.ts": "\n  \t \ntest();\n",
    "service/tests/snap/input.snap.md": "# snapshot\n",
    "service/tests/snap/replay.jsonl": "{}\n",
    "service/tests/snap/metadata.json": "{}\n",
    "service/tests/corpus/generated.ts": "fixture();\n",
    "service/tests/dist/replay.test.js": "test();\n",
  };
  for (const [file, content] of Object.entries(files)) {
    const target = join(sandbox.path, file);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
  assert.deepEqual(measureTestLoc(sandbox.path), [
    {
      workspace: "webview",
      cap: 70,
      test: 1,
      prod: 7,
      testFiles: [{ path: "webview/tests/view.test.jsx", loc: 1 }],
    },
    {
      workspace: "service",
      cap: 108,
      test: 1,
      prod: 1,
      testFiles: [{ path: "service/tests/snap/replay.test.ts", loc: 1 }],
    },
  ]);
});

test("excludes blank lines, shebangs, single-line comments, and multi-line block comments", () => {
  assert.equal(countCodeLines(""), 0);
  assert.equal(countCodeLines("   \n\t\r\n\uFEFF  \n"), 0);
  assert.equal(countCodeLines("\u00A0\n\u2003\r\u3000\u2028\u2029"), 0);
  assert.equal(countCodeLines("// comment\rconst x = 1;\r"), 1);
  assert.equal(countCodeLines("const a = 1;\u2028// line sep comment\u2029const b = 2;"), 2);
  assert.equal(countCodeLines("#!/usr/bin/env node\n// comment\n/* block\ncomment */\n"), 0);
  assert.equal(countCodeLines("const a = 1"), 1);
  assert.equal(
    countCodeLines(
      [
        "/** JSDoc header",
        " * spanning lines",
        " */",
        "const a = 1; // trailing line comment",
        "const b = /* inline block */ 2;",
        "const c = 3; /* trailing block start",
        "  middle of block",
        "  end of block */",
        "/* leading block start",
        "  end before code */ const d = 4;",
        "/* standalone 1 */ /* standalone 2 */",
      ].join("\n"),
    ),
    4,
  );
});

test("preserves comment-like tokens inside strings, templates, and regular expressions", () => {
  assert.equal(
    countCodeLines(
      [
        'const s1 = "// not a comment";',
        "const s2 = '/* also not a comment */';",
        'const s3 = "escaped quote \\" /* still string */ // still";',
        'const s4 = "escaped slash \\\\"; /* real block comment',
        "  excluded second line",
        "*/",
        'const s5 = "line continuation \\\r\nstill string";',
      ].join("\n"),
    ),
    6,
  );

  assert.equal(
    countCodeLines(
      [
        "const tpl = `header // not comment",
        "",
        "/* still template literal */",
        "\\` escaped backtick and \\${ /* still literal */ }",
        "${",
        "  // comment inside template expression",
        "  /* block comment",
        "     inside template expression */",
        "  `nested ${/* inner comment */ value}`",
        "}",
        "footer`;",
      ].join("\n"),
    ),
    7,
  );

  assert.equal(
    countCodeLines(
      [
        "const re1 = /https?:\\/\\/example\\.com/g; /* real comment",
        "  excluded line */",
        "const re2 = /[/]\\/\\/char-class/; // trailing comment",
        "const div = (a + b) / c / d; // division, not regex; trailing comment",
        "if (ready) /[/*]/.test(input);",
        "/* real comment after control-paren regex */",
        'const after = "*/";',
      ].join("\n"),
    ),
    5,
  );

  assert.equal(countCodeLines("for await (const x of xs) /[/*]/.test(x);\nnext();"), 2);
  assert.equal(countCodeLines("const x = { valueOf: () => 4 } / 2 /*\n comment\n */;"), 2);
});

test("handles JSX comments, JSX text, generic TSX signatures, and empty JS blocks", () => {
  assert.equal(
    countCodeLines(
      [
        "export function Card({ title }: { title: string }) {",
        "  try {",
        "    run();",
        "  } catch {",
        "    /* JS catch brace after comment still counts */",
        "  }",
        "  return (",
        "    <section",
        "      // attribute line comment",
        "      /* attribute",
        "         block comment */",
        '      data-url="https://example.com/*not-comment*/"',
        "    >",
        "      {/* single-line JSX comment */}",
        "      {",
        "        /* multi-line",
        "           JSX comment */",
        "      }",
        "      {// line comment inside JSX braces",
        "      }",
        "      <span>{/* inline JSX comment */}</span>",
        "      <div>",
        "        // rendered JSX text counts as code",
        "      </div>",
        "    </section>",
        "  );",
        "}",
      ].join("\n"),
      true,
    ),
    16,
  );

  assert.equal(
    countCodeLines(
      [
        "type Identity = <T>(",
        "  value: T, // don't confuse apostrophe in comment",
        ") => T;",
        "// real comment after generic function type, not JSX text",
        "export const id: Identity = <T,>(value: T) => value;",
      ].join("\n"),
      true,
    ),
    4,
  );

  assert.equal(countCodeLines("export default <div>\n{/* comment */}\n</div>;", true), 2);
  assert.equal(countCodeLines("const x = <div>(note):\n{/* comment */}\n</div>;", true), 2);
  assert.equal(countCodeLines('<div title="\\">\n{/* comment */}\n</div>;', true), 2);
});

test("accepts both workspaces at or below their exact caps", () => {
  assert.equal(
    formatTestLocFailure([
      { workspace: "webview", test: 70, prod: 100, cap: 70 },
      { workspace: "service", test: 108, prod: 100, cap: 108 },
    ]),
    "",
  );
});

test("reports each violation with exact totals and its five biggest files in stable order", () => {
  const testFiles = ["f", "b", "e", "c", "d", "a"].map((name) => ({
    path: `webview/tests/${name}.ts`,
    loc: name === "a" ? 18 : 10,
  }));
  assert.equal(
    formatTestLocFailure([
      { workspace: "webview", test: 68, prod: 100, cap: 67, testFiles },
      {
        workspace: "service",
        test: 106,
        prod: 100,
        cap: 105,
        testFiles: [{ path: "service/tests/a.mjs", loc: 106 }],
      },
    ]),
    [
      "Test-to-production code LOC ratio guard failed:",
      "webview: 68 test LOC / 100 production LOC = 0.680000:1; cap 0.67:1",
      "Largest test files (up to 5):",
      "  18 LOC  webview/tests/a.ts",
      "  10 LOC  webview/tests/b.ts",
      "  10 LOC  webview/tests/c.ts",
      "  10 LOC  webview/tests/d.ts",
      "  10 LOC  webview/tests/e.ts",
      "service: 106 test LOC / 100 production LOC = 1.060000:1; cap 1.05:1",
      "Largest test files (up to 5):",
      "  106 LOC  service/tests/a.mjs",
      "This cap is an intentional engineering design constraint. Do not silently raise it or exclude real tests.",
      "Redesign the tests, consolidate duplicate harnesses, or remove low-signal permutations instead.",
    ].join("\n"),
  );
});

test("fails closed when the production denominator is zero", () => {
  const failure = formatTestLocFailure([
    { workspace: "service", test: 0, prod: 0, cap: 105, testFiles: [] },
  ]);
  assert.match(failure, /0 test LOC \/ 0 production LOC = undefined .*; cap 1\.05:1/);
});
