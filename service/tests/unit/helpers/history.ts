import * as path from "node:path";
import { onTestFinished } from "vitest";
import { HistoryService } from "../../../src/workspace/history-service";
import {
  closeHistory,
  historyFile,
  historyIndexFile,
  historyOf,
} from "../../../src/workspace/state";
import type { StreamEvent, SubAgentInfo } from "../../../src/session/types";
import type { Message } from "../../../src/workspace/workspace";
import { testDirectory } from "./temp-directory";

export function childTrace(
  taskId: string,
  description: string,
  events: StreamEvent[],
  metadata: Partial<Omit<SubAgentInfo, "taskId" | "description" | "events">> = {},
): StreamEvent {
  return {
    kind: "subagent_start",
    content: "",
    subagent: { taskId, description, events, ...metadata },
  };
}

export const historyMessage = (
  id: string,
  content: string,
  timestamp = 1,
  over: Partial<Message> = {},
): Message => ({
  id,
  kind: "agent",
  agentId: "a",
  content,
  timestamp,
  status: "done",
  ...over,
});

export const userMessage = (id: string, content: string, timestamp = 1) =>
  historyMessage(id, content, timestamp, { kind: "user", agentId: null });

export function setupHistory() {
  const base = testDirectory("agent-team-history-");
  const indexes: HistoryService[] = [];
  const openIndex = (file?: string) => {
    const index = new HistoryService(
      file ? path.join(base, file) : historyIndexFile(base),
      historyFile(base),
    );
    indexes.push(index);
    return index;
  };
  const history = openIndex();
  onTestFinished(async () => {
    for (const index of indexes) await index.close();
    closeHistory(base);
  });
  const save = (session: string, messages: Message[]) => {
    historyOf(base).save(session, messages, "all");
    for (const index of indexes) index.changed();
  };
  return { base, history, save, openIndex };
}
