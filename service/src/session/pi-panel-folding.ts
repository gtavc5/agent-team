import { Type } from "typebox";

export type PanelSessionRole =
  | "lead"
  | "reporting_worker"
  | "isolated_reporting_worker"
  | "chat"
  | "aside"
  | "unreported"
  | "unknown";

export const PANEL_GATEWAY_TOOL_NAME = "panel_tool";

// Only `exposure: "direct"` pi-subagents helpers can run through `ctx.executeTool()` while hidden
// via `prepareLoadout({ hiddenDeclarations })`. `subagent_wait` is `model-only` (excluded from
// Pi's `_getCallableTools()`), and `subagent_workflow` refuses inline workflow blocks when nested.
export const FOLDABLE_SUBAGENT_TOOLS: ReadonlySet<string> = new Set([
  "subagent_agents",
  "subagent_status",
  "subagent_steer",
  "subagent_resume",
  "subagent_stop",
  "subagent_reply",
]);

const LEAD_DISPATCH_TOOLS = [
  "start_session",
  "manage_session",
  "stop_session",
  "delete_objective",
  "list_projects",
  "message_project",
];

const REPORTING_TOOLS = ["finish_task", "report_progress"];

const PROJECT_READ_TOOLS = [
  "project_status",
  "read_session",
  "read_board",
  "list_issues",
  "read_issue",
  "read_note",
  "search_history",
  "read_entry",
  "query_history",
];

const PROJECT_WRITE_TOOLS = [
  "write_objective",
  "write_item",
  "write_issues",
  "write_issue_group",
  "close_issues",
  "write_note",
];

function stripPiPrefix(name: string): string {
  return name.startsWith("pi_") ? name.slice(3) : name;
}

/**
 * Classify the YAAT panel role from registered panel tool names (accepting bare or `pi_`-prefixed
 * names to stay aligned with `service/src/acp-provider/mcp/gateway.ts`).
 */
export function detectPanelRole(toolNames: Iterable<string>, readOnly = false): PanelSessionRole {
  if (readOnly) return "aside";
  const names = new Set<string>();
  for (const raw of toolNames) names.add(stripPiPrefix(raw));

  const hasLeadDispatch = LEAD_DISPATCH_TOOLS.some((name) => names.has(name));
  const hasReporting = REPORTING_TOOLS.some((name) => names.has(name));
  const hasProjectReads = PROJECT_READ_TOOLS.some((name) => names.has(name));
  const hasProjectWrites = PROJECT_WRITE_TOOLS.some((name) => names.has(name));

  if (names.has("start_session") && !hasReporting) return "lead";
  if (
    !hasReporting &&
    !hasProjectWrites &&
    names.has("message_project") &&
    names.has("list_projects") &&
    !names.has("current_task")
  ) {
    return "chat";
  }
  if (hasReporting && !hasLeadDispatch) {
    return hasProjectReads || hasProjectWrites ? "reporting_worker" : "isolated_reporting_worker";
  }
  if (
    !hasLeadDispatch &&
    !hasReporting &&
    !hasProjectWrites &&
    names.has("project_status") &&
    names.has("read_board")
  ) {
    return "unreported";
  }
  return "unknown";
}

export interface FoldedToolEntry {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  source: "panel" | "nested";
  access: "read" | "write";
}

export const PANEL_GATEWAY_PARAMETERS = Type.Object(
  {
    action: Type.Union([Type.Literal("describe"), Type.Literal("call")], {
      description: 'Use "describe" to inspect tool schemas or "call" to invoke a folded tool.',
    }),
    tool: Type.Optional(
      Type.String({
        description: "Name of a folded tool. Optional for describe; required for call.",
      }),
    ),
    arguments: Type.Optional(
      Type.Record(Type.String(), Type.Unknown(), {
        description: 'Arguments object for the target tool when action is "call".',
      }),
    ),
  },
  { additionalProperties: false },
);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function formatArrayType(items: unknown): string {
  if (Array.isArray(items)) {
    return `[${items.map((item) => formatSchemaType(item)).join(", ")}]`;
  }
  if (items && typeof items === "object") {
    const elemType = formatSchemaType(items);
    return elemType.includes(" | ") ? `(${elemType})[]` : `${elemType}[]`;
  }
  return "unknown[]";
}

