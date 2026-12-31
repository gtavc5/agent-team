import {
  buildOptionBSummaryGuidance,
  formatCompactionFileLists,
  projectVerifiedReferences,
} from "../../../shared/context-continuity";
import {
  readContinuity,
  verifiedProjection,
  bodyDigest,
  summaryGuidance,
  type PiContinuity,
} from "./primitives/continuity";
import { collectNativeFiles } from "./acp/events";
import { WARM_PROMPT_START } from "./primitives/prompt";
import {
  buildSessionProjection,
  convertToLlm,
  serializeConversation,
  DEFAULT_COMPACTION_SETTINGS,
  findCutPoint,
  type ExtensionAPI,
  type ProjectedSessionEntry,
  type SessionBeforeCompactEvent,
} from "@earendil-works/pi-coding-agent";
import { contentText, getCurrentSystemMessage, type Message } from "@earendil-works/pi-ai";
import { AntigravityAcpError, errorMessage, isAuthFailure } from "./primitives/errors";
import { ACP_COMPACTION_FAILURE, ACP_REPLAY_BUDGET_FAILURE } from "./primitives/constants";
import { API_ID, PROVIDER_ID } from "./primitives/models";
import type { AntigravityRuntime } from "./runtime";
import { instructionsFor } from "./stream/instructions";
import { emptyUsage } from "./stream/usage";
import {
  buildPromptParts,
  MAX_PROMPT_BYTES,
  neutralizeSlashCommands,
  utf8Bytes,
} from "./stream/context";

export const MAX_COLD_CHUNKS = 5;
export const NEXT_PROMPT_RESERVE_BYTES = 16_384;
export const MIN_NEXT_PROMPT_RESERVE_BYTES = 4_096;
const SUMMARY_BYTES = 16_384;
const CHECKPOINT_TIMEOUT_MS = 90_000;
const CHECKPOINT_TAIL = "Do not continue the task, call tools, or infer omitted image contents.";
const EXCERPT_MARKER = "\n[…]\n";

function buildCheckpointPrompt(guidance = buildOptionBSummaryGuidance()): string {
  return `${WARM_PROMPT_START} ${guidance}\n${CHECKPOINT_TAIL}`;
}

/**
 * Recovers extension sections dropped by Pi's base live system prompt during idle/manual compaction,
 * without overriding an intentional shorter `forceSystemPrompt` replacement during an active run.
 */
export function effectiveSystemPrompt(
  projectionMessages: readonly Message[],
  liveSystemPrompt: string,
  idle = false,
): string {
  const projected = instructionsFor(projectionMessages as Message[]).prompt;
  if (utf8Bytes(projected) <= utf8Bytes(liveSystemPrompt)) return liveSystemPrompt;
  if (idle || !liveSystemPrompt) return projected;
  const current = getCurrentSystemMessage(projectionMessages);
  const sharesBaseSection =
    current?.sections !== undefined &&
    Object.values(current.sections).some(
      (section) =>
        typeof section === "string" &&
        section.trim().length >= 16 &&
        liveSystemPrompt.includes(section),
    );
  return sharesBaseSection ? projected : liveSystemPrompt;
}

export function collectSpanFiles(
  entries: ProjectedSessionEntry[],
  hasPrevious: boolean,
  end: number,
  baseFileOps: { read: Iterable<string>; written: Iterable<string>; edited: Iterable<string> },
  previousDetails?: unknown,
): { readFiles: string[]; modifiedFiles: string[]; paths: Map<string, string> } {
  const paths = new Map<string, string>();
  const read = new Set(baseFileOps.read);
  const modified = new Set([...baseFileOps.written, ...baseFileOps.edited]);
  // Pi already extracts direct and nested calls, but does not inherit a hook's details.
  const details = previousDetails as { readFiles?: unknown; modifiedFiles?: unknown } | undefined;
  for (const [list, target] of [
    [details?.readFiles, read],
    [details?.modifiedFiles, modified],
  ] as const) {
    if (Array.isArray(list))
      for (const filePath of list) if (typeof filePath === "string") target.add(filePath);
  }
  const compacted = entries.slice(hasPrevious ? 1 : 0, end);
  for (const { messages } of compacted)
    for (const message of messages) {
      if (message.role === "assistant") collectNativeFiles(message, read, modified);
      const calls =
        message.role === "assistant"
          ? message.content.filter((block) => block.type === "toolCall")
          : message.role === "toolResult"
            ? (message.nestedCalls?.calls ?? [])
            : [];
      for (const call of calls) {
        const path = call.arguments?.path;
        if (typeof path !== "string") continue;
        if ("id" in call && typeof call.id === "string") paths.set(call.id, path);
        if (call.name === "read") read.add(path);
        if (call.name === "write" || call.name === "edit") modified.add(path);
      }
    }
  return {
    readFiles: [...read].filter((file) => !modified.has(file)).sort(),
    modifiedFiles: [...modified].sort(),
    paths,
  };
}

