import { arrangeModelContext, projectVerifiedReferences } from "../../../shared/context-continuity";
import { bodyDigest, verifiedProjection, type PiContinuity } from "./acp/capabilities";
import {
  calculateContextTokens,
  convertToLlm,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { getCurrentSystemMessage, getSystemMessageText } from "@earendil-works/pi-ai";
import { replayTextTokens, statelessPiReplay } from "./pi-token-estimate";

type Messages = Parameters<typeof convertToLlm>[0];

export function projectStatelessContext(messages: Messages, live: PiContinuity) {
  const { verifiedReferences, entryIds, activeWork } = verifiedProjection(messages, live);
  const projected = projectVerifiedReferences(messages, {
    references: verifiedReferences,
    entryIds,
    sha256: bodyDigest,
  });
  return arrangeModelContext(projected.messages, {
    activeWork,
    makeActiveWorkMessage: (content) => ({
      role: "custom" as const,
      customType: "yaat-current-work",
      content,
      display: false,
      timestamp: 0,
    }),
  });
}

export function replayNeedsCompaction(
  model: ExtensionContext["model"],
  sessionManager: Pick<ExtensionContext["sessionManager"], "buildSessionProjection" | "getBranch">,
  modelRegistry: Pick<ExtensionContext["modelRegistry"], "find">,
  target: string,
  live?: PiContinuity,
): boolean {
  if (!model || `${model.provider}/${model.id}` !== target)
    throw new Error("Pi model changed before replay estimation");
  if (!statelessPiReplay(model.provider, model.api)) return false;

  const branch = sessionManager.getBranch();
  let checkpoint = branch.length - 1;
  while (checkpoint >= 0 && branch[checkpoint].type !== "compaction") checkpoint--;
  // The projection puts the checkpoint first, before even the retained older entries.
  const recent = new Set(branch.slice(checkpoint + 1).map((entry) => entry.id));
  const projection = sessionManager.buildSessionProjection();
  const prior = [...projection.entries]
    .reverse()
    .find(
      ({ sourceEntry, messages }) =>
        recent.has(sourceEntry.id) &&
        messages.some(
          (message) =>
            message.role === "assistant" &&
            message.stopReason !== "aborted" &&
            message.stopReason !== "error" &&
            message.usage &&
            calculateContextTokens(message.usage) > 0,
        ),
    )?.sourceEntry;
  const assistant =
    prior?.type === "message" && prior.message.role === "assistant" ? prior.message : undefined;
  if (!assistant && checkpoint < 0) return false;
  if (assistant?.provider === model.provider) {
    if (assistant.model === model.id) return false;
    const previousModel = modelRegistry.find(assistant.provider, assistant.model);
    if (!previousModel || previousModel.contextWindow <= model.contextWindow) return false;
  }

  // Leave room for tool schemas, the incoming prompt, provider framing, and output.
  // Pi clamps its request's output ceiling to the space remaining in context.
  const budget = model.contextWindow * 0.83;
  const currentSystem = getCurrentSystemMessage(projection.messages);
  const projected = live ? projectStatelessContext(projection.messages, live) : projection.messages;
  const messages = convertToLlm([
    ...projected.filter(({ role }) => role !== "system"),
    ...(currentSystem ? [currentSystem] : []),
  ]);
  let estimate = 0;
  for (const message of messages) {
    estimate += 12;
    if (message.role === "system") {
      estimate += replayTextTokens(getSystemMessageText(message));
    } else {
      const { content } = message;
      if (typeof content === "string") estimate += replayTextTokens(content);
      else
        for (const block of content) {
          if (block.type === "text") estimate += replayTextTokens(block.text);
          else if (block.type === "image")
            estimate += 1200; // Pi's native per-image estimate.
          else if (block.type === "toolCall")
            estimate += replayTextTokens(block.name + JSON.stringify(block.arguments));
          else if (
            block.type === "thinking" &&
            message.role === "assistant" &&
            message.provider === model.provider &&
            message.model === model.id &&
            message.api === model.api
          )
            estimate += replayTextTokens(block.thinking);
        }
    }
    if (estimate >= budget) {
      // A persisted checkpoint may still retain an oversized tail. The same
      // check protects both the current send and a later retry or cold resume.
      if (!assistant)
        throw new Error("The retained Pi context exceeds the replay budget after compaction");
      return true;
    }
  }
  return false;
}
