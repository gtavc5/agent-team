import {
  definedFields,
  fenced,
  formatPanelTool,
  panelToolInput,
  type ToolInput,
  type ToolSource,
} from "./types";

import { normalizePanelToolArgs } from "./panel-schema";
import type { PanelTool } from "./panel-tools";
import { parseJson, row, rows, string, type Row } from "./lf-json";

// User evidence contains only text; tool results retain a visible placeholder for other blocks.
export function contentText(content: unknown, tool = false): string {
  if (typeof content === "string") return content;
  const block = ({ type, text }: Row) =>
    type === "text" ? string(text) : tool ? `[${string(type) || "content"}]` : "";
  return rows(content)
    .map(block)
    .join(tool ? "\n" : "");
}

type Edit = { oldText: string; newText: string };
type Use = {
  toolName: string;
  toolSource: ToolSource;
  content: string;
  toolInput?: ToolInput;
  timeoutSeconds?: number;
};

const LEGACY_EDIT = ["oldText", "old_string", "newText", "new_string"];
const isString = (value: unknown): value is string => typeof value === "string";
const EDIT_KEYS = ["edits", ...LEGACY_EDIT];
const builtinTitles = new Set(["Read", "Write", "Edit", "Bash", "Grep", "Find", "Ls"]);

const block = (text: string, lang?: string) => `\n${fenced(text, lang)}`;
const json = (args: Row) =>
  Object.keys(args).length ? block(JSON.stringify(args, null, 2), "json") : "";
const inline = (value: unknown) =>
  isString(value) && value && value === value.trim() && !/[`\r\n]/.test(value)
    ? `\`${value}\``
    : "";
const diffLines = (text: string, sign: string) =>
  text ? text.split(/\r\n?|\n/).map((line) => `${sign} ${line}`) : [];
const replacement = (value: unknown): value is Edit => {
  const { oldText, newText } = row(value);
  return isString(oldText) && isString(newText);
};

function editsOf(args: Row) {
  let { edits } = args;
  // Models occasionally serialize `edits` as a JSON string instead of an array.
  if (isString(edits)) edits = parseJson(edits) ?? null;
  const entries = Array.isArray(edits) ? edits : edits === undefined ? [] : [edits];
  const valid = entries.filter(replacement);
  let invalid = entries.length - valid.length;
  const legacy = {
    oldText: args.oldText ?? args.old_string,
    newText: args.newText ?? args.new_string,
  };
  if (replacement(legacy)) valid.push(legacy);
  else if (LEGACY_EDIT.some((key) => (valid.length ? args[key] != null : args[key] !== undefined)))
    invalid++;
  return { valid, invalid };
}

export function formatPiToolUse(
  toolName: string,
  input?: Row,
  owned?: ReadonlySet<string>,
  panelTools?: readonly Pick<PanelTool, "name" | "shape">[],
): Use {
  const panel = owned?.has(toolName);
  const shape = panel && panelTools?.find((t) => t.name === toolName)?.shape;
  const args = shape && input ? normalizePanelToolArgs(shape, input) : (input ?? {});
  const rest = definedFields(args);
  if (panel) {
    const content = formatPanelTool(toolName, args, rest) + json(rest);
    const toolInput = panelToolInput(toolName, args);
    return {
      toolName: `mcp__panel__${toolName}`,
      toolSource: "panel",
      content,
      ...(toolInput && { toolInput }),
    };
  }

  // Native Pi builtins use lowercase names (`read`, `bash`, ...); capitalized or unrecognized
  // names belong to MCP servers or extensions.
  const title = toolName.charAt(0).toUpperCase() + toolName.slice(1);
  if (title === toolName || !builtinTitles.has(title)) {
    const toolSource: ToolSource = toolName.startsWith("mcp__") ? "mcp" : "extension";
    const body = input ? block(JSON.stringify(args, null, 2), "json") : "";
    return { toolName, toolSource, content: `**${toolName}**${body}` };
  }

  const take = (key: string, display: (value: unknown) => string, optional = false) => {
    const text = display(args[key]);
    if (text || (optional && args[key] === null)) delete rest[key];
    return text;
  };
  const number = (key: string, unit = "") =>
    take(
      key,
      (v) => (typeof v === "number" && Number.isFinite(v) ? `${key} ${v}${unit}` : ""),
      true,
    );
  const flag = (key: string, label: string) => {
    if (args[key] !== null && typeof args[key] !== "boolean") return "";
    delete rest[key];
    return args[key] ? label : "";
  };

  if (["Find", "Grep", "Ls"].includes(title))
    for (const key of ["path", "file_path"]) if (args[key] === null) delete rest[key];
  const path = args.path ?? args.file_path;
  const file = title !== "Bash" ? take(args.path != null ? "path" : "file_path", inline) : "";
  const summary = [file];
  if (title === "Ls" && path == null) summary[0] = "`.`";
  if (title === "Read") summary.push(number("offset"));
  if (title === "Find" || title === "Grep") {
    summary[0] = [take("pattern", inline), file && `in ${file}`].filter(Boolean).join(" ");
    if (title === "Grep") {
      const glob = take("glob", inline, true);
      summary.push(
        glob && `glob ${glob}`,
        flag("ignoreCase", "ignore case"),
        flag("literal", "literal"),
        number("context"),
      );
    }
  }
  if (["Find", "Grep", "Read", "Ls"].includes(title)) summary.push(number("limit"));

  let timeoutSeconds: number | undefined;
  if (title === "Bash") {
    const timeout = args.timeout;
    if (typeof timeout === "number" && Number.isFinite(timeout)) timeoutSeconds = timeout;
    // Consume valid/null timeout without repeating it in the summary line.
    number("timeout", "s");
  }

  let body = "";
  let toolInput: ToolInput | undefined;
  if (title === "Read" || title === "Write" || title === "Edit")
    toolInput = { tool: title, ...(isString(path) && { file_path: path }) };
  const code = (key: string, lang?: string) =>
    take(key, (v) => (isString(v) ? block(v, lang) : ""));
  if (title === "Bash") body = code("command", "bash");
  if (title === "Write") body = code("content");
  if (title === "Edit" && toolInput) {
    const { valid, invalid } = editsOf(args);
    if (invalid) summary.push(`${invalid} invalid replacement${invalid === 1 ? "" : "s"}`);
    for (const key of EDIT_KEYS) delete rest[key];
    // Populate single-hunk structured diff fields for webview inline diff rendering when unambiguous.
    if (valid.length === 1)
      Object.assign(toolInput, { old_string: valid[0].oldText, new_string: valid[0].newText });
    const diff = valid
      .map(({ oldText, newText }) =>
        [...diffLines(oldText, "-"), ...diffLines(newText, "+")].join("\n"),
      )
      .filter(Boolean)
      .join("\n\n");
    if (diff) body = block(diff, "diff");
  }

  const suffix = summary.filter(Boolean).join(" · ");
  const content = `**${title}**${suffix ? ` ${suffix}` : ""}${body}${json(rest)}`;
  return {
    toolName,
    toolSource: "builtin",
    content,
    ...(toolInput && { toolInput }),
    ...(timeoutSeconds !== undefined && { timeoutSeconds }),
  };
}

export const extractPiToolResultText = (content: unknown) => contentText(content, true);
