import assert from "node:assert/strict";
import { mkdirSync, mkdtempDisposableSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { countCodeLines, assessTestLoc, measureTestLoc } from "./test-loc-ratio.mjs";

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
    "shared/contract.ts": "export {};\n",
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
      test: 1,
      prod: 7,
      testFiles: [{ path: "webview/tests/view.test.jsx", loc: 1 }],
    },
    {
      workspace: "service",
      test: 1,
      prod: 1,
      testFiles: [{ path: "service/tests/snap/replay.test.ts", loc: 1 }],
    },
    { workspace: "shared", prod: 1, test: 0, testFiles: [] },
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
      "file.tsx",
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
      "file.tsx",
    ),
    4,
  );

  assert.equal(countCodeLines("export default <div>\n{/* comment */}\n</div>;", "file.tsx"), 2);
  assert.equal(countCodeLines("const x = <div>(note):\n{/* comment */}\n</div>;", "file.tsx"), 2);
  assert.equal(countCodeLines('<div title="\\">\n{/* comment */}\n</div>;', "file.tsx"), 2);
});

test("uses UTF-16 parser spans around Unicode and JSX comments", () => {
  const source = [
    'const label = "中文 😀"; /*',
    "  only a comment",
    "*/",
    'export default <div title="中文😀">',
    "  {/* ignore */}",
    "  {/* ignore too */}<span>Keep</span>",
    "</div>;",
  ].join("\r\n");
  assert.equal(countCodeLines(source, "file.tsx"), 4);
});

const row = (workspace, test, prod, testFiles = []) => ({ workspace, test, prod, testFiles });

test("stays silent below workspace thresholds, including an empty workspace", () => {
  for (const webview of [row("webview", 99, 100), row("webview", 0, 0)])
    assert.deepEqual(assessTestLoc([webview, row("service", 149, 100)]), {
      level: "ok",
      message: "",
    });
});

test("warns inclusively for each workspace, including tests without production", () => {
  for (const [workspace, threshold] of [
    ["webview", 1],
    ["service", 1.5],
  ]) {
    for (const [tests, prod] of [
      [threshold * 10, 10],
      [threshold * 10 + 1, 10],
      [1, 0],
    ]) {
      const result = assessTestLoc([row(workspace, tests, prod), row("shared", 0, 100)]);
      assert.equal(result.level, "warn");
      assert.ok(result.message.startsWith(`Test LOC ratio warn (${workspace} >= ${threshold}:1)`));
    }
  }
});

test("reports both warnings, all measurements and the five largest test files in stable order", () => {
  const files = ["f", "b", "c", "d", "e", "a"].map((path) => ({ path, loc: 1 }));
  const result = assessTestLoc([
    row("webview", 6, 6, files),
    row("service", 3, 2),
    row("shared", 0, 2),
  ]);
  assert.equal(result.level, "warn");
  assert.deepEqual(result.message.split("\n"), [
    "Test LOC ratio warn (webview >= 1:1, service >= 1.5:1)",
    "Total: 9 test LOC / 10 production LOC = 0.9000:1",
    "webview: 6 test LOC / 6 production LOC = 1.0000:1",
    "service: 3 test LOC / 2 production LOC = 1.5000:1",
    "shared: 0 test LOC / 2 production LOC = 0.0000:1",
    "Largest test files (up to 5):",
    ...["a", "b", "c", "d", "e"].map((path) => "  1 LOC  " + path),
  ]);
});

test("includes shared production once and gives the global error precedence", () => {
  const workspaces = [row("webview", 15, 5), row("service", 0, 3)];
  for (const sharedProd of [1, 2]) {
    const result = assessTestLoc([...workspaces, row("shared", 0, sharedProd)]);
    assert.equal(result.level, "error");
    assert.ok(result.message.startsWith("Test LOC ratio error (Total >= 1.5:1)"));
  }
  assert.equal(assessTestLoc([...workspaces, row("shared", 0, 3)]).level, "warn");
});

test("fails closed with zero total production, even without tests", () => {
  for (const tests of [0, 1]) {
    const result = assessTestLoc([row("service", tests, 0)]);
    assert.equal(result.level, "error");
    assert.match(result.message, /Total production LOC is zero/);
  }
});
