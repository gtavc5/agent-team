import type { InitFrame, ServerWsMessage, WorkspaceMessagesFrame } from "../../shared/ws-protocol";
import type { Message, Workspace } from "../src/domain/client";

export const initFrame = (
  workspaces: Workspace[],
  fields: Partial<Omit<InitFrame, "type" | "workspaces">> = {},
): InitFrame => ({
  type: "init",
  workspaces,
  config: { presets: [], models: [], commands: [], hosts: {} },
  hosts: [],
  ...fields,
});

export const messagePage = (
  workspaceId: string,
  messages: Message[],
  paging: { before?: number | null; hasMore?: boolean } = {},
): WorkspaceMessagesFrame => ({ type: "workspace_messages", workspaceId, messages, ...paging });

export const searchReply = (
  query: string,
  workspace: Pick<Workspace, "id" | "name">,
  ...messages: Pick<Message, "id" | "timestamp" | "content">[]
): Extract<ServerWsMessage, { type: "search_results" }> => ({
  type: "search_results",
  query,
  hits: messages.map(({ id, timestamp, content }) => ({
    workspaceId: workspace.id,
    workspaceName: workspace.name,
    messageId: id,
    timestamp,
    snippet: content,
  })),
});

// Minimal WebSocket stand-in: the test opens it, feeds frames, and watches
// what the hook sends. Never closes on its own, like a socket whose peer
// vanished without a FIN.
export class FakeSocket {
  static instances: FakeSocket[] = [];
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  readyState = FakeSocket.CONNECTING;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  constructor(public url: string) {
    FakeSocket.instances.push(this);
  }
  open() {
    this.readyState = FakeSocket.OPEN;
    this.onopen?.();
  }
  receive(frame: unknown) {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
  send(data: string) {
    this.sent.push(data);
  }
  close() {
    this.readyState = FakeSocket.CLOSED;
  }
  // The peer went away and the browser noticed.
  drop() {
    this.readyState = FakeSocket.CLOSED;
    this.onclose?.();
  }
  frames(...types: string[]): Array<Record<string, unknown>> {
    const frames = this.sent.map((s) => JSON.parse(s) as Record<string, unknown>);
    return types.length
      ? frames.filter(({ type }) => typeof type === "string" && types.includes(type))
      : frames;
  }
}
