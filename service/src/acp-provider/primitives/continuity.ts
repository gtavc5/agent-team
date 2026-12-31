import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  referenceBody,
  htmlArtifact,
  buildOptionBSummaryGuidance,
  type ReferenceCandidateMessage,
  type VerifiedReference,
} from "../../../../shared/context-continuity";

import { createHash } from "node:crypto";

// A lookup key binds the entire persisted reply or one complete, identified
// tool result. The role-scoped host, never a prompt, supplies the locator.
export function historyKey(text: string, toolCallId?: string) {
  return `${text.length}-${createHash("sha256")
    .update(JSON.stringify(toolCallId ?? null))
    .update(text, "utf16le")
    .digest("base64url")}`;
}

export interface PiContinuity {
  manual: boolean;
  pending?: string[];
  activeWork: string;
  references: Record<string, string>;
}

// The provider and panel extension are separate bundles. The Pi event bus
// is synchronous. A child with no panel listener gets no permissions.
const channel = "yaat:continuity";
type Request = {
  keys: string[];
  task: boolean;
  signal: AbortSignal;
  reply?: Promise<PiContinuity>;
};
export function registerContinuity(
  pi: ExtensionAPI,
  read: (request: Request) => Promise<PiContinuity>,
) {
  return pi.events.on(channel, (data) => {
    const request = data as Request;
    request.reply = read(request);
  });
}

// Native session identity is only known after ACP acquires its final binding.
// A preflight or compaction projection must not consume a delivery.
export interface AcpMemory {
  plan(
    epoch: `acp:${string}`,
    signal?: AbortSignal,
  ): Promise<
    | {
        traceId: string;
        prefix: string;
        tail: string;
        invalidations?: { id: string; text: string }[];
      }
    | undefined
  >;
  delivered(receipt: {
    epoch: `acp:${string}`;
    traceId: string;
    injected: boolean;
    invalidationsOnly?: string[];
    stablePrefixBytes: number | null;
    cacheRead: number | null;
    uncachedInput: number | null;
  }): Promise<void>;
  searchResult(callId: string): string | undefined;
}

const memoryChannel = "yaat:acp-memory";
type MemoryRequest = { id: string; memory?: AcpMemory };
export function registerAcpMemory(
  pi: ExtensionAPI,
  id: string,
  owner: () => AcpMemory | undefined,
) {
  return pi.events.on(memoryChannel, (data) => {
    const request = data as MemoryRequest;
    if (request.id === id) request.memory = owner();
  });
}

export function acpMemory(pi: ExtensionAPI, id: string) {
  const request: MemoryRequest = { id };
  pi.events.emit(memoryChannel, request);
  return request.memory;
}

export const bodyDigest = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

export function summaryGuidance(pi: ExtensionAPI) {
  const active = new Set(pi.getActiveTools());
  const readOnly = process.env.YAAT_READ_ONLY === "1";
  const tools = pi
    .getAllTools()
    .filter(
      (tool) =>
        tool.exposure !== "hidden" &&
        (active.has(tool.name) || (tool.exposure === "deferred" && active.has("tool_search"))),
    );
  const retrievalTools = tools
    .map((t) => t.name)
    .filter((name) =>
      [
        "read_entry",
        "read_session",
        "search_history",
        "read_board",
        "current_task",
        "read_issue",
        "read_note",
        "read",
        "grep",
        "find",
        "ls",
        "bash",
      ].includes(name),
    );
  return buildOptionBSummaryGuidance({
    readOnly,
    hasRetrievalTools: retrievalTools.length > 0,
    retrievalTools,
  });
}

function candidate(m: ReferenceCandidateMessage) {
  if (m.role !== "assistant" && m.role !== "toolResult") return;
  if (m.role === "toolResult" && (!m.toolCallId || m.isError)) return;
  const text = referenceBody(m);
  if (!text || Buffer.byteLength(text) < 1024) return;
  if (m.role === "assistant" && (m.stopReason !== "stop" || !htmlArtifact(text))) return;
  return { text, key: historyKey(text, m.toolCallId) };
}

export async function readContinuity(
  pi: ExtensionAPI,
  messages: readonly ReferenceCandidateMessage[],
  task: boolean,
  signal: AbortSignal,
): Promise<PiContinuity> {
  const keys = new Set<string>();
  for (const m of messages) {
    const part = candidate(m);
    if (part) keys.add(part.key);
  }
  const request: Request = { keys: [...keys].slice(-2048), task, signal };
  if (task || keys.size) pi.events.emit(channel, request);
  const reply = await request.reply?.catch(() => undefined);
  signal.throwIfAborted();
  return reply ?? { references: {}, activeWork: "", manual: false };
}

// Rebuild positional identities for each slice. Never trust an ID embedded
// in a tool result, artifact or checkpoint. Keep the newest HTML intact.
export function verifiedProjection(
  messages: readonly ReferenceCandidateMessage[],
  { activeWork, references }: PiContinuity,
) {
  const verifiedReferences: VerifiedReference[] = [];
  const entryIds: (string | undefined)[] = [];
  const result = {
    verifiedReferences,
    entryIds,
    activeWork: activeWork ? { currentTask: activeWork } : undefined,
  };
  if (!Object.keys(references).length) return result;
  let latestHtml = false;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    const part = candidate(m);
    if (!part) continue;
    const sourceId = references[part.key];
    if (!sourceId || !sourceId.endsWith("/" + part.key)) continue;
    const html = m.role === "assistant";
    if (html && !latestHtml) {
      latestHtml = true;
      continue;
    }
    entryIds[i] = sourceId;
    verifiedReferences.push({
      sourceId,
      entryId: sourceId,
      verified: true,
      roleAuthorized: true,
      contentSha256: bodyDigest(part.text),
      retrieveWith: `read_entry({ "entry": "${sourceId}" })`,
      ...(html
        ? {
            kind: "assistant_artifact",
            superseded: true,
            title: "Earlier HTML artifact",
            reason: "Retrieve to compare versions or check original markup.",
          }
        : {
            kind: "tool_output",
            toolCallId: m.toolCallId,
            toolName: m.toolName,
            title: "Completed tool output",
            reason: "Retrieve for exact evidence before relying on this result.",
          }),
    });
  }
  return result;
}
