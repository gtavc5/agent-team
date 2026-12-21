import * as path from "node:path";
import { webSearchSummary } from "./transcript";
import type { ToolActivityMode } from "../primitives/config";
import type { PiEventWriter } from "./pi-events";
import type { NativeTool, ToolUpdate } from "../acp/events";

type Args = Record<string, unknown>;
type Call = { id: string; name: string; args: Args; startedAt: number };

const record = (value: unknown): Args =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Args) : {};
const text = (value: unknown) => (typeof value === "string" ? value : "");

function normalize(update: ToolUpdate, cwd: string): Pick<Call, "name" | "args"> {
  const { toolSummary: _, ...args } = record(update.args ?? update.rawInput);
  const raw = text(args.Path) || update.locations?.[0]?.path;
  const file = raw ? { path: path.resolve(cwd, raw) } : {};
  switch (update.name) {
    case "read_file":
      return { name: "Read", args: file };
    case "write_file":
      return { name: "Write", args: { ...file, content: text(args.Content) } };
    case "edit_file": {
      const edits =
        Array.isArray(args.Edits) && args.Edits.length ? args.Edits.map(record) : [args];
      return {
        name: "Edit",
        args: { ...file, edits: edits.map((e) => ({ oldText: e.Target, newText: e.Replacement })) },
      };
    }
    case "search_web":
      return {
        name: "WebSearch",
        args: { query: text(args.query).trim(), domain: text(args.domain).trim() },
      };
    case "run_command":
      return { name: "Bash", args: { command: text(args.CommandLine) } };
    default:
      return { name: update.name || update.title || "Tool", args };
  }
}

function resultText(update: ToolUpdate) {
  const output = (update.content ?? [])
    .flatMap((item) =>
      item.type === "content" && item.content.type === "text" ? [item.content.text] : [],
    )
    .join("\n");
  const raw = record(update.rawOutput);
  return (
    output ||
    text(update.rawOutput) ||
    text(raw.output) ||
    (Object.keys(raw).length ? JSON.stringify(raw, null, 2) : "")
  );
}

// One ACP prompt may span multiple Pi assistant messages at bridge boundaries.
export class NativeTools {
  private calls = new Map<string, Call | null>();
  constructor(
    private home: string,
    private sessionId: string,
    private cwd: string,
    private mode: ToolActivityMode,
  ) {}

  // A parallel native tool can finish while Pi executes a bridge call.
  private pending: NativeTool[] = [];
  flush(writer: PiEventWriter) {
    if (writer.finished) return;
    for (const tool of this.pending) writer.nativeTool(tool);
    this.pending.length = 0;
  }
  accept(update: ToolUpdate, writer: PiEventWriter) {
    this.pending.push(...this.project(update));
    this.flush(writer);
  }
  private project(update: ToolUpdate): NativeTool[] {
    const id = update.toolCallId;
    if (update.name?.startsWith("mcp_pi-bridge_")) this.calls.set(id, null);
    let call = this.calls.get(id);
    if (call === null) return [];
    const events: NativeTool[] = [];
    const hidden = this.mode === "off";
    if (!call) {
      if (!update.name && !update.title) return [];
      call = { id, ...normalize(update, this.cwd), startedAt: Date.now() };
      this.calls.set(id, call);
      if (!hidden) events.push({ ...call, status: "in_progress" });
    }
    const status = update.status;
    if (status !== "completed" && status !== "failed") return events;
    this.calls.set(id, null);
    const { name, args, startedAt } = call;
    const file =
      status === "completed" &&
      (name === "Read" || name === "Write" || name === "Edit") &&
      typeof args.path === "string"
        ? ({ name, path: args.path } as const)
        : undefined;
    if (hidden && !file) return events;
    let content = hidden ? "" : resultText(update);
    if (!hidden && name === "WebSearch" && status === "completed") {
      content = webSearchSummary(this.home, this.sessionId, text(args.query), startedAt) || content;
    } else if (this.mode === "compact" && content.length > 4000)
      content = content.slice(0, 4000) + "\n[truncated]";
    events.push({
      id,
      status,
      content: content || (status === "failed" ? "Failed" : "Completed"),
      durationMs: Math.max(0, Date.now() - startedAt),
      file,
      ...(hidden && { hidden: true }),
    });
    return events;
  }
}
