import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { RateLimitSnapshot, RpcMessage, ThreadItem } from "../../../src/session/codex-rpc";

import type { Workspace } from "../../../src/workspace/workspace";
import type { WorkspaceState } from "../../../src/workspace/types";
import type { Backend, Fixture, Recording, Replay } from "../../snap/fixture.ts";

export function codexFrames(name: string) {
  type Frame = {
    method: string;
    params: {
      item?: ThreadItem;
      rateLimits?: RateLimitSnapshot;
    };
  };
  const file = join(__dirname, "../../snap/codex", `${name}.jsonl`);
  return readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { frame?: RpcMessage })
    .flatMap(({ frame }) => (frame?.method ? [frame as Frame] : []));
}

type Fields = Record<string, unknown>;
const recordedSamples = new Map<string, Fields>();
for (const fixture of ["panel-refresh", "session-lifecycle"]) {
  const file = join(__dirname, "../../snap/codex", `${fixture}.jsonl`);
  const rows = readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { sent?: RpcMessage; frame?: RpcMessage });
  const pending = new Map<RpcMessage["id"], string>();
  for (const { sent, frame } of rows) {
    if (sent?.method && sent.id != null) pending.set(sent.id, sent.method);
    if (!frame) continue;
    const key = frame.method ?? pending.get(frame.id);
    const fields = frame.method ? frame.params : frame.result;
    if (key && fields && !recordedSamples.has(key)) recordedSamples.set(key, fields as Fields);
    if (!frame.method) pending.delete(frame.id);
  }
}

export function codexFields(method: string): Fields {
  const sample = recordedSamples.get(method);
  if (!sample) throw new Error(`Missing recorded Codex method: ${method}`);
  return structuredClone(sample);
}

export function withId(method: string, field: "thread" | "turn", id: unknown, extra: Fields = {}) {
  const sample = codexFields(method);
  return { ...sample, [field]: { ...(sample[field] as Fields), id, ...extra } };
}

interface HarnessReplay extends Replay {
  workspace: Workspace;
  workspaceState: WorkspaceState;
}

interface HarnessModule {
  loadFixture(backend: Backend, name: string): Promise<Fixture>;
  readRecording(file: string): Recording;
  recordingPath(backend: Backend, name: string): string;
  replay(backend: Backend, rec: Recording, f: Fixture): Promise<HarnessReplay>;
  transcript(messages: Replay["messages"], backend?: Backend): string;
}

// The snap harness uses import.meta and runs as ESM outside the CommonJS service project.
export async function loadHarness(): Promise<HarnessModule> {
  const id = "../../snap/harness.ts";
  return (await import(/* @vite-ignore */ id)) as HarnessModule;
}
