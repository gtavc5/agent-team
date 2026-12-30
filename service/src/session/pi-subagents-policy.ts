import type { PiSubagentsDelegation } from "../config/config";

const WORKFLOW_DISABLED_NOTICE =
  "`workflow-scripts` is disabled here. Use subagent tasks or options.chain. Never use subagent_workflow or workflow, even via skills.";
const SPEC_CAP_TIP = "16 KiB input cap. Store larger specs outside repo. Pass only path in task.";

export function buildSubagentDelegationPolicy(
  delegation: PiSubagentsDelegation = "proactive",
  workflowScriptsDisabled = true,
): string {
  if (delegation === "manual") {
    return workflowScriptsDisabled ? WORKFLOW_DISABLED_NOTICE : "";
  }
  return [
    "STANDING DELEGATION POLICY (YAAT default):",
    "Enabled subagent tools preauthorized. Before edits split 2+ clear disjoint slices among worker agents. Parallel writers require worktree: true (clean Git only). Keep coupled edits and small lookups direct.",
    "Readers may share cwd. Delegate bulky reads (scout), media and fresh completeness checks. Use reviewer after edits, oracle for risky advice. Separate child reports from direct evidence. Check disputed/risky file:line claims before acting.",
    "Use options.gate for deterministic writer checks.",
    workflowScriptsDisabled ? `${WORKFLOW_DISABLED_NOTICE} ${SPEC_CAP_TIP}` : SPEC_CAP_TIP,
  ].join("\n");
}
