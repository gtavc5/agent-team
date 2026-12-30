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
