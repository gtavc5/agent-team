import { readFileSync, statSync } from "node:fs";
import { dirname, extname, join, resolve } from "node:path";
import { parseSync, Visitor, type ESTree } from "rolldown/utils";
import { REPO_ROOT } from "./script-paths.mjs";

export function parseSource(file: string, source: string) {
  const parsed = parseSync(file, source, { astType: "ts" });
  if (parsed.errors.length) throw Error(`Cannot parse ${file}: ${parsed.errors[0].message}`);
  return parsed;
}

export function importSpecifiers(file: string, source: string): string[] {
  const names: string[] = [];
  const add = (spec: ESTree.Node | undefined) => {
    if (spec?.type === "Literal" && typeof spec.value === "string") names.push(spec.value);
    else if (spec?.type === "TemplateLiteral" && !spec.expressions.length)
      names.push(spec.quasis[0].value.cooked ?? spec.quasis[0].value.raw);
  };
  new Visitor({
    ImportDeclaration: ({ source }) => add(source),
    ExportAllDeclaration: ({ source }) => add(source),
    ExportNamedDeclaration: ({ source }) => add(source ?? undefined),
    ImportExpression: ({ source }) => add(source),
    TSImportType: ({ source }) => add(source),
    TSExternalModuleReference: ({ expression }) => {
      add(expression);
    },
    CallExpression: ({ callee, arguments: args }) => {
      if (callee.type === "Identifier" && callee.name === "require") add(args[0]);
    },
  }).visit(parseSource(file, source).program);
  return names;
}

const sourceExts = [".ts", ".tsx", ".d.ts", ".js", ".jsx"];
const aliases = new Map([
  [".js", sourceExts],
  [".jsx", [".tsx", ".d.ts", ".jsx", ".js"]],
  [".mjs", [".mts", ".d.mts", ".mjs"]],
  [".cjs", [".cts", ".d.cts", ".cjs"]],
]);

const isSource = /\.[cm]?[jt]sx?$/;
const isTypeScript = /\.[cm]?tsx?$/;
const isFile = (file: string) => statSync(file, { throwIfNoEntry: false })?.isFile();

function sourceCandidates(base: string): string[] {
  const ext = extname(base);
  const replacements = aliases.get(ext);
  if (replacements) return replacements.map((suffix) => base.slice(0, -ext.length) + suffix);
  return isSource.test(base) ? [base] : sourceExts.map((suffix) => base + suffix);
}

// npm links both applications into node_modules. Resolve their package
// names to this checkout so a bare workspace import follows the same rules
// as a relative path, including in a worktree with shared dependencies.
export function resolveSource(
  file: string,
  specifier: string,
  repo = REPO_ROOT,
): string | undefined {
  const name = specifier.split("?", 1)[0].replaceAll("\\", "/");
  const workspace = /^agent-team-(service|webview)(?:\/(.*))?$/.exec(name);
  if (!workspace && !/^\.\.?(?:\/|$)/.test(name)) return;
  const base = workspace
    ? resolve(repo, workspace[1], workspace[2] ?? "")
    : resolve(dirname(file), name);
  const directoryOnly = /(?:^|[/\\])\.{1,2}$|[/\\]$/.test(name);
  const direct = directoryOnly ? [] : sourceCandidates(base);
  const pick = (paths: string[]) => paths.find(isFile);
  const match = pick(direct.filter((path) => isTypeScript.test(path)));
  if (match) return match;

  const manifest = join(base, "package.json");
  const { typings, types, main } = isFile(manifest)
    ? (JSON.parse(readFileSync(manifest, "utf8")) as {
        typings?: string;
        types?: string;
        main?: string;
      })
    : {};
  const entries = [typings ?? types, main, "index"].flatMap((entry) =>
    typeof entry === "string" ? sourceCandidates(resolve(base, entry)) : [],
  );
  return pick(entries.filter((path) => isTypeScript.test(path))) ?? pick([...direct, ...entries]);
}
