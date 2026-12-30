import { arrangeModelContext, projectVerifiedReferences } from "../../../shared/context-continuity";
import { bodyDigest, verifiedProjection, type PiContinuity } from "./acp/capabilities";
import {
  calculateContextTokens,
  convertToLlm,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { getCurrentSystemMessage, getSystemMessageText } from "@earendil-works/pi-ai";
import { supersededPiRecoveryTurns } from "./pi-recovery";
import { replayTextTokens, statelessPiReplay } from "./pi-token-estimate";

type Messages = Parameters<typeof convertToLlm>[0];

type Projection = ReturnType<ExtensionContext["sessionManager"]["buildSessionProjection"]>;
const WORK = "yaat-current-work";

export function projectStatelessContext(
  messages: Messages,
  live: PiContinuity,
  getProjection: () => Projection,
  append?: (type: string, data: unknown) => void,
) {
  const { verifiedReferences, entryIds, activeWork } = verifiedProjection(messages, live);
  const projected = projectVerifiedReferences(messages, {
    references: verifiedReferences,
    entryIds,
    sha256: bodyDigest,
  });
  if (!activeWork) return projected.messages;
  const projection = getProjection();
  // Pi projects the checkpoint first and may retain older custom entries in
  // its tail. Only markers from this checkpoint belong to the new prefix.
  const head = projection.entries[0]?.sourceEntry;
  const checkpoint = head?.type === "compaction" ? head.id : undefined;
  const history: { end: number; section: string }[] = [];
  const omitted = supersededPiRecoveryTurns(projection.messages.filter((m) => m.role !== "system"));
  let end = 0,
    offset = 0;
  for (const entry of projection.entries) {
    const source = entry.sourceEntry;
    if (source.type === "custom" && source.customType === WORK) {
      const data = source.data as { checkpoint?: string; section?: string } | undefined;
      if (
        data?.checkpoint === checkpoint &&
        typeof data?.section === "string" &&
        end <= messages.length
      )
        history.push({ end, section: data.section });
    }
    for (const m of entry.messages) {
      if (m.role !== "system" && !omitted.has(offset++)) end++;
    }
  }
  return arrangeModelContext(projected.messages, {
    history,
    remember: (section) => append?.(WORK, { checkpoint, section }),
    activeWork,
    makeActiveWorkMessage: (content) => ({
      role: "custom" as const,
      customType: WORK,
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
  basePrompt?: string,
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
  const conversation = projection.messages.filter((m) => m.role !== "system");
  const omitted = supersededPiRecoveryTurns(conversation);
  const visible = conversation.filter((_, i) => !omitted.has(i));
  const projected = live ? projectStatelessContext(visible, live, () => projection) : visible;
  // Before Pi runs before_agent_start, the idle base has the restored workspace
  // resources but lacks panel sections. The persisted ACP prompt has the opposite gap.
  const sections = currentSystem?.sections;
  const restored =
    basePrompt &&
    [basePrompt, sections?.agent_team_panel, sections?.subagent_delegation]
      .filter(Boolean)
      .join("\n\n");
  let estimate = Math.max(
    currentSystem ? 12 + replayTextTokens(getSystemMessageText(currentSystem)) : 0,
    restored ? 12 + replayTextTokens(restored) : 0,
  );
  const messages = convertToLlm(projected);
  for (const message of messages) {
    if (estimate >= budget) break;
    estimate += 12;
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
  if (estimate < budget) return false;
  // A persisted checkpoint may still retain an oversized tail. The same
  // check protects both the current send and a later retry or cold resume.
  if (!assistant)
    throw new Error("The retained Pi context exceeds the replay budget after compaction");
  return true;
}