export function formatCheckpointSummary(
  rawSummary: string,
  files: { readFiles: string[]; modifiedFiles: string[] },
  options?: { rawBudgetBytes?: number; maxBudgetBytes?: number },
): string {
  const body = omitImageData(rawSummary).trim();
  const fileList = omitImageData(formatCompactionFileLists(files, options));
  if (!fileList) return body;
  return body ? `${body}\n\n${fileList}` : fileList;
}

export function registerCompaction(pi: ExtensionAPI, runtime: AntigravityRuntime): void {
  // Pi may skip preparation entirely when chars/4 falls below keepRecentTokens.
  // agent_end precedes recovery; only settlement proves that no retry followed.
  const pending = new Set<string>();
  pi.on("turn_end", ({ message }, ctx) => {
    if (
      message.role === "assistant" &&
      message.provider === PROVIDER_ID &&
      message.diagnostics?.some((d) => d.error?.code === "overflow")
    )
      pending.add(ctx.sessionManager.getSessionId());
  });
  pi.on("agent_settled", (_event, ctx) => {
    const id = ctx.sessionManager.getSessionId();
    if (pending.delete(id))
      runtime.notify(
        id,
        "Antigravity could not replay the conversation. Pi did not compact it. Reduce the instructions or switch models.",
        "error",
      );
  });
  pi.on("session_shutdown", (_event, ctx) => {
    pending.delete(ctx.sessionManager.getSessionId());
  });
  pi.on("session_compact", async (_event, ctx) => {
    if (ctx.model?.provider === PROVIDER_ID && ctx.model.api === API_ID) {
      pending.delete(ctx.sessionManager.getSessionId());
      await runtime.invalidateSession(ctx.sessionManager.getSessionId());
    }
  });
  pi.on("session_before_compact", async (event, ctx) => {
    const model = ctx.model;
    if (model?.provider !== PROVIDER_ID || model.api !== API_ID) return;
    const startedAt = Date.now();
    const { preparation, signal, reason } = event;
    const piSessionId = ctx.sessionManager.getSessionId();
    try {
      signal.throwIfAborted();
      const previousAcpSessionId = runtime.getActiveAcpSessionId(piSessionId);
      const projection = buildSessionProjection(event.branchEntries);
      const branch = convertToLlm(projection.messages);
      const continuity = await readContinuity(pi, branch, true, signal);
      signal.throwIfAborted();
      const credentialId = runtime.continuationIdentity(piSessionId, branch);
      const { proposal, limit, toolCuts } = recoveryCut(event, projection.entries);
      const systemPrompt = effectiveSystemPrompt(branch, ctx.getSystemPrompt(), !event.willRetry);
      const guidance = summaryGuidance(pi);
      const budget = { continuity, limit };
      let usage: ReturnType<typeof emptyUsage> | undefined;
      const normal = async () => {
        const span = prepareSpan(proposal, systemPrompt, { ...budget, toolCuts }, projection);
        const deadline = () =>
          AbortSignal.any([signal, AbortSignal.timeout(CHECKPOINT_TIMEOUT_MS)]);
        const instructions =
          span.end > limit
            ? guidance +
              "\nThe cut splits an unfinished tool turn. Preserve the triggering request, subsequent corrections and remaining work explicitly."
            : guidance;
        const warm = reason !== "overflow" ? warmPrompt(event, span, instructions) : undefined;
        const warmResult = warm
          ? await runtime
              .summarizeWarmSession(
                model,
                piSessionId,
                span.branch,
                span.discardedCount,
                warm,
                deadline(),
              )
              .catch((error: unknown) => {
                if (
                  isAuthFailure(error) ||
                  (error instanceof AntigravityAcpError && error.code === "aborted")
                )
                  throw error;
                return undefined;
              })
          : undefined;
        signal.throwIfAborted();
        const result =
          warmResult ??
          (await summarizeCold(
            event,
            span,
            (prompt) =>
              runtime.summarizeFreshSession(model, ctx.cwd, prompt, deadline(), credentialId),
            instructions,
          ));
        signal.throwIfAborted();
        usage = result.usage;
        const files = span.files;
        const summary = span.formatSummary(result.summary);
        span.preflight(summary);
        return {
          summary,
          firstKeptEntryId: span.firstKeptEntryId,
          files,
          mode: warmResult ? "warm" : "cold",
        };
      };
      const { summary, firstKeptEntryId, files, mode } = await normal().catch((error: unknown) => {
        signal.throwIfAborted();
        if (!continuity.manual || reason !== "manual" || !isBudgetError(error)) throw error;
        // Never degrade a provider failure, a cancellation or a pre-dispatch RPC.
        // Keep the unfinished request verbatim even if that means refusing the reset.
        const cut = chooseCut(projection.entries, limit, systemPrompt, false, undefined, budget);
        const summary =
          "Minimal checkpoint. Consult original history before resuming. Do not repeat past actions or infer authorization.";
        cut.preflight(summary);
        return {
          summary,
          firstKeptEntryId: cut.firstKeptEntryId,
          files: undefined,
          mode: "minimal",
        };
      });
      signal.throwIfAborted();
      runtime.confirmCheckpoint(piSessionId, branch, credentialId);
      return {
        compaction: {
          summary,
          firstKeptEntryId,
          tokensBefore: preparation.tokensBefore,
          usage,
          details: {
            ...files,
            durationMs: Math.max(0, Date.now() - startedAt),
            mode,
            ...(previousAcpSessionId === undefined ? {} : { previousAcpSessionId }),
            warmCheckpointTail: mode === "warm",
          },
        },
      };
    } catch (error) {
      // A thrown hook error would let Pi try its original, potentially oversized request.
      pending.delete(piSessionId);
      runtime.notify(
        piSessionId,
        signal.aborted
          ? "Antigravity compaction cancelled."
          : ACP_COMPACTION_FAILURE + errorMessage(error),
        "error",
      );
      return { cancel: true };
    }
  });
}

