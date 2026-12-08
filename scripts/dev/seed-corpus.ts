import { execFileSync } from "node:child_process";
import { closeHistory, saveWorkspace } from "../../service/src/workspace/state";
import type { AgentState, WorkspaceState } from "../../service/src/workspace/types";

export const EMPTY_USAGE: AgentState["session"]["usage"] = {
  input_tokens: 0,
  output_tokens: 0,
  cache_read_tokens: 0,
  cache_creation_tokens: 0,
  turns: 0,
  duration_ms: 0,
};

export const seedGit = (...args: string[]) => execFileSync("git", args, { stdio: "pipe" });

export function seedCommit(
  dir: string,
  user: string,
  email: string,
  file: string,
  message: string,
): void {
  seedGit("-C", dir, "add", "--", file);
  seedGit(
    "-C",
    dir,
    "-c",
    `user.name=${user}`,
    "-c",
    `user.email=${email}`,
    "commit",
    "--no-gpg-sign",
    "-qm",
    message,
  );
}

export function seedWorkspaces(base: string, states: Iterable<WorkspaceState>): void {
  try {
    for (const state of states) saveWorkspace(base, state);
  } finally {
    closeHistory(base);
  }
}
