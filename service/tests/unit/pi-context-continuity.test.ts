import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  projectVerifiedReferences,
  type ReferenceCandidateMessage,
  type VerifiedReference,
} from "../../../shared/context-continuity";

const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

describe("projectVerifiedReferences steering-turn protection", () => {
  it("keeps active tool results verbatim when followed by multiple steering user messages", () => {
    const big = "A".repeat(2_000);
    const messages: ReferenceCandidateMessage[] = [
      {
        role: "assistant",
        content: [{ type: "toolCall", id: "call-steer", name: "read", arguments: {} }],
        stopReason: "toolUse",
      },
      {
        role: "toolResult",
        toolCallId: "call-steer",
        toolName: "read",
        content: [{ type: "text", text: big }],
      },
      { role: "user", content: [{ type: "text", text: "steering follow-up 1" }] },
      { role: "user", content: [{ type: "text", text: "steering follow-up 2" }] },
    ];
    const refs: VerifiedReference[] = [
      {
        kind: "tool_output",
        sourceId: "s-steer",
        toolCallId: "call-steer",
        toolName: "read",
        verified: true,
        roleAuthorized: true,
        contentSha256: sha256(big),
        title: "Active steering output",
        retrieveWith: "read s-steer",
      },
    ];

    const result = projectVerifiedReferences(messages, { references: refs, sha256 });
    expect(result.replaced).toEqual([]);
    expect(result.messages).toBe(messages);
  });
});
