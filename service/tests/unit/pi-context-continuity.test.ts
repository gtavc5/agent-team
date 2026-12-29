import { createHash } from "node:crypto";
import { contentText } from "@earendil-works/pi-ai";
import { expect, it } from "vitest";
import {
  projectVerifiedReferences,
  type VerifiedReference,
} from "../../../shared/context-continuity";
import { toolHistoryMessages } from "./helpers/pi-recordings";

const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

it("keeps tool output verbatim through two steering inputs until the assistant finishes", () => {
  // Insert the recorded consecutive user inputs before the recorded tool turn closes.
  const [call, output, done, first, second] = toolHistoryMessages(
    "00000013",
    "00000014",
    "00000015",
    "0000010f",
    "00000110",
  );
  if (output.role !== "toolResult") throw Error("Missing recorded Pi tool result");
  const reference: VerifiedReference = {
    kind: "tool_output",
    sourceId: "s-steer",
    toolCallId: output.toolCallId,
    toolName: output.toolName,
    verified: true,
    roleAuthorized: true,
    contentSha256: sha256(contentText(output.content)),
    title: "Active steering output",
    retrieveWith: "read s-steer",
  };
  const messages = [call, output, first, second];
  const options = { references: [reference], sha256 };
  const result = projectVerifiedReferences(messages, options);
  expect(result.replaced).toEqual([]);
  expect(result.messages).toBe(messages);
  expect(projectVerifiedReferences([...messages, done], options).replaced).toMatchObject([
    { index: 1, toolCallId: output.toolCallId },
  ]);
});
