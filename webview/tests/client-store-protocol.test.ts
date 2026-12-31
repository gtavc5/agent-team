import { describe, expect, it } from "vitest";
import { ClientStore } from "../src/state/clientStore";
import { initFrame, messagePage } from "./fakeSocket";
import { agent, message, workspace } from "./helpers/fixtures";

describe("typed WS protocol", () => {
  it("applies recipient changes even after queuedFor clears", () => {
    const store = new ClientStore({ retainInactive: false });
    const ws = workspace("w", { agents: [agent("a"), agent("b")] });
    const row = message("u", {
      kind: "user",
      agentId: null,
      content: "report",
      to: "a",
      queuedFor: "a",
      status: "queued",
    });
    try {
      store.applyFrame(initFrame([ws]), 1);
      store.applyFrame(messagePage(ws.id, [row]));
      store.applyFrame({
        type: "message_done",
        workspaceId: ws.id,
        messageId: row.id,
        content: row.content,
        status: "done",
        queuedFor: null,
        to: "b",
      });
      const live = store.getState().workspaces[0].messages[0];
      expect(live.to).toBe("b");
      expect(live.queuedFor).toBeUndefined();
    } finally {
      store.dispose();
    }
  });
});
