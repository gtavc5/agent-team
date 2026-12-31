import { readFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import type { SessionEntry, SessionManager } from "@earendil-works/pi-coding-agent";
import { piFrames } from "../../snap/pi-wire";

type Input = Parameters<SessionManager["appendMessage"]>[0];
export const recordedMessages = (name: string) =>
  piFrames(name)
    .filter(
      (f) =>
        f.type === "message_end" &&
        ["user", "assistant", "toolResult", "custom"].includes(f.message?.role ?? ""),
    )
    .map((f) => f.message as Input);

// The incident tape includes a Pi header. The other excerpts end at the
// first context edit, with follow-up inputs recorded after it.
export function recordedBranch(
  name: "tool-history" | "html-revisions" | "long-tool-turn-threshold",
) {
  const file = join(__dirname, "../fixtures", `compact-${name}.jsonl.gz`);
  const rows = gunzipSync(readFileSync(file))
    .toString()
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as SessionEntry);
  if (name === "long-tool-turn-threshold") return { branch: rows.slice(1), pending: [] };
  const end = rows.findIndex((e) => e.type === "context_edit") + 1;
  const pending = rows
    .slice(end)
    .flatMap((e) =>
      e.type === "message" && e.message.role === "user" && Array.isArray(e.message.content)
        ? e.message.content.flatMap((b) => (b.type === "text" ? [b.text] : []))
        : [],
    );
  return { branch: rows.slice(0, end), pending };
}

export function toolHistoryMessages(...ids: string[]) {
  const { branch } = recordedBranch("tool-history");
  return ids.map((id) => {
    const entry = branch.find((e) => e.id === id);
    const message = entry?.type === "message" ? entry.message : undefined;
    if (message?.role !== "user" && message?.role !== "assistant" && message?.role !== "toolResult")
      throw Error(`Missing recorded Pi message ${id}`);
    return message;
  });
}

export function htmlCompaction() {
  const { branch } = recordedBranch("html-revisions");
  const checkpoint = branch.find((entry) => entry.type === "compaction")!;
  const index = branch.indexOf(checkpoint);
  const next = branch[index + 1];
  if (!checkpoint.systemMessage || next.type !== "message" || next.message.role !== "user")
    throw new Error("Missing recorded system sections or follow-up");
  return {
    retained: branch.slice(0, index),
    checkpoint,
    system: checkpoint.systemMessage,
    followUp: next.message,
  };
}
