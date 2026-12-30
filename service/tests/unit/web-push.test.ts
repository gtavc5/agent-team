import { createECDH, randomBytes } from "node:crypto";
import { expect, it, vi } from "vitest";
import { PushCues } from "../../src/push/cues";
import { PushStore } from "../../src/push/store";
import type { Delivery } from "../../src/push/transport";
import { replyPreview } from "../../../shared/reply-preview";
import { testDirectory } from "./helpers/temp-directory";
import { setupProjects } from "./projectHarness";

it("sends test push notifications with high urgency", async () => {
  const send = vi.fn((_endpoint: string, _wire: Delivery) => Promise.resolve(201));
  const store = new PushStore(testDirectory("yaat-push-"), send, () =>
    Promise.resolve({ address: "1.1.1.1", family: 4 }),
  );
  await store.subscribe({
    endpoint: "https://fcm.googleapis.com/fcm/send/201",
    keys: {
      p256dh: createECDH("prime256v1").generateKeys().toString("base64url"),
      auth: randomBytes(16).toString("base64url"),
    },
  });
  await store.broadcast({ body: "Test notification", trigger: "test", test: true });
  expect(send.mock.calls[0]?.[1].headers.Urgency).toBe("high");
});

it("uses the first two CJK sentences in a reply preview", () => {
  expect(replyPreview("**完成了**。请检查结果！第三句。")).toBe("完成了。请检查结果！");
});

it("bounds multilingual previews by sentence, grapheme and payload bytes", () => {
  expect(replyPreview("「等等……」再说。第三句。")).toBe("「等等……」再说。");
  expect(replyPreview("测".repeat(121))).toBe("测".repeat(99) + "…");
  expect(replyPreview("… !?", "Question")).toBe("Question");
  expect(replyPreview("```js\ncode\n```")).toBe("Reply");
  const family = "👨‍👩‍👧‍👦";
  const clipped = replyPreview("Done " + family.repeat(180));
  expect(clipped.endsWith(family + "…")).toBe(true);
  expect(Buffer.byteLength(clipped)).toBeLessThanOrEqual(2048);
});

it("holds a live Lead reply notification until settlement", () => {
  const { lead, project } = setupProjects().create("Lead");
  const agent = lead.resolveAgent()!;
  const input = {
    id: "input",
    kind: "user" as const,
    agentId: null,
    content: "question",
    status: "done" as const,
    timestamp: 1,
  };
  lead.messages.push(input);
  agent.turns.input = { id: input.id, replies: ["reply"] };
  const reply = { ...input, kind: "agent" as const, id: "reply", content: "**All done**." };
  let atRest = false;
  const send = vi.fn();
  const cues = new PushCues(
    () => true,
    () => (atRest ? "ready" : "busy"),
    send,
    () => project.name,
  );
  cues.terminal(lead, agent.info.id, reply, false);
  cues.flush(lead);
  expect(send).not.toHaveBeenCalled();

  atRest = true;
  cues.flush(lead);
  expect(send).toHaveBeenCalledWith(
    expect.objectContaining({ trigger: "reply", title: "Lead", body: "All done." }),
  );
  agent.turns.input = { id: input.id, replies: [reply.id] };
  cues.terminal(lead, agent.info.id, reply, false);
  cues.flush(lead);
  expect(send).toHaveBeenCalledOnce();
  cues.terminal(lead, agent.info.id, { ...reply, id: "previous-turn" }, false);
  cues.flush(lead);
  expect(send).toHaveBeenCalledOnce();
});
