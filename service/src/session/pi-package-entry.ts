import * as fs from "node:fs";
import * as path from "node:path";
import { optional } from "../storage/regular";
import { findExecutable } from "../config/runtime";
import { readJson } from "../storage/atomic-write";

type Filter = { extensions?: unknown; autoload?: unknown };
type Package = { name?: string; version?: string; pi?: Filter; bin?: { pi?: string } };
export const manifest = (dir: string) => readJson<Package>(dir, "package.json") ?? {};

/** npm's Windows shims are shell scripts. Launch the selected installation's declared bin without a shell. */
export function windowsPiEntry(binary: string, env = process.env) {
  if (process.platform !== "win32" || !/^pi(?:\.cmd)?$/i.test(path.basename(binary))) return;
  const shim = path.isAbsolute(binary) ? binary : findExecutable(binary, env);
  if (!shim || !fs.existsSync(shim)) return;
  const dir = path.dirname(shim),
    modules = path.basename(dir) === ".bin" ? path.dirname(dir) : path.join(dir, "node_modules");
  const root = path.join(modules, "@earendil-works/pi-coding-agent");
  return optional(() => {
    const file = path.resolve(root, manifest(root).bin?.pi ?? "");
    return file.startsWith(root + path.sep) && fs.statSync(file).isFile() ? file : undefined;
  });
}

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
const slash = (s: string) => s.replaceAll("\\", "/");
const override = (s: string) => /^[!+-]/.test(s);
// Bound complexity before calling either native glob engine.
const safe = (p: string) => p.length <= 1024 && p.split("/").every((s) => s.split("*").length <= 9);
function enabled(file: string, root: string, patterns: string[], ordered = false) {
  const rel = slash(path.relative(root, file));
  const match = (rule: string) => {
    const p = slash(rule.replace(/^[!+-]/, "")).replace(/^\.\//, "");
    return /^[+-]/.test(rule)
      ? rel === p || slash(file) === p
      : [rel, path.basename(file), slash(file)].some((v) => path.matchesGlob(v, p));
  };
  const on = (p: string) => !p.startsWith("!") && !p.startsWith("-");
  if (ordered) return patterns.reduce((state, p) => (match(p) ? on(p) : state), false);
  const included = patterns.filter((p) => !override(p));
  const has = (prefix: string) => patterns.some((p) => p.startsWith(prefix) && match(p));
  return !has("-") && (has("+") || ((!included.length || included.some(match)) && !has("!")));
}
function conventions(dir: string) {
  const explicit = (d: string) => {
    const declared = strings(manifest(d).pi?.extensions)
      .map((f) => path.resolve(d, f))
      .filter(fs.existsSync);
    const index = ["index.ts", "index.js"].map((f) => path.join(d, f)).find(fs.existsSync);
    return declared.length ? declared : index ? [index] : [];
  };
  const own = explicit(dir);
  if (own.length) return own;
  const ignore = [".gitignore", ".ignore", ".fdignore"].flatMap(
    (f) => optional(() => fs.readFileSync(path.join(dir, f), "utf8").split(/\r?\n/)) ?? [],
  );
  ignore.reverse(); // Later ignore files and later lines take precedence.
  const visible = (name: string) => {
    const rule = ignore.find(
      (r) =>
        r &&
        !r.startsWith("#") &&
        safe(r) &&
        path.matchesGlob(name.toLowerCase(), r.replace(/^!|\/$/g, "").toLowerCase()),
    );
    return !rule || rule.startsWith("!");
  };
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    if (e.name.startsWith(".") || e.name === "node_modules" || !visible(e.name)) return [];
    const file = path.join(dir, e.name);
    if (e.isDirectory()) return explicit(file);
    return e.isFile() && /\.[jt]s$/.test(e.name) ? [file] : [];
  });
}
/** Identify the enabled bootstrap for the host handshake; never install or resolve npm sources. */
export function packageEntry(entry: string | (Filter & { source: string })) {
  const filter = typeof entry === "string" ? undefined : entry;
  const root = typeof entry === "string" ? entry : entry.source;
  const pi = manifest(root).pi,
    declared = strings(pi?.extensions),
    flags = declared.filter(override);
  const rules = strings(filter?.extensions);
  if (!declared.every(safe) || !rules.every(safe)) return;
  if (filter?.extensions !== undefined && !rules.length) return;
  const explicitEmpty = Array.isArray(pi?.extensions) && filter?.extensions === undefined;
  if (!declared.length && pi && (!filter || explicitEmpty)) return;
  const glob = (p: string) => fs.globSync(p, { cwd: root, exclude: ["**/node_modules/**"] }).sort();
  const paths = declared.length
    ? declared.filter((p) => !override(p)).flatMap(glob)
    : ["extensions"];
  let first: string | undefined;
  const canonical = path.join(root, "extensions/index.ts");
  for (const rel of paths) {
    const p = path.resolve(root, rel);
    if (!fs.existsSync(p)) continue;
    const files = fs.statSync(p).isDirectory() ? conventions(p) : [p];
    for (const f of files) {
      if (!enabled(f, root, flags) || !enabled(f, root, rules, filter?.autoload === false))
        continue;
      const real = fs.realpathSync.native(f);
      if (!real.startsWith(root + path.sep) || !fs.statSync(real).isFile()) continue;
      if (real === canonical) return real;
      first ??= real;
    }
  }
  return first;
}
