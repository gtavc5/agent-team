import type { PiSubagentsDelegation } from "../config/config";

const WORKFLOW_DISABLED_NOTICE =
  "`workflow-scripts` is disabled here. Use `subagent` with `tasks` or `options.chain`, never `subagent_workflow` or `workflow`, even if a skill suggests it.";
const SPEC_CAP_TIP =
  "Inputs are capped at 16 KiB; save large specs outside the repo and pass only the path in `task`.";

export function buildSubagentDelegationPolicy(
  delegation: PiSubagentsDelegation = "proactive",
  workflowScriptsDisabled = true,
): string {
  if (delegation === "manual") {
    return workflowScriptsDisabled ? WORKFLOW_DISABLED_NOTICE : "";
  }
  return [
    "STANDING DELEGATION POLICY (YAAT default):",
    "- Enabled subagent tools are pre-authorized by this project without per-turn approval.",
    "- Decide before writing while the Git tree is clean: if a task splits into two or more disjoint slices with clear contracts, fan out `worker` children with `worktree: true` upfront (once local edits start, `worktree: true` is blocked); keep tightly coupled edits sharing types, state, or CSS direct regardless of file count.",
    "- Protect main-session context: offload read-only work whose raw output is bulky compared to the needed summary (broad multi-area reconnaissance via `scout`, multi-screenshot or media inspection, or fresh-context completeness checks in long sessions); keep quick, narrow lookups direct.",
    "- Use `reviewer` for independent post-edit review and `oracle` for high-risk second opinions. When synthesizing child findings, distinguish directly read evidence from child reports and spot-check contested or high-risk `file:line` claims before acting on them.",
    "- Concurrent readers may share `cwd`; concurrent writers require `worktree: true` on a clean Git tree.",
    `- ${workflowScriptsDisabled ? `${WORKFLOW_DISABLED_NOTICE} ${SPEC_CAP_TIP}` : SPEC_CAP_TIP}`,
    "- Use `options.gate` when a deterministic post-edit check should guard a writer child.",
  ].join("\n");
}
