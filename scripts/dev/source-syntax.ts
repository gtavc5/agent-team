import { readFileSync, statSync } from "node:fs";
import { dirname, extname, join, resolve } from "node:path";
import { parseSync, Visitor, type ESTree } from "rolldown/utils";

export function parseSource(file: string, source: string) {
  const parsed = parseSync(file, source, { astType: "ts" });
  if (parsed.errors.length) throw Error(`Cannot parse ${file}: ${parsed.errors[0].message}`);
  return parsed;
}

export function importSpecifiers(file: string, source: string, commonjs = false): string[] {
  const names: string[] = [];
  const add = (spec: ESTree.Node | undefined) => {
    if (spec?.type === "Literal" && typeof spec.value === "string") names.push(spec.value);
    else if (spec?.type === "TemplateLiteral" && !spec.expressions.length)
      names.push(spec.quasis[0].value.cooked ?? spec.quasis[0].value.raw);
    else if (spec && !commonjs) throw Error("Nonliteral import in " + file);
  };
  new Visitor({
    ImportDeclaration: ({ source }) => add(source),
    ExportAllDeclaration: ({ source }) => add(source),
    ExportNamedDeclaration: ({ source }) => add(source ?? undefined),
    ImportExpression: ({ source }) => add(source),
    TSImportType: ({ source }) => add(source),
    TSExternalModuleReference: ({ expression }) => {
      if (commonjs) add(expression);
    },
    CallExpression: ({ callee, arguments: args }) => {
      if (commonjs && callee.type === "Identifier" && callee.name === "require") add(args[0]);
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

// Only follow relative source files. Preserve the service guard's Node-style
// preference for TypeScript (even directory entries) over JavaScript files.
export function resolveSource(
  file: string,
  specifier: string,
  commonjs = false,
): string | undefined {
  if (!/^\.\.?(?:[/\\]|$)/.test(specifier)) return;
  const base = resolve(dirname(file), specifier.replaceAll("\\", "/"));
  const directoryOnly = /(?:^|[/\\])\.{1,2}$|[/\\]$/.test(specifier);
  const direct = directoryOnly ? [] : sourceCandidates(base);
  const pick = (paths: string[]) => paths.find(isFile);
  const match = pick(commonjs ? direct.filter((path) => isTypeScript.test(path)) : direct);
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
  return commonjs
    ? (pick(entries.filter((path) => isTypeScript.test(path))) ?? pick([...direct, ...entries]))
    : pick(entries);
}
