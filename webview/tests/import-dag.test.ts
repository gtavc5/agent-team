// @vitest-environment node
import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import { relative, resolve, sep } from "node:path";
import ts from "typescript";
import { it } from "vitest";

const root = resolve(import.meta.dirname, "../src");
// Groups at the same level may only depend on lower levels.
const levels =
  "domain,ui dev state viewport,workspace chat,composer,usage panels project sidebar shell"
    .split(" ")
    .map((group) => group.split(","));
function subsystem(file: string) {
  const parts = relative(root, file).split(sep);
  return parts.length === 1 ? "shell" : parts[0];
}

function importSpecifier(node: ts.Node) {
  if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return node.moduleSpecifier;
  if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword)
    return node.arguments[0];
  if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument))
    return node.argument.literal;
}

it("keeps source imports acyclic and pointing down the subsystem layers", () => {
  const files = globSync("**/*.{ts,tsx}", { cwd: root }).map((file) => resolve(root, file));
  const done = new Set<string>();
  function visit(file: string, path: string[]) {
    if (done.has(file)) return;
    assert(!path.includes(file), [...path, file].join(" → "));
    const owner = subsystem(file);
    const level = levels.findIndex((group) => group.includes(owner));
    assert(level >= 0, "Unknown subsystem: " + owner);
    function inspect(node: ts.Node) {
      const spec = importSpecifier(node);
      if (spec) assert(ts.isStringLiteralLike(spec), "Nonliteral import in " + file);
      if (spec?.text.startsWith(".")) {
        const target = ts.resolveModuleName(spec.text, file, options, ts.sys).resolvedModule;
        const dep = target && resolve(target.resolvedFileName);
        if (dep && files.includes(dep)) {
          if (owner !== subsystem(dep))
            assert(levels.slice(0, level).flat().includes(subsystem(dep)), file + " → " + dep);
          visit(dep, [...path, file]);
        }
      }
      ts.forEachChild(node, inspect);
    }
    inspect(ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest));
    done.add(file);
  }
  const options = { moduleResolution: ts.ModuleResolutionKind.Bundler };
  for (const file of files) visit(file, []);
});