class ColdPlanTooLarge extends Error {}

function isBudgetError(error: unknown) {
  return (
    error instanceof ColdPlanTooLarge ||
    (error instanceof AntigravityAcpError &&
      (error.code === "overflow" || error.code === "invalid_input"))
  );
}

// Pi's forced cut can be the omitted failed assistant itself. Work backwards
// from the projected tail, including paired panel input and adjacent steers.
function recoveryCut(event: SessionBeforeCompactEvent, entries: ProjectedSessionEntry[]) {
  const visible = entries.flatMap(({ sourceEntry, messages }, index) =>
    sourceEntry.type !== "compaction" && messages.some((m) => m.role !== "system")
      ? [{ sourceEntry, index, messages }]
      : [],
  );
  const last = visible.at(-1);
  if (!last) throw new Error("No visible context to compact");
  let limit = last.index;
  // A normal checkpoint may summarize the start of an oversized tool turn.
  // Scan the suffix backwards so even parallel or late results retain their calls.
  const toolCuts: number[] = [];
  const results = new Set<string>();
  let foundUser = false;
  for (let i = visible.length - 1; i >= 0; i--) {
    const { messages, index } = visible[i];
    if (messages.some((m) => m.role === "assistant" && m.stopReason !== "toolUse")) break;
    for (const message of messages) {
      if (message.role === "toolResult") results.add(message.toolCallId);
      if (message.role !== "assistant" || message.stopReason !== "toolUse") continue;
      limit = index;
      const calls = message.content.filter((block) => block.type === "toolCall");
      for (const call of calls) results.delete(call.id);
      if (calls.length && !results.size) toolCuts.push(index);
    }
    if (messages.some((m) => m.role === "user")) {
      foundUser = true;
      limit = index;
    } else if (!foundUser && convertToLlm(messages).some((m) => m.role === "user")) limit = index;
  }
  if (entries[limit].messages.some((m) => m.role === "toolResult"))
    throw new Error("Missing Pi tool call for retained result");
  const { preparation } = event;
  let proposed = entries.findIndex((e) => e.sourceEntry.id === preparation.firstKeptEntryId);
  if (proposed < 0) throw new Error("Pi's compaction cut is not in the current branch");
  if (preparation.settings.keepRecentTokens === 1) {
    const source = visible.map((e) => e.sourceEntry);
    const { firstKeptEntryIndex } = findCutPoint(
      source,
      0,
      source.length,
      DEFAULT_COMPACTION_SETTINGS.keepRecentTokens,
    );
    // If everything fits Pi's estimate, make at least one legal cut so
    // even a short byte-heavy conversation can be summarized.
    const first = visible.find((e, i) => i > 0 && e.messages.some((m) => m.role !== "toolResult"));
    proposed = Math.max(visible[firstKeptEntryIndex].index, first?.index ?? 0);
  }
  const firstKeptEntryId = entries[Math.min(limit, proposed)].sourceEntry.id;
  // Pi collected files through its forced cut. Let prepareSpan collect just the
  // discarded messages and previous details for the actual retained boundary.
  const fileOps = {
    read: new Set<string>(),
    written: new Set<string>(),
    edited: new Set<string>(),
  };
  return {
    limit,
    toolCuts: toolCuts.reverse().filter((index) => index > limit),
    proposal: { ...event, preparation: { ...preparation, fileOps, firstKeptEntryId } },
  };
}

