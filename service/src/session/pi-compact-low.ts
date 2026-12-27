import { getSupportedThinkingLevels, type Usage } from "@earendil-works/pi-ai";
import {
  compact,
  convertToLlm,
  generateSummaryWithUsage,
  serializeConversation,
  SettingsManager,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { collectNativeFiles, providerCapabilities, summaryGuidance } from "./acp/capabilities";
import { replayTextTokens } from "./pi-token-estimate";
import { row } from "./lf-json";

export default function piCompactLow(pi: ExtensionAPI) {
  pi.on("session_before_compact", async (event, ctx) => {
    const { model, modelRegistry } = ctx;
    if (!model || providerCapabilities(model.provider).ownsCompaction) return;
    const { preparation, branchEntries, customInstructions, signal } = event;
    try {
      // A provider switch can leave native ACP reads and edits in this span.
      for (const messages of [
        preparation.messagesToSummarize,
        preparation.turnPrefixMessages ?? [],
      ])
        for (const message of messages)
          if (message.role === "assistant")
            collectNativeFiles(message, preparation.fileOps.read, preparation.fileOps.edited);
      // Pi skips file details from hook-generated summaries on the next compaction.
      const previous = branchEntries.filter((entry) => entry.type === "compaction").at(-1);
      if (previous?.fromHook && previous.summary === preparation.previousSummary) {
        const files = row(previous.details);
        for (const [paths, target] of [
          [files.readFiles, preparation.fileOps.read],
          [files.modifiedFiles, preparation.fileOps.edited],
        ] as const) {
          if (Array.isArray(paths))
            for (const path of paths) if (typeof path === "string") target.add(path);
        }
      }

      const levels = getSupportedThinkingLevels(model);
      const effort = levels.includes("low") ? "low" : levels.find((level) => level !== "off");
      const guidance = summaryGuidance(pi);
      const trimmedInstructions = customInstructions?.trim();
      const effectiveInstructions = trimmedInstructions
        ? `${guidance}\n\n${trimmedInstructions}`
        : guidance;
      const stream: NonNullable<Parameters<typeof compact>[7]> = (target, context, options) =>
        modelRegistry.streamSimple(target, context, options);
      const retry = SettingsManager.inMemory(pi.getSettings()).getRetrySettings();
      const compaction = await compactHistory(
        preparation,
        model,
        effectiveInstructions,
        signal,
        effort,
        stream,
        retry,
      );
      signal.throwIfAborted();
      return { compaction };
    } catch (error) {
      // Throwing would let Pi retry at the conversation's original effort.
      if (!signal.aborted)
        ctx.ui.notify(
          `Compaction failed: ${error instanceof Error ? error.message : String(error)}`,
          "error",
        );
      return { cancel: true };
    }
  });
}

// Keep Pi's native split-turn and file-operation handling on the final call.
async function compactHistory(
  preparation: Parameters<typeof compact>[0],
  model: Parameters<typeof compact>[1],
  instructions: string | undefined,
  signal: AbortSignal,
  effort: Parameters<typeof compact>[6],
  stream: NonNullable<Parameters<typeof compact>[7]>,
  retry: Parameters<typeof compact>[9],
) {
  const finish = (input: typeof preparation, streamFn = stream) =>
    compact(
      input,
      model,
      undefined,
      undefined,
      instructions,
      signal,
      effort,
      streamFn,
      undefined,
      retry,
    );
  signal.throwIfAborted();

  const { messagesToSummarize: messages, turnPrefixMessages, isSplitTurn } = preparation;
  const estimate = (input: typeof messages) =>
    replayTextTokens(serializeConversation(convertToLlm(input)));
  // Pi clamps a model's output ceiling to the space left in context. For a
  // rolling request, reserve an explicit allowance against the denser estimate.
  const window = model.contextWindow;
  const output = Math.min(model.maxTokens, Math.floor(window * 0.15));
  const framing = Math.min(2048, Math.floor(window * 0.08));
  const budget =
    Math.min(window * 0.83, window - output) - framing - replayTextTokens(instructions ?? "");
  const summaryTokens = (summary?: string) => replayTextTokens(summary ?? "");
  let previousSummary = preparation.previousSummary;
  if (isSplitTurn && estimate(turnPrefixMessages) > budget)
    throw new Error("The retained turn prefix is too large to summarize");
  if (!(estimate(messages) + (messages.length ? summaryTokens(previousSummary) : 0) > budget))
    return finish(preparation);

  const rollingStream: typeof stream = (target, context, options) =>
    stream(target, context, { ...options, maxTokens: output });
  // Use the same serialization as native compaction, including tool-result truncation.
  const sizes = messages.map((message) => estimate([message]) + 2);
  let start = 0;
  let usage: Usage | undefined;
  while (start < messages.length) {
    const available = budget - summaryTokens(previousSummary);
    let end = start;
    let tokens = 0;
    while (end < messages.length && tokens + sizes[end] <= available) tokens += sizes[end++];
    if (end === start) throw new Error("A Pi compaction message exceeds the summary input budget");
    const chunk = messages.slice(start, end);
    if (end === messages.length) {
      const final = await finish(
        { ...preparation, messagesToSummarize: chunk, previousSummary },
        rollingStream,
      );
      if (usage) final.usage = final.usage ? addUsage(usage, final.usage) : usage;
      return final;
    }

    const result = await generateSummaryWithUsage(
      chunk,
      model,
      undefined,
      undefined,
      undefined,
      signal,
      instructions,
      previousSummary,
      effort,
      rollingStream,
      undefined,
      retry,
    );
    signal.throwIfAborted();
    usage = usage ? addUsage(usage, result.usage) : result.usage;
    previousSummary = result.text;
    start = end;
  }
  throw new Error("The previous Pi summary exceeds the summary input budget");
}

function addUsage(first: Usage, next: Usage): Usage {
  const { cost } = first;
  return {
    input: first.input + next.input,
    output: first.output + next.output,
    cacheRead: first.cacheRead + next.cacheRead,
    cacheWrite: first.cacheWrite + next.cacheWrite,
    totalTokens: first.totalTokens + next.totalTokens,
    ...(first.cacheWrite1h !== undefined || next.cacheWrite1h !== undefined
      ? { cacheWrite1h: (first.cacheWrite1h ?? 0) + (next.cacheWrite1h ?? 0) }
      : {}),
    ...(first.reasoning !== undefined || next.reasoning !== undefined
      ? { reasoning: (first.reasoning ?? 0) + (next.reasoning ?? 0) }
      : {}),
    ...(first.imageOutput !== undefined || next.imageOutput !== undefined
      ? { imageOutput: (first.imageOutput ?? 0) + (next.imageOutput ?? 0) }
      : {}),
    cost: {
      input: cost.input + next.cost.input,
      output: cost.output + next.cost.output,
      cacheRead: cost.cacheRead + next.cost.cacheRead,
      cacheWrite: cost.cacheWrite + next.cost.cacheWrite,
      total: cost.total + next.cost.total,
      totalFromProvider: cost.totalFromProvider === true && next.cost.totalFromProvider === true,
    },
  };
}
