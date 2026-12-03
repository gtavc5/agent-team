export type ScheduledMessageStatus =
  | "scheduled"
  | "due_waiting"
  | "dispatching"
  | "dispatched"
  | "missed"
  | "cancelled"
  | "outcome_unknown";

export interface ScheduledMessage {
  id: string;
  workspaceId: string;
  agentId?: string;
  text: string;
  trigger: { kind: "once"; runAt: number };
  createdAt: number;
  createdBy: "user" | "agent";
  status: ScheduledMessageStatus;
  triggerId: string;
  dispatchedAt?: number;
  messageId?: string;
  turnCompletedAt?: number;
}