function omitImageData(text: string): string {
  return text.replace(
    /data:image\/[\w.+-]+;base64,[A-Za-z0-9+/_=-]+/giu,
    "[encoded image omitted]",
  );
}

export interface ChooseCutOptions {
  summaryBudgetBytes?: number;
  idealReserveBytes?: number;
  minReserveBytes?: number;
  limit?: number;
  toolCuts?: number[];
  continuity?: PiContinuity;
}

// Use the real prompt renderer for the retained byte budget, including
// instructions, request, escaping, image labels, checkpoint framing, and
// headroom for the next user prompt after the pending request.
export function chooseCut(
  entries: ProjectedSessionEntry[],
  proposed: number,
  systemPrompt: string,
  retry: boolean,
  filesForCut?: (end: number) => { readFiles: string[]; modifiedFiles: string[] },
  options?: ChooseCutOptions,
) {
  const summaryBudgetBytes = options?.summaryBudgetBytes ?? SUMMARY_BYTES;
  const idealReserve = options?.idealReserveBytes ?? NEXT_PROMPT_RESERVE_BYTES;
  const minReserve = options?.minReserveBytes ?? MIN_NEXT_PROMPT_RESERVE_BYTES;
  // A custom wake after a completed assistant starts a new request. A
  // nextTurn attachment after a user must stay with that user's request.
  let limit = options?.limit ?? entries.length - 1;
  if (retry && options?.limit === undefined) {
    let wake: number | undefined;
    for (let i = limit; i >= 0; i--) {
      const entry = entries[i];
      if (entry.messages.some((m) => m.role === "user")) {
        wake = i;
        break;
      }
      if (entry.messages.some((m) => m.role === "assistant" && m.stopReason !== "toolUse")) break;
      if (
        entry.sourceEntry.type !== "compaction" &&
        convertToLlm(entry.messages).some((m) => m.role === "user")
      )
        wake = i;
    }
    // Pi may place the cut on the omitted overflow attempt.
    if (wake !== undefined) limit = wake;
  }
  const start = Math.min(proposed, limit);
  const cuts = [start];
  for (let i = start + 1; i <= limit; i++) {
    if (entries[i].messages.some((m) => m.role !== "toolResult" && m.role !== "system"))
      cuts.push(i);
  }
  const preflight = (index: number, summary: string, reserveBytes = 0) => {
    const retained: Parameters<typeof convertToLlm>[0] = [
      { role: "compactionSummary", summary, tokensBefore: 0, timestamp: 0 },
      ...entries
        .slice(index)
        .flatMap((e) => e.messages)
        .filter((m) => m.role !== "system"),
    ];
    const messages = convertToLlm(retained);
    const continuity = options?.continuity;
    for (const content of continuity?.pending ?? [])
      messages.push({ role: "user", content, timestamp: 0 });
    const check = () => {
      const projection = continuity && verifiedProjection(messages, continuity);
      const parts = buildPromptParts(
        { messages, systemPrompt },
        true,
        undefined,
        undefined,
        0,
        "",
        projection,
      );
      if (parts.truncatedToolResults)
        throw new AntigravityAcpError(
          "invalid_input",
          "Completed tool results cannot fit in the retained conversation.",
        );
    };
    // Render the real outstanding request first, including its current-tool
    // framing, then independently validate the next continuation.
    if (
      retry ||
      continuity?.pending?.length ||
      messages.at(-1)?.role === "user" ||
      messages.at(-1)?.role === "toolResult" ||
      !reserveBytes
    )
      check();
    if (reserveBytes) {
      messages.push({ role: "user", content: "x".repeat(reserveBytes), timestamp: 0 });
      check();
    }
  };
  // Scan forward because advancing the cut can grow filesForCut(end).
  const findCut = (
    candidates: number[],
    rawBody: string,
    reserveBytes: number,
  ): number | undefined => {
    for (const candidateEnd of candidates) {
      const files = filesForCut ? filesForCut(candidateEnd) : { readFiles: [], modifiedFiles: [] };
      const allowance = formatCheckpointSummary(rawBody, files);
      try {
        preflight(candidateEnd, allowance, reserveBytes);
        return candidateEnd;
      } catch (error) {
        if (!(error instanceof AntigravityAcpError)) throw error;
      }
    }
    return undefined;
  };
  const fullBody = "s".repeat(summaryBudgetBytes);
  // Protect the request down to the minimum reserve. A placeholder alone
  // cannot establish that the real summary fits, so try full checkpoints first.
  const fit = (candidates: number[]) =>
    findCut(candidates, fullBody, idealReserve) ??
    (minReserve !== idealReserve ? findCut(candidates, fullBody, minReserve) : undefined);
  const toolCuts = options?.toolCuts ?? [];
  const end =
    fit(cuts) ??
    fit(toolCuts) ??
    findCut(cuts, "…", minReserve) ??
    findCut(toolCuts, "…", minReserve);
  if (end === undefined) {
    throw new AntigravityAcpError("invalid_input", ACP_REPLAY_BUDGET_FAILURE);
  }
  return {
    end,
    firstKeptEntryId: entries[end].sourceEntry.id,
    preflight: (summary: string) => preflight(end, summary, minReserve),
  };
}

