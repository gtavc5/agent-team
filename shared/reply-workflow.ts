import type { StreamEvent } from "./stream-events";

// Pi's extension tool formatter writes the original arguments as a JSON fence.
export function isReplyWorkflowCall(event: StreamEvent): boolean {
  if (event.kind !== "tool_use") return false;
  const name = event.toolName ?? /^\*\*([^*]+)\*\*/.exec(event.content)?.[1];
  if (name !== "subagent" && name !== "subagent_workflow") return false;
  if (event.replyWorkflow) return true;
  const match = /^\*\*(subagent(?:_workflow)?)\*\*(?:\n(`{3,})json\n([\s\S]+)\n\2)?$/.exec(
    event.content,
  );
  if (!match || match[1] !== name) return false;
  const json = match[3];
  if (!json) return false;
  if (name === "subagent_workflow") {
    try {
      const args = JSON.parse(json) as {
        script?: unknown;
        file?: unknown;
        name?: unknown;
      } | null;
      const absent = (value: unknown) => value == null || value === "null";
      return absent(args?.script) && absent(args?.file) && absent(args?.name);
    } catch {
      return false;
    }
  }
  try {
    const args = JSON.parse(json) as { workflow?: unknown; options?: { script?: unknown } } | null;
    // Pi normalizes these model-supplied string values before executing the call.
    const script = args?.options?.script;
    return (
      (args?.workflow === true || args?.workflow === "true") &&
      (script == null || script === "null")
    );
  } catch {
    return false;
  }
}

type Fence = { start: number; end: number; closed: boolean };

function trailingWorkflowFence(body: string): Fence | undefined {
  let fence: Fence | undefined;
  let start = 0;
  let open: { marker: string; start: number; workflow: boolean } | undefined;
  for (const raw of body.split("\n")) {
    const line = raw.replace(/\r$/, "");
    const end = Math.min(start + raw.length + 1, body.length);
    if (open) {
      const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line)?.[1];
      if (close && close[0] === open.marker[0] && close.length >= open.marker.length) {
        if (open.workflow) fence = { start: open.start, end, closed: true };
        open = undefined;
      }
    } else {
      const match = /^ {0,3}(`{3,}(?=[^`]*$)|~{3,})(.*)$/.exec(line);
      if (match) {
        open = {
          marker: match[1],
          start,
          workflow: /^[ \t]*(?:js|javascript)[ \t]+workflow[ \t]*$/.test(match[2]),
        };
      }
    }
    start = end;
  }
  if (open?.workflow) return { start: open.start, end: body.length, closed: false };
  return fence && !body.slice(fence.end).trim() ? fence : undefined;
}

export function replyWorkflowPresentation(
  body: string,
  events: readonly StreamEvent[],
  streaming = false,
) {
  const scripts = new Map<StreamEvent, string>();
  if (!body.includes("workflow")) {
    return { scripts, prose: (start = 0, end = body.length) => body.substring(start, end) };
  }

  const calls = new Map<number, StreamEvent[]>();
  for (const event of events) {
    if (event.kind !== "tool_use" || event.contentOffset == null) continue;
    const end = Math.min(event.contentOffset, body.length);
    const siblings = calls.get(end);
    if (siblings) siblings.push(event);
    else calls.set(end, [event]);
  }

  const hidden: Fence[] = [];
  let start = 0;
  for (const [end, siblings] of calls) {
    if (end <= start) continue;
    const workflows = siblings.filter(isReplyWorkflowCall);
    if (workflows.length === 1) {
      // Pi concatenates text across assistant replies without inserting newlines.
      // Sibling calls share the same boundary, even when another tool runs first.
      const fence = trailingWorkflowFence(body.slice(start, end));
      if (fence?.closed) {
        hidden.push({ ...fence, start: start + fence.start, end: start + fence.end });
        scripts.set(workflows[0], body.slice(start + fence.start, start + fence.end).trimEnd());
      }
    }
    start = end;
  }
  const pending = streaming && trailingWorkflowFence(body.slice(start));
  if (pending) hidden.push({ ...pending, start: start + pending.start, end: start + pending.end });

  const prose = (start = 0, end = body.length) => {
    let text = "";
    for (const fence of hidden) {
      if (fence.end <= start) continue;
      if (fence.start >= end) break;
      text += body.slice(start, Math.max(start, fence.start));
      start = Math.min(end, fence.end);
    }
    return text + body.substring(start, end);
  };
  return { scripts, prose };
}

export function messageProse(message: {
  kind: string;
  status: string;
  content: string;
  events?: readonly StreamEvent[];
}): string {
  return message.kind === "agent"
    ? replyWorkflowPresentation(
        message.content,
        message.events ?? [],
        message.status === "streaming",
      ).prose()
    : message.content;
}
