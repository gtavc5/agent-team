import { join } from "node:path";
import { hostPaths } from "../storage/host-paths";
import { optional, readBounded } from "../storage/regular";
import { row, rows } from "./lf-json";
import { z } from "zod";

// Codex 0.179 fixes dynamicTools at thread/start. Keep direct tools and
// reserve one entry point for grants or schema changes after that point.
export const panelInvoke = {
  type: "function",
  name: "invoke_tool",
  description:
    "Use a currently permitted panel tool missing from the thread's original catalog. Supply name alone for its current description and schema, or include args to execute.",
  inputSchema: {
    type: "object",
    properties: {
      name: { type: "string" },
      args: { type: "object", additionalProperties: true },
    },
    required: ["name"],
    additionalProperties: false,
  },
};

const invocation = z.strictObject({
  name: z.string(),
  args: z.record(z.string(), z.unknown()).optional(),
});

export function panelInvocation(tool: string, input: unknown) {
  if (tool !== panelInvoke.name) return { name: tool, args: input, describe: false };
  const parsed = invocation.safeParse(input);
  if (!parsed.success) return;
  return { ...parsed.data, describe: parsed.data.args === undefined };
}

export function resumedPanelInstructions(instructions: string, names: string[], gateway = true) {
  return [
    instructions,
    `Currently allowed panel tools: ${names.join(", ") || "none"}. Ignore stale declarations.`,
    ...(gateway && names.length
      ? [
          "For a missing or outdated tool use panel.invoke_tool with name and args. Omit args to inspect its current schema.",
        ]
      : []),
  ]
    .filter(Boolean)
    .join("\n\n");
}

export function panelContext(instructions: string, names: string[], gateway = true) {
  return {
    yaat_panel: {
      kind: "application",
      value:
        "This replaces earlier YAAT role and tool instructions.\n" +
        resumedPanelInstructions(instructions, names, gateway),
    },
  };
}

// Older YAAT state only records whether *any* tools were declared. A legacy
// worker can have read_board but no route to a later finish_task grant.
export function legacyPanelNames(threadId: string, binding?: string) {
  if (!binding) return;
  const root = hostPaths().codex;
  return optional(() => {
    // Only need session_meta, never read the entire conversation.
    const { bytes } = readBounded(join(root, binding), 1024 * 1024, undefined, root);
    const end = bytes.indexOf(10);
    if (end < 0) return;
    const meta = row(JSON.parse(bytes.toString("utf8", 0, end)));
    const payload = row(meta.payload);
    if (meta.type !== "session_meta" || payload.id !== threadId) return;
    const panel = rows(payload.dynamic_tools).find((ns) => ns.name === "panel");
    return new Set(rows(panel?.tools).map((t) => String(t.name)));
  });
}
