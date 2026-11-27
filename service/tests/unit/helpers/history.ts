import * as fs from "node:fs";
import * as os from "node:os";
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
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "agent-team-history-"));
  const history = new HistoryService(historyIndexFile(base), historyFile(base));
  onTestFinished(async () => {
    await history.close();
    closeHistory(base);
    fs.rmSync(base, { recursive: true, force: true });
  });
  const save = (session: string, messages: Message[]) => {
    historyOf(base).save(session, messages, "all");
    history.changed();
  };
  return { base, history, save };
}
