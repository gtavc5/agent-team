import type { AgentInfo } from "../domain/client";
import { AgentAvatar } from "../workspace/avatar";

export function SendAvatar({ agent }: { agent: AgentInfo | null }) {
  if (!agent) return null;
  return (
    <span className="pick-send-avatar" title={agent.name}>
      <AgentAvatar agent={agent} size={16} />
    </span>
  );
}
