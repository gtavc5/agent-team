import { expect, it } from "vitest";
import { authenticatePiRecoveryMessage, signPiRecoveryPrompt } from "../../src/session/pi-recovery";

it("authenticates prompt content without swallowing Pi's image normalization hints", () => {
  const envelope = {
    inputId: "retry",
    text: "human input",
    recovery: { outageId: "outage", supersedes: ["previous"] },
  };
  const token = "test token";
  const signed = signPiRecoveryPrompt(envelope, token);
  const user = (text: string) => ({ role: "user", content: [{ type: "text", text }] });
  const hint = "\n\n[Image omitted: could not be converted to a supported inline image format.]";
  expect(authenticatePiRecoveryMessage(user(signed + hint), token)).toEqual({
    ...user(envelope.text + hint),
    yaatRecovery: { ...envelope.recovery, inputId: envelope.inputId },
  });
  expect(authenticatePiRecoveryMessage(user(signed), "wrong token")).toBeUndefined();
  expect(
    authenticatePiRecoveryMessage(user(signed.replace("human", "other")), token),
  ).toBeUndefined();
});