export function formatSchemaType(schema: unknown): string {
  if (!isRecord(schema)) return "unknown";

  if (Object.hasOwn(schema, "const")) {
    return JSON.stringify(schema.const) ?? "unknown";
  }

  if (Array.isArray(schema.enum)) {
    if (schema.enum.length === 0) return "never";
    if (
      schema.enum.length <= 8 &&
      schema.enum.every(
        (v) =>
          v === null || typeof v === "string" || typeof v === "number" || typeof v === "boolean",
      )
    ) {
      return schema.enum.map((v) => JSON.stringify(v)).join(" | ");
    }
    return typeof schema.type === "string" ? schema.type : "string";
  }

  const union = Array.isArray(schema.anyOf)
    ? schema.anyOf
    : Array.isArray(schema.oneOf)
      ? schema.oneOf
      : null;
  if (union && union.length > 0) {
    const parts = [...new Set(union.map((branch) => formatSchemaType(branch)))];
    return parts.join(" | ");
  }

  if (Array.isArray(schema.type)) {
    const parts = [
      ...new Set(
        schema.type.map((t) => (t === "array" ? formatArrayType(schema.items) : String(t))),
      ),
    ];
    return parts.join(" | ");
  }

  if (schema.type === "array" || (!schema.type && schema.items !== undefined)) {
    return formatArrayType(schema.items);
  }

  if (typeof schema.type === "string") {
    return schema.type;
  }

  if (schema.properties && typeof schema.properties === "object") {
    return "object";
  }

  return "unknown";
}

export function formatToolSignature(name: string, inputSchema: unknown): string {
  const schema = isRecord(inputSchema) ? inputSchema : {};
  const props = isRecord(schema.properties) ? schema.properties : {};
  const required = new Set(Array.isArray(schema.required) ? schema.required : []);
  const params = Object.entries(props).map(([param, propSchema]) => {
    const opt = required.has(param) ? "" : "?";
    return `${param}${opt}: ${formatSchemaType(propSchema)}`;
  });
  return `${name}(${params.join(", ")})`;
}

export function summarizeToolDescription(desc: string | undefined): string {
  if (typeof desc !== "string") return "";
  const firstLine = desc.trim().split(/\r?\n/, 1)[0]?.trim() ?? "";
  if (firstLine.length <= 160) return firstLine;
  return `${firstLine.slice(0, 157)}...`;
}

export function buildPanelGatewayDescription(foldedTools: readonly FoldedToolEntry[]): string {
  const lines = foldedTools.map((tool) => {
    const sig = formatToolSignature(tool.name, tool.inputSchema);
    const summary = summarizeToolDescription(tool.description);
    return summary ? `- ${sig} — ${summary}` : `- ${sig}`;
  });
  return [
    'Access folded Pi/panel tools. Use action "describe" to inspect full schemas (pass `tool` for one tool or omit to list all) and action "call" with `tool` and `arguments` to invoke a listed tool.',
    "",
    "Available tools:",
    ...lines,
  ].join("\n");
}

export function describeFoldedTool(tool: FoldedToolEntry) {
  return {
    name: tool.name,
    signature: formatToolSignature(tool.name, tool.inputSchema),
    description: tool.description,
    inputSchema: tool.inputSchema,
  };
}

export type ResolvedFoldedCall =
  | { kind: "reply"; text: string }
  | { kind: "error"; message: string }
  | { kind: "dispatch"; target: FoldedToolEntry; arguments: Record<string, unknown> };

export function resolveFoldedToolCall(
  rawArgs: unknown,
  folded: ReadonlyMap<string, FoldedToolEntry>,
  options?: { readOnly?: boolean },
): ResolvedFoldedCall {
  if (!isRecord(rawArgs)) {
    return {
      kind: "error",
      message: `${PANEL_GATEWAY_TOOL_NAME} requires an arguments object with action "describe" or "call".`,
    };
  }
  const { action, tool } = rawArgs;
  if (action !== "call" && action !== "describe") {
    return {
      kind: "error",
      message: `Unsupported ${PANEL_GATEWAY_TOOL_NAME} action "${typeof action === "string" ? action : ""}". Expected "describe" or "call".`,
    };
  }
  const visible = options?.readOnly
    ? new Map([...folded].filter(([, entry]) => entry.access === "read"))
    : folded;

  if (action === "describe" && (tool == null || (typeof tool === "string" && tool.trim() === ""))) {
    return {
      kind: "reply",
      text: JSON.stringify({ tools: [...visible.values()].map(describeFoldedTool) }, null, 2),
    };
  }

  const rawName = typeof tool === "string" ? tool.trim() : "";
  const target = visible.get(rawName) ?? visible.get(stripPiPrefix(rawName));
  if (!target) {
    const label = action === "call" ? "Unknown or unavailable" : "Unknown";
    return {
      kind: "error",
      message: `${label} folded tool "${typeof tool === "string" ? tool : ""}". Available folded tools: ${[...visible.keys()].join(", ") || "(none)"}`,
    };
  }

  if (action === "describe") {
    return { kind: "reply", text: JSON.stringify(describeFoldedTool(target), null, 2) };
  }

  const targetArgs = rawArgs.arguments === undefined ? {} : rawArgs.arguments;
  if (!isRecord(targetArgs)) {
    return {
      kind: "error",
      message: `${PANEL_GATEWAY_TOOL_NAME} action "call" requires \`arguments\` to be an object.`,
    };
  }
  return { kind: "dispatch", target, arguments: targetArgs };
}
