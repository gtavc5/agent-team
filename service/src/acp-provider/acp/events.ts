import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { SessionNotification } from "@agentclientprotocol/sdk/unstable";

export type AcpActivity =
  | { type: "text"; delta: string }
  | { type: "thought"; delta: string }
  | { type: "tool"; update: ToolUpdate }
  | { type: "plan"; text: string }
  | { type: "usage"; used: number }
  | { type: "unknown"; updateType: string };

export function mapSessionUpdate(notification: SessionNotification): AcpActivity[] {
  const update = notification.update;
  switch (update.sessionUpdate) {
    case "agent_message_chunk":
      return update.content.type === "text"
        ? [{ type: "text", delta: update.content.text }]
        : [{ type: "unknown", updateType: `agent_message:${update.content.type}` }];
    case "agent_thought_chunk":
      return update.content.type === "text"
        ? [{ type: "thought", delta: update.content.text }]
        : [{ type: "unknown", updateType: `agent_thought:${update.content.type}` }];
    case "tool_call":
    case "tool_call_update":
      return [{ type: "tool", update }];
    case "plan": {
      const lines = update.entries.map((entry) => `- [${entry.status}] ${clean(entry.content)}`);
      return lines.length
        ? [{ type: "plan", text: `\n[Antigravity plan]\n${lines.join("\n")}\n` }]
        : [];
    }
    case "usage_update":
      // Sent once per inference with the context size after it; session setup reports 0.
      return update.used > 0 ? [{ type: "usage", used: update.used }] : [];
    default:
      return [{ type: "unknown", updateType: update.sessionUpdate }];
  }
}

function clean(value: string): string {
  return value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu, "").slice(0, 2_000);
}

export type ToolUpdate = Extract<
  SessionNotification["update"],
  { sessionUpdate: "tool_call" | "tool_call_update" }
> & { args?: unknown };

export type NativeTool =
  | {
      id: string;
      name: string;
      args: Record<string, unknown>;
      startedAt: number;
      status: "in_progress";
    }
  | {
      id: string;
      status: "completed" | "failed";
      content: string;
      durationMs: number;
      file?: { name: "Read" | "Write" | "Edit"; path: string };
      hidden?: true;
    };

// Pi omits thinking from summary prompts and extracts only executable calls.
export function collectNativeFiles(
  message: AssistantMessage,
  read: Set<string>,
  modified: Set<string>,
) {
  for (const block of message.content) {
    if (block.type !== "thinking" || !("nativeFile" in block)) continue;
    const file = block.nativeFile as { name?: string; path?: string } | null;
    if (typeof file?.path !== "string") continue;
    if (file.name === "Read") read.add(file.path);
    if (file.name === "Write" || file.name === "Edit") modified.add(file.path);
  }
}
