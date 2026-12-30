import {
  parseFrontmatter,
  type NormalizedBuildSystemPromptOptions,
} from "@earendil-works/pi-coding-agent";
import { lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { basename, dirname, join, relative, sep } from "node:path";
import { acpProfileLayout } from "../storage/layout";
import { resolvePiAgentDir } from "./primitives/config";

const stat = (file: string) => lstatSync(file, { throwIfNoEntry: false });

function workspaceWalk(cwd: string) {
  const dirs: string[] = [];
  for (let dir = realpathSync(cwd); ; dir = dirname(dir)) {
    dirs.push(dir);
    const git = stat(join(dir, ".git"));
    if (git?.isDirectory() || git?.isFile()) return dirs;
    if (dir === dirname(dir)) return [];
  }
}

function inlineRules(dirs: string[], roots: string[], home: string) {
  // Unknown plugin rules and @[...]() expansion can consume either budget.
  for (const root of roots) {
    if (
      stat(join(root, "rules")) ||
      stat(join(root, "rules.json")) ||
      stat(join(root, "plugins.json"))
    )
      return;
    const plugins = join(root, "plugins");
    if (stat(plugins) && readdirSync(plugins).length) return;
  }
  const rules = new Map<string, string>();
  let bytes = 0;
  for (const dir of [...dirs, home, join(home, "config")]) {
    for (const name of ["AGENTS.md", "GEMINI.md"]) {
      const file = join(dir, name);
      const info = stat(file);
      if (!info) continue;
      // agy truncates at 24,000 bytes and demotes rules above 20k tokens.
      // Limit the whole walk (including global rules) to 48k UTF-8 bytes.
      bytes += info.size;
      if (!info.isFile() || info.size > 24_000 || bytes > 48_000) return;
      const content = readFileSync(file, "utf8");
      if (content.includes("@[")) return;
      if (dirs.includes(dir)) rules.set(file, content);
    }
  }
  return rules;
}

function skillExclusions(roots: string[]) {
  const patterns: string[] = [];
  for (const root of roots) {
    const file = join(root, "skills.json");
    if (!stat(file)) continue;
    const config: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (!config || typeof config !== "object" || Array.isArray(config)) return;
    if (Object.keys(config).some((key) => key !== "exclude")) return;
    if (!("exclude" in config)) continue;
    const exclude = config.exclude;
    if (!Array.isArray(exclude)) return;
    for (const value of exclude) {
      if (typeof value !== "string") return;
      patterns.push(value);
    }
  }
  return patterns;
}

// Only the per-run Pi options are mutable. An uncertain discovery leaves Pi's copy intact.
export function omitNativeWorkspacePrompt(
  cwd: string,
  options: NormalizedBuildSystemPromptOptions,
) {
  try {
    const dirs = workspaceWalk(cwd);
    if (!dirs.length) return;
    const piHome = resolvePiAgentDir();
    const home = acpProfileLayout(piHome).acpGeminiDir;
    const roots = [
      join(home, "config"),
      ...dirs.flatMap((dir) =>
        [".agents", ".agent", "_agents", "_agent"].map((name) => join(dir, name)),
      ),
    ].filter((root) => stat(root));
    const rules = inlineRules(dirs, roots, home);
    if (rules?.size) {
      options.contextFiles = options.contextFiles.filter(({ path, content }) => {
        if (
          !["AGENTS.md", "GEMINI.md"].includes(basename(path)) ||
          !relative(piHome, dirname(path))
        )
          return true;
        return rules.get(join(realpathSync(dirname(path)), basename(path))) !== content;
      });
    }
    const excluded = skillExclusions(roots);
    if (!excluded) return;
    options.skills = options.skills.filter(({ filePath, name }) => {
      if (basename(filePath) !== "SKILL.md" || !/^[a-z0-9-]+$/.test(name)) return true;
      const dir = dirname(filePath);
      const root = dirname(dirname(dirname(dir)));
      const expected = join(".agents", "skills", name);
      if (relative(root, dir) !== expected) return true;
      const base = realpathSync(root);
      if (!dirs.includes(base) || !stat(filePath)?.isFile()) return true;
      const canonical = realpathSync(dir);
      if (relative(base, canonical) !== expected) return true;
      // Pi accepts a missing name by falling back to the directory name. agy requires both fields.
      const { frontmatter } = parseFrontmatter(readFileSync(filePath, "utf8"));
      if (
        frontmatter.name !== name ||
        typeof frontmatter.description !== "string" ||
        !frontmatter.description.trim()
      )
        return true;
      const suffix = canonical.split(sep).join("/");
      return excluded.some((pattern) =>
        pattern.includes("/") ? suffix.endsWith(pattern) : pattern === name,
      );
    });
  } catch {
    // A missing path, unreadable file or invalid config cannot prove native coverage.
  }
}