export function prepareSpan(
  { preparation, branchEntries, willRetry }: SessionBeforeCompactEvent,
  liveSystemPrompt: string,
  options?: ChooseCutOptions,
  projection = buildSessionProjection(branchEntries),
) {
  const [head] = projection.entries;
  const previous = head?.sourceEntry.type === "compaction" ? head.sourceEntry : undefined;
  const proposed = projection.entries.findIndex(
    ({ sourceEntry }) => sourceEntry.id === preparation.firstKeptEntryId,
  );
  if (proposed < 0) throw new Error("Pi's compaction cut is not in the current branch");
  const branch = convertToLlm(projection.messages);
  const systemPrompt = effectiveSystemPrompt(branch, liveSystemPrompt);
  const filesForCut = (candidateEnd: number) =>
    collectSpanFiles(
      projection.entries,
      Boolean(previous),
      candidateEnd,
      preparation.fileOps,
      previous?.details,
    );
  const { end, firstKeptEntryId, preflight } = chooseCut(
    projection.entries,
    proposed,
    systemPrompt,
    willRetry,
    filesForCut,
    options,
  );
  const collected = filesForCut(end);
  const files = {
    readFiles: collected.readFiles,
    modifiedFiles: collected.modifiedFiles,
  };
  const compacted = projection.entries.slice(previous ? 1 : 0, end);
  const discardedCount = convertToLlm(
    projection.entries.slice(0, end).flatMap(({ messages }) => messages),
  ).filter(({ role }) => role !== "system").length;
  let rows = compacted.flatMap(({ sourceEntry, messages }) =>
    convertToLlm(messages).flatMap((message) => {
      if (message.role === "system") return [];
      const filePath =
        message.role === "toolResult" ? collected.paths.get(message.toolCallId) : undefined;
      const image =
        typeof message.content !== "string" && message.content.some(({ type }) => type === "image")
          ? `[Image from ${omitImageData(filePath || `Pi session entry ${sourceEntry.id}`)}; pixels omitted]`
          : "";
      return [{ message, image }];
    }),
  );
  if (options?.continuity) {
    const messages = rows.map((r) => r.message);
    const { verifiedReferences, entryIds } = verifiedProjection(messages, options.continuity);
    const projected = projectVerifiedReferences(messages, {
      references: verifiedReferences,
      entryIds,
      sha256: bodyDigest,
    });
    rows = rows.map((row, i) => ({ ...row, message: projected.messages[i] }));
  }
  return {
    end,
    firstKeptEntryId,
    preflight,
    branch,
    discardedCount,
    rows,
    previous: preparation.previousSummary,
    files,
    formatSummary: (raw: string) => formatCheckpointSummary(raw, files),
  };
}

