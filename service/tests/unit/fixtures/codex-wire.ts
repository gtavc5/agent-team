import { readFileSync } from "node:fs";
import { join } from "node:path";
import type {
  CodexTurn,
  RateLimitSnapshot,
  RpcMessage,
  ThreadItem,
  ThreadTokenUsage,
} from "../../../src/session/codex-rpc";

type Fields = Record<string, unknown>;
function records(name: string) {
  const file = join(__dirname, "../../snap/codex", `${name}.jsonl`);
  return readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { sent?: RpcMessage; frame?: RpcMessage });
}

// Some tests need a particular event in context instead of the first sample by method.
export function codexFrames(name: string) {
  type Frame = {
    method: string;
    params: {
      item?: ThreadItem;
      turn?: CodexTurn;
      tokenUsage?: ThreadTokenUsage;
      rateLimits?: RateLimitSnapshot;
    };
  };
  return records(name).flatMap(({ frame }) => (frame?.method ? [frame as Frame] : []));
}

const samples = new Map<string, Fields>();
for (const fixture of [
  "steer",
  "session-lifecycle",
  "interrupt",
  "tools",
  "bad-model",
  "usage-limit",
  "steer-interrupt",
]) {
  const pending = new Map<RpcMessage["id"], string>();
  for (const { sent, frame } of records(fixture)) {
    if (sent?.method && sent.id != null) pending.set(sent.id, sent.method);
    if (!frame) continue;
    const key = frame.method ?? pending.get(frame.id);
    const fields = frame.method ? frame.params : frame.result;
    if (key && fields) {
      const data = fields as Fields;
      if (!samples.has(key)) samples.set(key, data);
      const item = data.item as Fields | undefined;
      if (typeof item?.type === "string" && !samples.has(`${key}:${item.type}`))
        samples.set(`${key}:${item.type}`, data);
    }
    if (!frame.method) pending.delete(frame.id);
  }
}

// Fresh copy: race tests can rebind identities or inject an error without
// inventing the successful, version-specific part of a Codex envelope.
export function codexFields(method: string): Fields {
  const sample = samples.get(method);
  if (!sample) throw new Error(`Missing recorded Codex method: ${method}`);
  return structuredClone(sample);
}

export function withId(method: string, field: "thread" | "turn", id: unknown, extra: Fields = {}) {
  const sample = codexFields(method);
  return { ...sample, [field]: { ...(sample[field] as Fields), id, ...extra } };
}
