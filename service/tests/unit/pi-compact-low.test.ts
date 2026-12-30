import { contentText, createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { expect, it } from "vitest";
import piCompactLow from "../../src/session/pi-compact-low";
import { recordedMessages, toolHistoryMessages } from "./helpers/pi-recordings";
import { compactionSession, offlineRuntime } from "./helpers/pi-compaction";

it("counts custom instructions before Pi summarizes, splits or rejects history", async () => {
  const modelRuntime = await offlineRuntime();
  // Only the terminal messages serve as summary responses. Pi prepares each request and
  // writes the resulting checkpoint, including usage accumulated over rolling chunks.
  const replies = recordedMessages("single-queue-order").filter((m) => m.role === "assistant");
  const requests: string[] = [];
  modelRuntime.registerProvider("offline", {
    api: "pi-replay",
    baseUrl: "http://127.0.0.1",
    apiKey: "fixture",
    models: [
      {
        id: "summary",
        name: "Summary",
        reasoning: true,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 4_000,
        maxTokens: 1_000,
      },
    ],
    streamSimple(_model, context) {
      const stream = createAssistantMessageEventStream();
      const reply = replies[requests.length];
      requests.push(contentText(context.messages.at(-1)!.content));
      if (!reply) throw Error("Unexpected summary request");
      stream.end(reply);
      return stream;
    },
  });
  const model = modelRuntime.getModel("offline", "summary");
  if (!model) throw Error("Missing Pi replay provider");
  const { session, sessionManager, notices } = await compactionSession(
    modelRuntime,
    model,
    piCompactLow,
    1,
  );

  // Two similarly sized recorded prompts, then a short retained user turn.
  const [first, second, last] = toolHistoryMessages("0000009d", "000000a3", "000000a9");
  sessionManager.appendMessage(first);
  const singleTail = sessionManager.appendMessage(second);
  const tail = sessionManager.appendMessage(last);
  const baseline = await session.compact();
  expect(baseline.summary).toContain(contentText(replies[0].content));
  expect(requests).toHaveLength(1);

  sessionManager.branch(tail);
  const split = await session.compact("guide ".repeat(650));
  expect(requests).toHaveLength(3);
  expect(requests[2]).toContain(`<previous-summary>\n${contentText(replies[1].content)}\n`);
  expect(split.summary).toContain(contentText(replies[2].content));
  expect(split.usage?.totalTokens).toBe(
    replies[1].usage.totalTokens + replies[2].usage.totalTokens,
  );
  const prompts = [first, second].map((message) => contentText(message.content));
  expect(requests.map((text) => prompts.map((prompt) => text.includes(prompt)))).toEqual([
    [true, true],
    [true, false],
    [false, true],
  ]);
  expect(notices).toEqual([]);

  sessionManager.branch(singleTail);
  await expect(session.compact("limit ".repeat(1_100))).rejects.toThrow("Compaction cancelled");
  expect(sessionManager.getLeafId()).toBe(singleTail);
  expect(requests).toHaveLength(3);
  expect(notices).toEqual([expect.stringMatching(/^error .*exceeds the summary input budget/)]);
});
