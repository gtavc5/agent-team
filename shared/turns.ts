import type { WireMessage } from "./workspace-types";

export function isTurnInput(message: WireMessage, next?: WireMessage) {
  // Old sessions only marked the synthetic command result.
  return (
    message.kind === "user" &&
    !message.localCommand &&
    !(next?.kind === "agent" && next.localCommand)
  );
}

// The first loaded row may itself be a retry of an older, unloaded input.
// Keep those replies keyed by input too, rather than pairing adjacent rows.
export function transcriptTurns<T extends WireMessage>(messages: readonly T[]) {
  const inputs: T[] = [];
  const replies = new Map<string, T>();
  for (const [i, message] of messages.entries()) {
    if (isTurnInput(message, messages[i + 1])) {
      inputs.push(message);
    } else if (message.kind === "agent" && !message.localCommand && message.replyTo) {
      replies.set(message.replyTo, message);
    }
  }
  return { inputs, replies };
}
