// @vitest-environment node
import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import { relative, resolve, sep } from "node:path";
import { importSpecifiers, resolveSource } from "../../scripts/dev/source-syntax.ts";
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

it("keeps source imports acyclic and pointing down the subsystem layers", () => {
  const files = new Set(
    globSync("**/*.{ts,tsx}", { cwd: root }).map((file) => resolve(root, file)),
  );
  const done = new Set<string>();
  function visit(file: string, path: string[]) {
    if (done.has(file)) return;
    assert(!path.includes(file), [...path, file].join(" → "));
    const owner = subsystem(file);
    const level = levels.findIndex((group) => group.includes(owner));
    assert(level >= 0, "Unknown subsystem: " + owner);
    for (const specifier of importSpecifiers(file, readFileSync(file, "utf8"))) {
      const dep = resolveSource(file, specifier);
      if (!dep || !files.has(dep)) continue;
      if (owner !== subsystem(dep))
        assert(levels.slice(0, level).flat().includes(subsystem(dep)), file + " → " + dep);
      visit(dep, [...path, file]);
    }
    done.add(file);
  }
  for (const file of files) visit(file, []);
});