type Span = ReturnType<typeof prepareSpan>;

function warmPrompt(
  { customInstructions }: SessionBeforeCompactEvent,
  span: Span,
  guidance?: string,
): string | undefined {
  const conversation = span.branch.filter(({ role }) => role !== "system");
  const retained = conversation[span.discardedCount];
  const discarded = conversation[span.discardedCount - 1];
  const label = (message: Message | undefined) =>
    message && excerpt(omitImageData(serializeConversation([message])), 220);
  const first = label(retained);
  const last = label(discarded);
  if (!first && !last) return undefined;
  const boundary =
    `Pi cut: first kept entry ${span.firstKeptEntryId}. Summarize everything strictly before this entry. The kept suffix is stored separately verbatim; do not summarize it.` +
    (last ? `\nLast discarded message: ${last}` : "") +
    (first ? `\nFirst retained message: ${first}` : "");
  const images = [...new Set(span.rows.map(({ image }) => image).filter(Boolean))].join("\n");
  const prompt = neutralizeSlashCommands(
    [
      buildCheckpointPrompt(guidance),
      boundary,
      images,
      customInstructions && `Additional focus: ${omitImageData(customInstructions)}`,
    ]
      .filter(Boolean)
      .join("\n\n"),
  );
  // An unusually large image inventory or custom focus belongs in the budgeted cold call.
  return utf8Bytes(prompt) <= 4_096 ? prompt : undefined;
}

function clean(text: string) {
  return neutralizeSlashCommands(omitImageData(text));
}

function boundedMessage(message: Message, limit: number): Message {
  if (message.role === "assistant") {
    const content = message.content.map((block) => {
      if (block.type !== "toolCall") return block;
      const args = omitImageData(JSON.stringify(block.arguments));
      if (utf8Bytes(args) <= limit) return block;
      const path = block.arguments.path;
      return {
        ...block,
        arguments: {
          ...(typeof path === "string" && { path }),
          excerpt: excerpt(args, limit),
        },
      };
    });
    return { ...message, content };
  }
  // Pi already limits results to 2,000 characters on the first pass.
  if (message.role === "toolResult" && limit < 2_000) {
    const text = omitImageData(contentText(message.content, ""));
    return { ...message, content: [{ type: "text", text: excerpt(text, limit) }] };
  }
  return message;
}

