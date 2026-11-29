import type {
  AgentInfo,
  Message,
  Objective,
  Project,
  StreamEvent,
  Workspace,
} from "../../src/state/useServer";

export function agent(id: string, fields: Partial<AgentInfo> = {}): AgentInfo {
  return {
    id,
    name: "Agent",
    model: "claude-opus-5-5",
    avatar: "A",
    color: "#888",
    isDefault: true,
    ...fields,
  };
}

export function workspace(id: string, fields: Partial<Workspace> = {}): Workspace {
  return {
    id,
    name: id,
    project: "repo",
    hostId: "local",
    cwd: "/repo",
    agents: [],
    messages: [],
    createdAt: 1,
    ...fields,
  };
}

export function mobileAttention(now: number) {
  const session = (id: string, over: Partial<Workspace> = {}) =>
    workspace(id, { cwd: `/repo/${id}`, createdAt: now - 5000, lastMessageAt: now, ...over });
  const lead = session("lead", {
    cwd: "/repo/project",
    projectLink: { projectId: "p1", role: "lead" },
  });
  const worker = { projectId: "p1", role: "worker" } as const;
  const waiting = session("B", { projectLink: worker, awaitsUser: true });
  const unread = session("C", { projectLink: worker, unread: 8 });
  const active = session("A");
  return {
    active,
    waiting,
    unread,
    workspaces: [active, lead, waiting, unread],
    projects: [project("p1", { root: "/repo/project", createdAt: now - 10_000 })],
  };
}

export function message(id: string, fields: Partial<Message> = {}): Message {
  return { id, kind: "agent", agentId: "a", content: "", timestamp: 1, status: "done", ...fields };
}

export const newMessageFrame = (
  workspaceId: string,
  message: Message,
  fields: { queued?: boolean } = {},
) => ({ type: "new_message", workspaceId, message, ...fields });

type MessageDoneFields = Omit<Partial<Message>, "queuedFor" | "quote"> & {
  queuedFor?: string | null;
  quote?: Message["quote"] | null;
  queued?: boolean;
};

export const messageDoneFrame = (
  workspaceId: string,
  messageId: string,
  fields: MessageDoneFields,
) => ({ type: "message_done", workspaceId, messageId, ...fields });

export function streamEvent(kind: string, fields: Partial<StreamEvent> = {}): StreamEvent {
  return { kind, content: "", ...fields };
}

export function subagentEvent(
  kind: string,
  taskId: string,
  fields: Partial<NonNullable<StreamEvent["subagent"]>> = {},
): StreamEvent {
  return streamEvent(kind, { subagent: { taskId, description: "", ...fields } });
}

export function objective(id: string, fields: Partial<Objective> = {}): Objective {
  return {
    id,
    area: id.split("/")[0],
    title: id,
    goal: `goal of ${id}`,
    status: "active",
    priority: "normal",
    dependsOn: [],
    tasks: [],
    decisions: [],
    sessions: [],
    updatedAt: 1_800_000_000_000,
    ...fields,
  };
}

export function project(id: string, fields: Partial<Project> = {}): Project {
  return {
    id,
    name: "Project",
    root: "/repo",
    leadWorkspaceId: "lead",
    createdAt: 1,
    objectives: [],
    ...fields,
  };
}