// Reserve room for rolling summaries up front so the entire plan is bounded
// before opening the first isolated session.
function coldChunks(span: Span, budget: number) {
  for (const limit of [2_000, 1_000, 500, 250, 125, 64]) {
    const chunks: string[] = [];
    const rows = span.rows
      .map(({ message, image }) => {
        const text = serializeConversation([boundedMessage(message, limit)]);
        return clean([image, text].filter(Boolean).join("\n"));
      })
      .filter(Boolean);
    if (span.previous) rows.unshift(`[Previous Pi checkpoint]\n${clean(span.previous)}`);
    const data = Buffer.from(rows.join("\n\n"));
    // Two newly exposed slash commands at the cut edges can need U+200B.
    const capacity = budget - 6;
    if (data.length > capacity * MAX_COLD_CHUNKS) continue;
    let start = 0;
    while (start < data.length && chunks.length < MAX_COLD_CHUNKS) {
      let end = Math.min(start + capacity, data.length);
      if (end < data.length) {
        // Prefer whole rows when that leaves enough space for the rest.
        const boundary = data.lastIndexOf("\n\n", end - 2) + 2;
        const remaining = Math.ceil((data.length - end) / capacity);
        if (boundary > start + 1 && data.length - boundary <= remaining * capacity) end = boundary;
        while ((data[end] & 0xc0) === 0x80) end--;
      }
      chunks.push(neutralizeSlashCommands(data.toString("utf8", start, end)));
      start = end;
    }
    if (start === data.length) return chunks;
  }
  throw new ColdPlanTooLarge(
    `Conversation exceeds the ${MAX_COLD_CHUNKS}-request compaction limit even with shortened tool data. Switch models to compact it.`,
  );
}

async function summarizeCold(
  { customInstructions, signal }: SessionBeforeCompactEvent,
  span: Span,
  summarize: (prompt: string) => ReturnType<AntigravityRuntime["summarizeFreshSession"]>,
  guidance?: string,
) {
  const focus = customInstructions ? `\nAdditional focus: ${clean(customInstructions)}` : "";
  const head = `${buildCheckpointPrompt(guidance)}\nUpdate the previous summary with this next chronological excerpt. Keep earlier facts only while relevant. Messages from Pi entry ${span.firstKeptEntryId} onward are retained separately.${focus}\n\n`;
  const prompt = (chunk: string, summary: string) => {
    const prior = summary ? `<previous-summary>\n${clean(summary)}\n</previous-summary>\n\n` : "";
    return `${head}${prior}<excerpt>\n${chunk}\n</excerpt>`;
  };
  const budget = MAX_PROMPT_BYTES - utf8Bytes(prompt("", " ".repeat(SUMMARY_BYTES)));
  if (budget < 512)
    throw new Error("No room for transcript data after the checkpoint and custom instructions");
  const usage = emptyUsage();
  let summary = "";
  for (const chunk of coldChunks(span, budget)) {
    signal.throwIfAborted();
    const request = prompt(chunk, summary);
    if (utf8Bytes(request) > MAX_PROMPT_BYTES)
      throw new ColdPlanTooLarge("Rolling checkpoint too large for the next excerpt");
    const result = await summarize(request);
    signal.throwIfAborted();
    summary = result.summary;
    for (const field of ["input", "output", "cacheRead", "cacheWrite", "totalTokens"] as const)
      usage[field] += result.usage[field];
    if (result.usage.reasoning !== undefined)
      usage.reasoning = (usage.reasoning ?? 0) + result.usage.reasoning;
    for (const field of ["input", "output", "cacheRead", "cacheWrite", "total"] as const)
      usage.cost[field] += result.usage.cost[field];
  }
  if (!summary) throw new Error("No earlier conversation to compact");
  return { summary, usage };
}

function excerpt(text: string, budget: number): string {
  if (budget <= 0) return "";
  const data = Buffer.from(text);
  if (data.length <= budget) return text;
  const room = budget - utf8Bytes(EXCERPT_MARKER) - 3; // A newly exposed leading slash may need escaping.
  let end = room > 0 ? Math.ceil(room / 2) : budget;
  while (end > 0 && (data[end] & 0xc0) === 0x80) end--;
  if (room <= 0) return data.subarray(0, end).toString();
  let start = data.length - Math.floor(room / 2);
  while ((data[start] & 0xc0) === 0x80) start++;
  return `${data.subarray(0, end).toString()}${EXCERPT_MARKER}${neutralizeSlashCommands(data.subarray(start).toString())}`;
}
